import { describe, expect, it } from "vitest";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import {
  createRoleMarkdown,
  documentEnabledValue,
  isPureDisabledStub,
  parseRoleDocument,
  updateRoleDocument,
  updateRoleDocumentBody,
} from "../src/forge/pool/role-document.js";

describe("role-document loss-aware parsing", () => {
  it("round-trips LF, CRLF and BOM documents exactly", () => {
    const lf = "---\ndescription: hello\n---\n\nbody\n";
    const crlf = "---\r\ndescription: hello\r\n---\r\n\r\nbody\r\n";
    const bom = "\uFEFF---\ndescription: hello\n---\n\nbody\n";
    for (const raw of [lf, crlf, bom]) {
      const doc = parseRoleDocument(raw);
      expect(doc.valid).toBe(true);
      expect(doc.raw).toBe(raw);
    }
    expect(parseRoleDocument(crlf).newline).toBe("\r\n");
    expect(parseRoleDocument(bom).bom).toBe(true);
    expect(parseRoleDocument(crlf).body).toBe("\r\nbody\r\n");
  });

  it("rejects duplicate keys, non-mapping YAML, unclosed/missing frontmatter", () => {
    const duplicate = parseRoleDocument("---\nenabled: true\nenabled: false\n---\n");
    expect(duplicate.valid).toBe(false);
    expect(duplicate.diagnostics.some((d) => d.code === "duplicate-key")).toBe(true);
    const nonMapping = parseRoleDocument("---\n- one\n- two\n---\n");
    expect(nonMapping.valid).toBe(false);
    expect(nonMapping.diagnostics.some((d) => d.code === "non-mapping")).toBe(true);
    const bad = parseRoleDocument("---\ndescription: [unclosed\n---\n");
    expect(bad.valid).toBe(false);
    expect(bad.diagnostics.some((d) => d.code === "yaml-syntax" || d.code === "invalid-document")).toBe(true);
    expect(parseRoleDocument("no frontmatter").diagnostics[0]?.code).toBe("missing-frontmatter");
    expect(parseRoleDocument("---\ndescription: x\n").diagnostics[0]?.code).toBe("unclosed-frontmatter");
  });

  it("updates enabled regardless of position with body text resembling fields, without duplicates", () => {
    const raw = [
      "---",
      "description: \"contains enabled: false and --- body text\"",
      "tools: read, grep",
      "unknown_nested:",
      "  keep: true",
      "validators:",
      "  - agentId: Explore",
      "    criteria:",
      "      - one",
      "enabled: true",
      "# trailing comment",
      "---",
      "",
      "Body mentions enabled: false",
      "---",
      "enabled: true",
      "",
    ].join("\n");
    const doc = parseRoleDocument(raw);
    expect(doc.valid).toBe(true);
    const updated = updateRoleDocument(doc, { enabled: false });
    expect(updated.changed).toBe(true);
    expect(updated.content.match(/^enabled:/gm)?.length).toBe(2); // frontmatter + untouched body text
    expect(updated.document.yamlText.match(/^enabled:/gm)?.length).toBe(1);
    expect(updated.document.data.enabled).toBe(false);
    expect(updated.document.data.unknown_nested).toEqual({ keep: true });
    expect(updated.document.data.validators).toEqual([{ agentId: "Explore", criteria: ["one"] }]);
    expect(updated.document.body).toBe(doc.body);
    expect(updated.content).toContain("Body mentions enabled: false");
    expect(updated.content).toContain("# trailing comment");
    expect(updated.content).toContain("description:");
    // no-op update returns original bytes
    const noop = updateRoleDocument(updated.document, { description: "contains enabled: false and --- body text" });
    expect(noop.changed).toBe(false);
    expect(noop.content).toBe(updated.content);
  });

  it("keeps BOM, CRLF and LF styles through structured updates", () => {
    for (const [bom, newline] of [["", "\n"], ["\uFEFF", "\r\n"]] as const) {
      const raw = `${bom}---${newline}description: x${newline}tools: read, grep${newline}---${newline}${newline}Prompt${newline}`;
      const updated = updateRoleDocument(raw, { enabled: false });
      expect(updated.content.startsWith("﻿")).toBe(bom.length > 0);
      expect(updated.content.includes("\r\n")).toBe(newline === "\r\n");
      if (newline === "\n") expect(updated.content.includes("\r\n")).toBe(false);
      expect(updated.content.endsWith(`Prompt${newline}`)).toBe(true);
      expect(updated.document.valid).toBe(true);
    }
  });

  it("rejects structured update of invalid documents without guessing", () => {
    const dup = "---\nenabled: true\nenabled: false\n---\n";
    expect(() => updateRoleDocument(dup, { enabled: true })).toThrow(/invalid|duplicate/i);
    const doc = parseRoleDocument(dup);
    expect(doc.raw).toBe(dup);
  });

  it("updates body only while preserving frontmatter bytes, BOM and CRLF", () => {
    const raw = "\uFEFF---\r\ndescription: \"x: y\"\r\n---\r\n\r\nOld body\r\n";
    const updated = updateRoleDocumentBody(raw, "New body\nline 2");
    expect(updated.changed).toBe(true);
    expect(updated.content.startsWith("\uFEFF---\r\ndescription: \"x: y\"\r\n---\r\n")).toBe(true);
    expect(updated.document.body).toContain("New body\nline 2");
    expect(updated.content.endsWith("\r\n")).toBe(true);
    const noop = updateRoleDocumentBody(updated.content, "New body\nline 2");
    expect(noop.changed).toBe(false);
    expect(noop.content).toBe(updated.content);
  });

  it("creates YAML safely for colons, hashes, quotes, Chinese and boolean-like strings", () => {
    const fields = {
      description: '描述: with colon #hash "quotes" 中文',
      display_name: "false",
      tools: "read, grep",
      model: "provider/model-with-slash",
      prompt_mode: "replace" as const,
      unknown_extra: "yes",
    };
    const content = createRoleMarkdown(fields, "正文 body\n---\nnot frontmatter", { bom: true, newline: "\r\n" });
    const doc = parseRoleDocument(content);
    expect(doc.valid).toBe(true);
    expect(doc.data.description).toBe(fields.description);
    expect(doc.data.display_name).toBe("false");
    expect(doc.data.unknown_extra).toBe("yes");
    expect(doc.body).toContain("正文 body");
    const host = parseFrontmatter<Record<string, unknown>>(content);
    expect(host.frontmatter.description).toBe(fields.description);
  });

  it("interprets enabled booleans and pure disabled stubs", () => {
    const enabled = parseRoleDocument("---\ndescription: x\nenabled: true\n---\n");
    const disabled = parseRoleDocument("---\ndescription: x\nenabled: false\n---\n");
    const stringFalse = parseRoleDocument("---\ndescription: x\nenabled: \"false\"\n---\n");
    expect(documentEnabledValue(enabled)).toBe(true);
    expect(documentEnabledValue(disabled)).toBe(false);
    expect(documentEnabledValue(stringFalse)).toBe(false);
    const stub = parseRoleDocument("---\nenabled: false\n---\n\n  \n");
    expect(isPureDisabledStub(stub)).toBe(true);
    expect(isPureDisabledStub(disabled)).toBe(false);
    expect(isPureDisabledStub(parseRoleDocument("---\nenabled: false\n---\n\nbody\n"))).toBe(false);
    expect(isPureDisabledStub(parseRoleDocument("---\nenabled: true\n---\n"))).toBe(false);
    expect(isPureDisabledStub(parseRoleDocument("---\nenabled: false\nenabled: false\n---\n"))).toBe(false);
  });
});
