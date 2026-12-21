import { type Document } from "yaml";
export type RoleNewline = "\n" | "\r\n";
export interface RoleDocumentDiagnostic {
    code: "missing-frontmatter" | "unclosed-frontmatter" | "yaml-syntax" | "duplicate-key" | "non-mapping" | "invalid-document";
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
/**
 * Parse raw role Markdown into a loss-aware RoleDocument. Never throws for
 * malformed content: diagnostics describe why the file cannot be structured
 * edited while original bytes remain available for an advanced repair editor.
 */
export declare function parseRoleDocument(raw: string): RoleDocument;
/** Exact original bytes of a parsed document (round-trip safe). */
export declare function renderOriginalRoleDocument(doc: RoleDocument): string;
/**
 * Apply top-level mapping updates while preserving body bytes, BOM, newline
 * style, unknown fields, and comments. `undefined` deletes a key. Returns the
 * original string when no semantic change would occur (no rewrite/no-op).
 */
export declare function updateRoleDocument(rawOrDoc: string | RoleDocument, updates: Record<string, unknown>): {
    content: string;
    changed: boolean;
    document: RoleDocument;
};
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
export declare function createRoleMarkdown(fields: RoleFieldValueMap, body: string, options?: {
    bom?: boolean;
    newline?: RoleNewline;
}): string;
/** The frontmatter `enabled` value interpreted with loader compatibility. */
export declare function documentEnabledValue(doc: RoleDocument): boolean;
/**
 * A pure disabled stub has only `enabled: false`, no body text and no other
 * fields. Only such a stub may be deleted on Enable to restore a built-in;
 * custom disabled role files must never be deleted by Enable.
 */
export declare function isPureDisabledStub(doc: RoleDocument): boolean;
export declare function documentHasField(doc: RoleDocument, key: string): boolean;
export declare function documentField(doc: RoleDocument, key: string): unknown;
/**
 * Produce a fresh document with a structured update only for keys whose value
 * actually differs from the baseline; returns original bytes when unchanged.
 */
export declare function updateRoleDocumentIfChanged(doc: RoleDocument, desired: Record<string, unknown>): {
    content: string;
    changed: boolean;
    document: RoleDocument;
};
/**
 * Replace the Markdown body (system prompt) while keeping frontmatter bytes,
 * delimiter lines, BOM and newline style intact. Leading/trailing whitespace
 * habits of the original body are preserved.
 */
export declare function updateRoleDocumentBody(rawOrDoc: string | RoleDocument, prompt: string): {
    content: string;
    changed: boolean;
    document: RoleDocument;
};
