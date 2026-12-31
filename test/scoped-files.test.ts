import { afterEach, describe, expect, it } from "vitest";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { prepareScopedFiles, scopedFileTools } from "../src/forge/scoped-files.js";

const roots: string[] = [];
function fixture() {
  const root = mkdtempSync(path.join(process.cwd(), ".scoped-test-")); roots.push(root);
  mkdirSync(path.join(root, "allowed"));
  writeFileSync(path.join(root, "allowed", "a.txt"), "alpha beta");
  writeFileSync(path.join(root, "other.txt"), "outside");
  return root;
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function tools(root: string, mode: "read" | "write" | "exclusive" = "write") {
  const prepared = prepareScopedFiles(root, [{ path: path.join(root, "allowed/a.txt"), mode }]);
  const list = scopedFileTools(root, prepared, ["read", "write", "edit"]);
  return Object.fromEntries(list.map(t => [t.name, (args: unknown) => (t.execute as any)("id", args, undefined, undefined, undefined)]));
}
describe("scoped files", () => {
  it("reads, edits and overwrites authorized files", async () => {
    const root = fixture(), t = tools(root);
    expect((await t.read({ path: "allowed/a.txt" })).content[0].text).toBe("alpha beta");
    await t.edit({ path: "allowed/a.txt", edits: [{ oldText: "beta", newText: "gamma" }] });
    expect(readFileSync(path.join(root, "allowed/a.txt"), "utf8")).toBe("alpha gamma");
    await t.write({ path: "allowed/a.txt", content: "short" });
    expect(readFileSync(path.join(root, "allowed/a.txt"), "utf8")).toBe("short");
  });
  it("preserves non-UTF-8 bytes when editing and keeps a UTF-8 BOM", async () => {
    const root = fixture(), t = tools(root), target = path.join(root, "allowed/a.txt");
    const invalid = Buffer.from([0x61, 0xff, 0x62]);
    writeFileSync(target, invalid);
    await expect(t.read({ path: "allowed/a.txt" })).rejects.toThrow(/utf-8/i);
    await expect(t.write({ path: "allowed/a.txt", content: "replacement" })).rejects.toThrow();
    expect(readFileSync(target)).toEqual(invalid);
    const bom = Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0x62]);
    writeFileSync(target, bom);
    await t.read({ path: "allowed/a.txt" });
    await t.edit({ path: "allowed/a.txt", edits: [{ oldText: "ab", newText: "cd" }] });
    expect(readFileSync(target)).toEqual(Buffer.from([0xef, 0xbb, 0xbf, 0x63, 0x64]));
  });
  it("rejects unauthorized paths, missing files and read-only writes", async () => {
    const root = fixture(), t = tools(root, "read");
    await expect(t.read({ path: "other.txt" })).rejects.toThrow();
    await expect(t.read({ path: "../outside" })).rejects.toThrow();
    await expect(t.read({ path: "allowed/missing" })).rejects.toThrow();
    expect(t.write).toBeUndefined();
    expect(t.edit).toBeUndefined();
    expect(readFileSync(path.join(root, "allowed/a.txt"), "utf8")).toBe("alpha beta");
  });
  it("rejects hard links without modifying them", async () => {
    const root = fixture(), t = tools(root);
    linkSync(path.join(root, "allowed/a.txt"), path.join(root, "other-link"));
    await expect(t.write({ path: "allowed/a.txt", content: "bad" })).rejects.toThrow();
    expect(readFileSync(path.join(root, "other-link"), "utf8")).toBe("alpha beta");
  });
  it("rejects symlink traversal when supported", async ({ skip }) => {
    const root = fixture(), t = tools(root);
    const target = path.join(root, "allowed/a.txt");
    renameSync(target, path.join(root, "original"));
    try { symlinkSync(path.join(root, "other.txt"), target, "file"); }
    catch (error: any) { if (["EPERM", "EACCES"].includes(error.code)) skip(`File symlink creation unavailable: ${error.code}`); throw error; }
    await expect(t.read({ path: "allowed/a.txt" })).rejects.toThrow();
  });
  it.skipIf(process.platform !== "win32")("rejects an actual Windows junction in a prepared file path", async () => {
    const root = fixture(), t = tools(root);
    const allowed = path.join(root, "allowed"), moved = path.join(root, "moved");
    renameSync(allowed, moved);
    symlinkSync(moved, allowed, "junction");
    expect(() => prepareScopedFiles(root, [{ path: path.join(allowed, "a.txt"), mode: "read" }])).toThrow(/reparse|symlink/i);
    await expect(t.read({ path: "allowed/a.txt" })).rejects.toThrow(/reparse|symlink/i);
  });
  it("enforces the read size boundary and edit uniqueness", async () => {
    const root = fixture(), t = tools(root);
    await expect(t.edit({ path: "allowed/a.txt", edits: [{ oldText: "a", newText: "x" }] })).rejects.toThrow();
    writeFileSync(path.join(root, "allowed/a.txt"), Buffer.alloc(4 * 1024 * 1024));
    await expect(t.read({ path: "allowed/a.txt" })).rejects.toThrow(/4 MiB/);
  });
  it("rejects directories and replacement of a prepared file", async () => {
    const root = fixture();
    expect(() => prepareScopedFiles(root, [{ path: path.join(root, "allowed"), mode: "write" }])).toThrow();
    const t = tools(root), target = path.join(root, "allowed/a.txt");
    renameSync(target, path.join(root, "original"));
    writeFileSync(target, "replacement");
    await expect(t.write({ path: "allowed/a.txt", content: "bad" })).rejects.toThrow();
    expect(readFileSync(target, "utf8")).toBe("replacement");
    rmSync(target); mkdirSync(target);
    await expect(t.read({ path: "allowed/a.txt/child" })).rejects.toThrow();
  });
  it("only exposes requested tools and binds prepared workspace", async () => {
    const root = fixture(), prepared = prepareScopedFiles(root, [{ path: path.join(root, "allowed/a.txt"), mode: "read" }]);
    expect(scopedFileTools(root, prepared, ["read"]).map(t => t.name)).toEqual(["read"]);
    const other = fixture(), t = scopedFileTools(other, prepared, ["read"])[0];
    await expect((t.execute as any)("id", { path: "allowed/a.txt" })).rejects.toThrow();
  });
  it("requires a prior read and rejects overwriting changed old content with zero side effects", async () => {
    const root = fixture(), t = tools(root);
    const target = path.join(root, "allowed/a.txt");
    await expect(t.write({ path: "allowed/a.txt", content: "no read" })).rejects.toThrow(/read the file before writing/i);
    expect(readFileSync(target, "utf8")).toBe("alpha beta");
    expect((await t.read({ path: "allowed/a.txt" })).content[0].text).toBe("alpha beta");
    writeFileSync(target, "changed externally");
    await expect(t.write({ path: "allowed/a.txt", content: "stale overwrite" })).rejects.toThrow(/changed since last read/i);
    await expect(t.edit({ path: "allowed/a.txt", edits: [{ oldText: "changed", newText: "x" }] })).rejects.toThrow(/changed since last read/i);
    expect(readFileSync(target, "utf8")).toBe("changed externally");
    expect((await t.read({ path: "allowed/a.txt" })).content[0].text).toBe("changed externally");
    await t.write({ path: "allowed/a.txt", content: "fresh overwrite" });
    expect(readFileSync(target, "utf8")).toBe("fresh overwrite");
  });
  it("creates a missing authorized write target once", async () => {
    const root = fixture();
    const target = path.join(root, "allowed/new.txt");
    const prepared = prepareScopedFiles(root, [{ path: target, mode: "write" }]);
    const list = scopedFileTools(root, prepared, ["read", "write", "edit"]);
    const t = Object.fromEntries(list.map(def => [def.name, (args: unknown) => (def.execute as any)("id", args, undefined, undefined, undefined)]));
    await expect(t.edit({ path: "allowed/new.txt", edits: [{ oldText: "a", newText: "b" }] })).rejects.toThrow(/missing/i);
    await t.write({ path: "allowed/new.txt", content: "created" });
    expect(readFileSync(target, "utf8")).toBe("created");
    expect((await t.read({ path: "allowed/new.txt" })).content[0].text).toBe("created");
    await t.edit({ path: "allowed/new.txt", edits: [{ oldText: "created", newText: "edited" }] });
    expect(readFileSync(target, "utf8")).toBe("edited");
    renameSync(target, path.join(root, "original-new"));
    writeFileSync(target, "external");
    await expect(t.read({ path: "allowed/new.txt" })).rejects.toThrow();
  });
  it("does not record a read version for invalid pagination", async () => {
    const root = fixture(), t = tools(root);
    await expect(t.read({ path: "allowed/a.txt", offset: 0 })).rejects.toThrow(/offset/i);
    await expect(t.write({ path: "allowed/a.txt", content: "bad" })).rejects.toThrow(/read the file before writing/i);
  });
  it("refuses a missing write target that appears after preparation", async () => {
    const root = fixture();
    const target = path.join(root, "allowed/late.txt");
    const prepared = prepareScopedFiles(root, [{ path: target, mode: "write" }]);
    const write = scopedFileTools(root, prepared, ["write"]).find(def => def.name === "write")!;
    writeFileSync(target, "external");
    await expect((write.execute as any)("id", { path: "allowed/late.txt", content: "bad" })).rejects.toThrow(/appeared after preparation/i);
    expect(readFileSync(target, "utf8")).toBe("external");
  });
  it("blocks directories and missing read targets explicitly", () => {
    const root = fixture();
    expect(() => prepareScopedFiles(root, [{ path: path.join(root, "allowed"), mode: "write" }])).toThrow(/directories and links are not supported/i);
    expect(() => prepareScopedFiles(root, [{ path: path.join(root, "allowed/missing.txt"), mode: "read" }])).toThrow(/existing regular file/i);
  });
});
