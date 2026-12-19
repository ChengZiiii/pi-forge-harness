/**
 * Loss-aware role Markdown document handling.
 *
 * Role files are Markdown with YAML frontmatter. Simple string includes /
 * regex edits corrupt CRLF/BOM files, duplicate keys, and body text that looks
 * like frontmatter. This module parses the YAML mapping structurally and
 * updates only touched keys while preserving unknown fields, comments, the
 * exact body bytes, BOM, and line-ending style.
 */
import { isDeepStrictEqual } from "node:util";
import {
  parseDocument,
  stringify,
  type Document,
} from "yaml";

export type RoleNewline = "\n" | "\r\n";

export interface RoleDocumentDiagnostic {
  code:
    | "missing-frontmatter"
    | "unclosed-frontmatter"
    | "yaml-syntax"
    | "duplicate-key"
    | "non-mapping"
    | "invalid-document";
  message: string;
  line?: number;
  severity: "error";
}

export interface RoleDocument {
  raw: string;
  bom: boolean;
  newline: RoleNewline;
  /** Full opening delimiter line including newline (without BOM). */
  openingLine: string;
  /** Full closing delimiter line including its newline if present. */
  closingLine?: string;
  /** Raw YAML text between delimiters, exact bytes. */
  yamlText: string;
  /** Exact bytes after the closing delimiter line (empty when missing). */
  body: string;
  /** Parsed top-level mapping; empty object when parse failed. */
  data: Record<string, unknown>;
  diagnostics: RoleDocumentDiagnostic[];
  valid: boolean;
  document?: Document.Parsed;
}

function detectNewline(text: string): RoleNewline {
  const index = text.indexOf("\n");
  if (index > 0 && text[index - 1] === "\r") return "\r\n";
  return "\n";
}

function lineNumberAt(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text[i] === "\n") line++;
  }
  return line;
}

function parseYamlMapping(
  yamlText: string,
  rawForLine: string,
  baseOffset: number,
): {
  data: Record<string, unknown>;
  document?: Document.Parsed;
  diagnostics: RoleDocumentDiagnostic[];
} {
  const diagnostics: RoleDocumentDiagnostic[] = [];
  let document: Document.Parsed | undefined;
  try {
    document = parseDocument(yamlText, {
      uniqueKeys: true,
      prettyErrors: true,
    }) as Document.Parsed;
  } catch (error) {
    diagnostics.push({
      code: "yaml-syntax",
      message: `YAML syntax error: ${(error as Error).message}`,
      severity: "error",
    });
    return { data: {}, diagnostics };
  }

  for (const issue of document.errors) {
    const code = /duplicate|unique/i.test(issue.message) ? "duplicate-key" : "yaml-syntax";
    const offset = typeof issue.pos?.[0] === "number" ? baseOffset + issue.pos[0] : undefined;
    diagnostics.push({
      code,
      message: code === "duplicate-key"
        ? `Duplicate frontmatter key: ${issue.message}`
        : `Invalid YAML: ${issue.message}`,
      ...(offset !== undefined ? { line: lineNumberAt(rawForLine, offset) } : {}),
      severity: "error",
    });
  }
  for (const issue of document.warnings ?? []) {
    // Warnings do not make the document unwritable, but YAML duplicate keys
    // must never slip through as a warning.
    if (/duplicate|unique/i.test(issue.message)) {
      const offset = typeof issue.pos?.[0] === "number" ? baseOffset + issue.pos[0] : undefined;
      diagnostics.push({
        code: "duplicate-key",
        message: `Duplicate frontmatter key: ${issue.message}`,
        ...(offset !== undefined ? { line: lineNumberAt(rawForLine, offset) } : {}),
        severity: "error",
      });
    }
  }

  if (diagnostics.length > 0) return { data: {}, document, diagnostics };

  const contents = document.contents;
  const isMap =
    contents !== null &&
    typeof contents === "object" &&
    "items" in contents &&
    (contents as { items?: unknown }).items !== null;
  let plain: unknown;
  try {
    plain = document.toJS({ maxAliasCount: 100 });
  } catch (error) {
    diagnostics.push({
      code: "invalid-document",
      message: `YAML document could not be converted: ${(error as Error).message}`,
      severity: "error",
    });
    return { data: {}, document, diagnostics };
  }

  if (!isMap || plain === null || typeof plain !== "object" || Array.isArray(plain)) {
    diagnostics.push({
      code: "non-mapping",
      message: "Role frontmatter must be a YAML mapping (key: value), not a scalar or sequence.",
      severity: "error",
    });
    return { data: {}, document, diagnostics };
  }

  return { data: plain as Record<string, unknown>, document, diagnostics };
}

/**
 * Parse raw role Markdown into a loss-aware RoleDocument. Never throws for
 * malformed content: diagnostics describe why the file cannot be structured
 * edited while original bytes remain available for an advanced repair editor.
 */
export function parseRoleDocument(raw: string): RoleDocument {
  const bom = raw.startsWith("\uFEFF");
  const text = bom ? raw.slice(1) : raw;
  const newline = detectNewline(text);
  const firstLineEnd = text.indexOf("\n");
  const openingLine = firstLineEnd === -1 ? text : text.slice(0, firstLineEnd + 1);
  const openingMatch = /^---[ \t]*(\r?\n|$)/.exec(text);

  if (!openingMatch) {
    return {
      raw,
      bom,
      newline,
      openingLine,
      yamlText: "",
      body: "",
      data: {},
      diagnostics: [{
        code: "missing-frontmatter",
        message: "Role requires YAML frontmatter starting with a '---' line.",
        severity: "error",
      }],
      valid: false,
    };
  }

  const yamlStart = openingMatch[0].length;
  const rest = text.slice(yamlStart);
  // Closing delimiter must be at the start of its own line.
  const closingMatch = /^---[ \t]*(?:\r?\n|$)/m.exec(rest);
  if (!closingMatch) {
    return {
      raw,
      bom,
      newline,
      openingLine,
      yamlText: rest,
      body: "",
      data: {},
      diagnostics: [{
        code: "unclosed-frontmatter",
        message: "Role frontmatter is not closed by a '---' line.",
        severity: "error",
      }],
      valid: false,
    };
  }

  const yamlText = rest.slice(0, closingMatch.index);
  const closingLine = closingMatch[0];
  const body = rest.slice(closingMatch.index + closingLine.length);
  const parsed = parseYamlMapping(yamlText, text, yamlStart);
  return {
    raw,
    bom,
    newline,
    openingLine: openingMatch[0],
    closingLine,
    yamlText,
    body,
    data: parsed.data,
    diagnostics: parsed.diagnostics,
    valid: parsed.diagnostics.length === 0,
    document: parsed.document,
  };
}

/** Exact original bytes of a parsed document (round-trip safe). */
export function renderOriginalRoleDocument(doc: RoleDocument): string {
  return doc.raw;
}

/**
 * Apply top-level mapping updates while preserving body bytes, BOM, newline
 * style, unknown fields, and comments. `undefined` deletes a key. Returns the
 * original string when no semantic change would occur (no rewrite/no-op).
 */
export function updateRoleDocument(
  rawOrDoc: string | RoleDocument,
  updates: Record<string, unknown>,
): { content: string; changed: boolean; document: RoleDocument } {
  const doc = typeof rawOrDoc === "string" ? parseRoleDocument(rawOrDoc) : rawOrDoc;
  if (!doc.valid || !doc.document) {
    const reason = doc.diagnostics.map((d) => d.message).join("; ") || "invalid role document";
    throw new Error(`Cannot structurally edit role: ${reason}`);
  }

  let changed = false;
  const yamlDoc = doc.document;
  for (const [key, value] of Object.entries(updates)) {
    const hasKey = yamlDoc.has(key);
    const current = hasKey ? (yamlDoc.get(key, true) as unknown) : undefined;
    // Compare plain values: YAML scalar nodes are complex objects; toJS gives
    // the semantic value we actually care about.
    const plainDoc = yamlDoc.toJS({ maxAliasCount: 100 }) as Record<string, unknown>;
    const plainCurrent = plainDoc?.[key];
    if (value === undefined) {
      if (hasKey) {
        yamlDoc.delete(key);
        changed = true;
      }
      continue;
    }
    if (hasKey && isDeepStrictEqual(toComparable(plainCurrent), toComparable(value))) {
      continue;
    }
    if (!hasKey && isDeepStrictEqual(undefined, value)) continue;
    yamlDoc.set(key, value);
    changed = true;
    void current;
  }

  if (!changed) {
    return { content: doc.raw, changed: false, document: doc };
  }

  let yamlOut = yamlDoc.toString({ lineWidth: 0 });
  // Keep exactly one newline between the final mapping line and delimiter.
  yamlOut = yamlOut.replace(/[\r\n]+$/, "");
  if (doc.newline === "\r\n") {
    yamlOut = yamlOut.replace(/\r?\n/g, "\r\n");
  } else {
    yamlOut = yamlOut.replace(/\r\n/g, "\n");
  }
  const opening = `---${doc.newline}`;
  const closingNl = doc.closingLine?.endsWith("\n") ? doc.newline : "";
  const closing = `---${closingNl}`;
  const content = `${doc.bom ? "\uFEFF" : ""}${opening}${yamlOut}${doc.newline}${closing}${doc.body}`;
  const reparsed = parseRoleDocument(content);
  if (!reparsed.valid) {
    throw new Error(
      `Role update produced an invalid document: ${reparsed.diagnostics.map((d) => d.message).join("; ")}`,
    );
  }
  return { content, changed: true, document: reparsed };
}

function toComparable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(toComparable);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = toComparable(v);
    }
    return out;
  }
  return value;
}

export interface RoleFieldValueMap {
  description?: string;
  display_name?: string;
  tools?: string;
  disallowed_tools?: string;
  extensions?: boolean | string;
  skills?: boolean | string;
  model?: string;
  thinking?: string;
  max_turns?: number;
  prompt_mode?: "append" | "replace";
  inherit_context?: boolean;
  run_in_background?: boolean;
  isolated?: boolean;
  computer_use?: boolean;
  memory?: string;
  isolation?: string;
  enabled?: boolean | string;
  [key: string]: unknown;
}

/**
 * Build a new role Markdown string through the YAML serializer so values
 * containing `: `, `#`, quotes, Chinese text, or boolean-like strings are
 * quoted correctly. Body bytes are placed after the frontmatter delimiter.
 */
export function createRoleMarkdown(
  fields: RoleFieldValueMap,
  body: string,
  options: { bom?: boolean; newline?: RoleNewline } = {},
): string {
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    clean[key] = value;
  }
  let yamlOut = stringify(clean, { lineWidth: 0 }).replace(/[\r\n]+$/, "");
  const newline = options.newline ?? "\n";
  if (newline === "\r\n") yamlOut = yamlOut.replace(/\r?\n/g, "\r\n");
  const prompt = body.endsWith("\n") || body.length === 0 ? body : `${body}\n`;
  const content = `${options.bom ? "\uFEFF" : ""}---${newline}${yamlOut}${newline}---${newline}${prompt ? newline : ""}${prompt}`;
  return content;
}

/** The frontmatter `enabled` value interpreted with loader compatibility. */
export function documentEnabledValue(doc: RoleDocument): boolean {
  const value = doc.data.enabled;
  if (value === undefined || value === null) return true;
  if (value === true || value === false) return value;
  if (typeof value === "string") {
    const lower = value.toLowerCase();
    if (lower === "false") return false;
    if (lower === "true") return true;
  }
  return true;
}

/**
 * A pure disabled stub has only `enabled: false`, no body text and no other
 * fields. Only such a stub may be deleted on Enable to restore a built-in;
 * custom disabled role files must never be deleted by Enable.
 */
export function isPureDisabledStub(doc: RoleDocument): boolean {
  if (!doc.valid) return false;
  const keys = Object.keys(doc.data);
  if (keys.length !== 1 || keys[0] !== "enabled") return false;
  const value = doc.data.enabled;
  if (!(value === false || value === "false")) return false;
  return doc.body.trim() === "";
}

export function documentHasField(doc: RoleDocument, key: string): boolean {
  return doc.valid && Object.prototype.hasOwnProperty.call(doc.data, key);
}

export function documentField(doc: RoleDocument, key: string): unknown {
  return doc.valid ? doc.data[key] : undefined;
}

/**
 * Produce a fresh document with a structured update only for keys whose value
 * actually differs from the baseline; returns original bytes when unchanged.
 */
export function updateRoleDocumentIfChanged(
  doc: RoleDocument,
  desired: Record<string, unknown>,
): { content: string; changed: boolean; document: RoleDocument } {
  const updates: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(desired)) {
    const current = doc.data[key];
    if (value === undefined) {
      if (current !== undefined) updates[key] = undefined;
      continue;
    }
    if (!isDeepStrictEqual(toComparable(current), toComparable(value))) {
      updates[key] = value;
    }
  }
  if (Object.keys(updates).length === 0) {
    return { content: doc.raw, changed: false, document: doc };
  }
  return updateRoleDocument(doc, updates);
}

/**
 * Replace the Markdown body (system prompt) while keeping frontmatter bytes,
 * delimiter lines, BOM and newline style intact. Leading/trailing whitespace
 * habits of the original body are preserved.
 */
export function updateRoleDocumentBody(
  rawOrDoc: string | RoleDocument,
  prompt: string,
): { content: string; changed: boolean; document: RoleDocument } {
  const doc = typeof rawOrDoc === "string" ? parseRoleDocument(rawOrDoc) : rawOrDoc;
  if (!doc.valid) {
    throw new Error(`Cannot edit role body: ${doc.diagnostics.map((d) => d.message).join("; ")}`);
  }
  const currentPrompt = doc.body.trim();
  if (currentPrompt === prompt) return { content: doc.raw, changed: false, document: doc };
  const leading = /^\s*/.exec(doc.body)?.[0] ?? "";
  const trailingMatch = /\s*$/.exec(doc.body)?.[0] ?? "";
  const leadingWanted = leading || (doc.closingLine?.endsWith("\n") || doc.closingLine?.endsWith("\r\n") ? doc.newline : doc.newline);
  const suffixBase = doc.body.length > 0 ? doc.body.slice(doc.body.replace(/\s+$/, "").length) : "";
  const suffixWanted = suffixBase || (doc.closingLine?.endsWith("\n") || doc.closingLine?.endsWith("\r\n") ? "" : doc.newline);
  const newBody = `${leadingWanted}${prompt}${suffixWanted}`;
  const content = `${doc.raw.slice(0, doc.raw.length - doc.body.length)}${newBody}`;
  const reparsed = parseRoleDocument(content);
  if (!reparsed.valid) {
    throw new Error(`Role body update produced an invalid document: ${reparsed.diagnostics.map((d) => d.message).join("; ")}`);
  }
  void trailingMatch;
  return { content, changed: true, document: reparsed };
}
