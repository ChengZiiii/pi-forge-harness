import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { registerPool } from "../src/forge/pool/index.js";
import { replaceRoleFile, validateRoleContent } from "../src/forge/pool/validation.js";

const valid = "---\ndescription: Worker\ntools: read\nmodel: test/model\nthinking: high\n---\n\nWork.\n";

describe("worker pool", () => {
  it("registers the interactive command", () => {
    const registerCommand = vi.fn();
    registerPool({ registerCommand } as any);
    expect(registerCommand).toHaveBeenCalledWith("forge-pool", expect.objectContaining({ handler: expect.any(Function) }));
  });

  it("rejects invalid edits and concurrent changes without overwriting", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pool-test-"));
    const file = join(dir, "role.md");
    try {
      await writeFile(file, valid);
      expect(() => validateRoleContent(valid.replace("high", "bogus"))).toThrow(/thinking/);
      await expect(replaceRoleFile(file, valid, valid.replace("high", "bogus"))).rejects.toThrow();
      expect(await readFile(file, "utf8")).toBe(valid);
      await writeFile(file, `${valid}changed`);
      await expect(replaceRoleFile(file, valid, valid.replace("high", "low"))).rejects.toThrow(/changed/);
      expect(await readFile(file, "utf8")).toBe(`${valid}changed`);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});
