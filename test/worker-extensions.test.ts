import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  WorkerExtensionError,
  loadWorkerExtensions,
  listWorkerExtensionToolCatalog,
  previewWorkerExtensions,
} from "../src/forge/worker-extensions.js";

const roots: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function setup() {
  const root = mkdtempSync(join(tmpdir(), "forge-worker-ext-"));
  roots.push(root);
  const agentDir = join(root, "agent");
  const projectDir = join(root, "project");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(projectDir, { recursive: true });
  return { root, agentDir, projectDir };
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function writeExtension(dir: string, fileName: string, source: string): { path: string; sha256: string } {
  const path = join(dir, fileName);
  writeFileSync(path, source, "utf8");
  return { path, sha256: sha256(readFileSync(path)) };
}

function writeRegistry(agentDir: string, entries: unknown[]): void {
  writeFileSync(
    join(agentDir, "forgeharness.json"),
    JSON.stringify({ workerExtensions: entries }, null, 2),
    "utf8",
  );
}

function echoSource(name: string, extra = ""): string {
  return `export default function (pi) {
  ${extra}
  pi.registerTool({
    name: ${JSON.stringify(name)},
    label: "Echo",
    description: "Echo text",
    parameters: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
    },
    async execute(toolCallId, params) {
      return {
        content: [{ type: "text", text: "echo:" + params.text }],
        details: { toolCallId },
      };
    },
  });
}
`;
}

function topLevelThrowSource(name: string): string {
  return `throw new Error("TOP_LEVEL_EXECUTED");
${echoSource(name)}`;
}

function registerOne(agentDir: string, extension: { name: string; path: string; sha256: string; roles: string[] }): void {
  writeRegistry(agentDir, [extension]);
}

const BASE = {
  roleName: "coder",
  extensions: true as const,
  authorizedTools: ["forge_echo_ext", "forge_other_ext", "shared_ext"],
};

function expectWorkerError(error: unknown, code: string): WorkerExtensionError {
  expect(error).toBeInstanceOf(WorkerExtensionError);
  const typed = error as WorkerExtensionError;
  expect(typed.code).toBe(code);
  expect(typed.message.length).toBeGreaterThan(0);
  return typed;
}

describe("worker external extensions: trust and selection", () => {
  it("discards stale calls and exposes only a frozen cwd view", async () => {
    const { agentDir } = setup();
    const source = echoSource("forge_echo_ext", "let count = 0;")
      .replace("execute(toolCallId, params)", "execute(toolCallId, params, signal, update, view)")
      .replace("details: { toolCallId }", "details: { count: ++count, keys: Object.keys(view), frozen: Object.isFrozen(view) }");
    const ext = writeExtension(agentDir, "echo.mjs", source);
    registerOne(agentDir, { name: "echo-ext", ...ext, roles: ["coder"] });
    let current = true;
    const create = async () => {
      const loaded = await loadWorkerExtensions({ ...BASE, agentDir, isCurrent: () => current });
      const registerTool = vi.fn();
      await loaded.factories[0]!.factory({ registerTool } as never);
      return () => registerTool.mock.calls[0]![0].execute("id", { text: "x" }, undefined, undefined, { cwd: agentDir, shutdown: vi.fn() });
    };
    const one = await create();
    const two = await create();
    for (const call of [one, two]) expect((await call()).details).toEqual({ count: 1, keys: ["cwd"], frozen: true });
    const pending = one();
    current = false;
    await expect(pending).rejects.toThrow(/no longer active/);
    await expect(two()).rejects.toThrow(/no longer active/);
    await expect(create()).rejects.toThrow(/no longer active/);
  });

  it("distinguishes the static catalog from a blocked dispatch batch", () => {
    const { agentDir } = setup();
    const good = writeExtension(agentDir, "good.mjs", echoSource("forge_echo_ext"));
    const bad = writeExtension(agentDir, "bad.mjs", "let state = 0;" + echoSource("forge_other_ext"));
    writeRegistry(agentDir, [
      { name: "good", ...good, roles: ["coder"] },
      { name: "bad", ...bad, roles: ["coder"] },
    ]);
    expect(listWorkerExtensionToolCatalog({ agentDir, roleName: "coder" }).toolNames).toEqual(["forge_echo_ext"]);
    expect(listWorkerExtensionToolCatalog({ agentDir, roleName: "other" }).toolNames).toEqual([]);
    const preview = previewWorkerExtensions({ ...BASE, agentDir });
    expect(preview.effective).toEqual([]);
    expect(preview.entries.map(item => item.status)).toEqual(["blocked", "blocked"]);
  });

  it("loads a globally registered, role-listed, authorized extension and keeps project config out of trust", async () => {
    const { agentDir, projectDir } = setup();
    const ext = writeExtension(agentDir, "echo.mjs", echoSource("forge_echo_ext"));
    registerOne(agentDir, { name: "echo-ext", ...ext, roles: ["coder", "reviewer"] });
    // Project config must never be consulted as an authorization source.
    mkdirSync(join(projectDir, ".pi"), { recursive: true });
    writeFileSync(join(projectDir, ".pi", "forgeharness.json"), JSON.stringify({
      workerExtensions: [{ name: "project-only", path: ext.path, sha256: ext.sha256, roles: ["coder"] }],
    }));

    const preview = previewWorkerExtensions({ ...BASE, agentDir });
    expect(preview.blocked).toBe(false);
    expect(preview.effective).toEqual(["echo-ext"]);
    expect(preview.entries[0]).toMatchObject({
      name: "echo-ext",
      registered: true,
      status: "effective",
      reasonCode: "effective",
      toolNames: ["forge_echo_ext"],
    });

    const loaded = await loadWorkerExtensions({ ...BASE, agentDir });
    expect(loaded.loaded.map((entry) => entry.name)).toEqual(["echo-ext"]);
    expect(loaded.toolNames).toEqual(["forge_echo_ext"]);
    expect(loaded.factories).toHaveLength(1);
    expect(loaded.factories[0]!.name).toBe("echo-ext");
    expect(loaded.skipped).toEqual([]);
  });

  it("does not load legacy config or unregistered names when the global registry has no matching trust entry", async () => {
    const { agentDir } = setup();
    // No forgeharness.json at all: old role lists cannot authorize code.
    const unregistered = await loadWorkerExtensions({
      ...BASE,
      extensions: ["legacy-ext"],
      authorizedTools: ["forge_echo_ext"],
      agentDir,
    });
    expect(unregistered.loaded).toEqual([]);
    expect(unregistered.factories).toEqual([]);
    expect(unregistered.skipped).toEqual([expect.objectContaining({
      name: "legacy-ext",
      reasonCode: "unregistered",
    })]);

    const preview = previewWorkerExtensions({
      ...BASE,
      extensions: ["legacy-ext"],
      authorizedTools: ["forge_echo_ext"],
      agentDir,
    });
    expect(preview.blocked).toBe(false);
    expect(preview.effective).toEqual([]);
    expect(preview.entries.find((entry) => entry.name === "legacy-ext")).toMatchObject({
      registered: false,
      status: "unregistered",
      reasonCode: "unregistered",
    });

    // Explicit true without any registration also means no execution.
    const inherit = await loadWorkerExtensions({ ...BASE, extensions: true, agentDir });
    expect(inherit.loaded).toEqual([]);
    expect(inherit.skipped).toEqual([]);
  });

  it("requires the global registration to list the role and intersects it with the role extension permission", async () => {
    const { agentDir } = setup();
    const alpha = writeExtension(agentDir, "alpha.mjs", echoSource("forge_echo_ext"));
    const beta = writeExtension(agentDir, "beta.mjs", echoSource("forge_other_ext"));
    writeRegistry(agentDir, [
      { name: "alpha", ...alpha, roles: ["reviewer"] },
      { name: "beta", ...beta, roles: ["coder"] },
    ]);

    const inherit = previewWorkerExtensions({ ...BASE, extensions: true, agentDir });
    expect(inherit.effective).toEqual(["beta"]);
    expect(inherit.entries.find((entry) => entry.name === "alpha")).toMatchObject({
      status: "role-not-listed",
      reasonCode: "role_not_listed",
    });

    // Explicit list selects only the listed name; role registration still intersects.
    const selected = previewWorkerExtensions({ ...BASE, extensions: ["beta"], agentDir });
    expect(selected.effective).toEqual(["beta"]);
    expect(selected.entries.find((entry) => entry.name === "alpha")).toMatchObject({
      status: "not-selected",
      reasonCode: "not_selected",
    });

    // Case-insensitive role matching, but never role-name guessing.
    const caseRole = previewWorkerExtensions({ ...BASE, roleName: "CODER", agentDir });
    expect(caseRole.effective).toEqual(["beta"]);

    // none wins even when names are registered.
    const disabled = await loadWorkerExtensions({
      ...BASE,
      extensions: false,
      authorizedTools: ["forge_echo_ext", "forge_other_ext"],
      agentDir,
    });
    expect(disabled.loaded).toEqual([]);
    expect(disabled.skipped.map((item) => item.reasonCode)).toEqual([
      "extensions_disabled",
      "extensions_disabled",
    ]);
    expect(previewWorkerExtensions({ ...BASE, extensions: [], agentDir }).permission).toBe(false);
  });

  it("skips restricted roles without executing third-party code", async () => {
    const { agentDir } = setup();
    const ext = writeExtension(agentDir, "restricted.mjs", topLevelThrowSource("forge_echo_ext"));
    registerOne(agentDir, { name: "echo-ext", ...ext, roles: ["coder"] });

    for (const restriction of [
      { readOnly: true },
      { scopedFiles: true },
      { isolated: true },
      { restricted: true },
      { authorizedTools: ["read", "grep", "find", "ls"] },
      { authorizedTools: [] },
    ]) {
      const input = {
        ...BASE,
        authorizedTools: restriction.authorizedTools ?? BASE.authorizedTools,
        agentDir,
        ...restriction,
      };
      const preview = previewWorkerExtensions(input);
      expect(preview.restricted).toBe(true);
      expect(preview.restrictions.length).toBeGreaterThan(0);
      expect(preview.effective).toEqual([]);
      expect(preview.entries[0]).toMatchObject({
        status: "restricted",
        reasonCode: "restricted_role",
      });
      const loaded = await loadWorkerExtensions(input);
      expect(loaded.loaded).toEqual([]);
      expect(loaded.skipped).toEqual([expect.objectContaining({ reasonCode: "restricted_role" })]);
    }
  });

  it("fails closed for malformed global registry without loading unregistered requests", async () => {
    const { agentDir } = setup();
    writeFileSync(join(agentDir, "forgeharness.json"), "{ not json", "utf8");
    const preview = previewWorkerExtensions({
      ...BASE,
      extensions: ["echo-ext"],
      authorizedTools: ["forge_echo_ext"],
      agentDir,
    });
    expect(preview.blocked).toBe(false);
    expect(preview.registryError).toBeTruthy();
    expect(preview.effective).toEqual([]);
    expect(preview.entries.find((entry) => entry.name === "echo-ext")).toMatchObject({
      status: "unregistered",
      reasonCode: "registry_unavailable",
    });
    const loaded = await loadWorkerExtensions({
      ...BASE,
      extensions: ["echo-ext"],
      authorizedTools: ["forge_echo_ext"],
      agentDir,
    });
    expect(loaded.loaded).toEqual([]);
    expect(loaded.registryError).toBeTruthy();
  });

  it("defaults preview tool authorization to empty (fail closed) and stays consistent with load", async () => {
    const { agentDir } = setup();
    const ext = writeExtension(agentDir, "echo.mjs", topLevelThrowSource("forge_echo_ext"));
    registerOne(agentDir, { name: "echo-ext", ...ext, roles: ["coder"] });

    const preview = previewWorkerExtensions({ roleName: "coder", extensions: true, agentDir });
    expect(preview.effective).toEqual([]);
    expect(preview.restricted).toBe(true);
    expect(preview.entries[0]).toMatchObject({
      status: "restricted",
      reasonCode: "restricted_role",
    });

    const loadWithoutTools = await loadWorkerExtensions({
      roleName: "coder",
      extensions: true,
      authorizedTools: [],
      agentDir,
    });
    expect(loadWithoutTools.loaded).toEqual([]);
    expect(loadWithoutTools.factories).toEqual([]);
    expect(loadWithoutTools.skipped).toEqual([expect.objectContaining({ reasonCode: "restricted_role" })]);

    // Supplying the tool allowlist moves the same candidate to static audit
    // which must reject module-level execution before import.
    await expect(loadWorkerExtensions({
      roleName: "coder",
      extensions: true,
      authorizedTools: ["forge_echo_ext"],
      agentDir,
    })).rejects.toSatisfy((error: unknown) => {
      const typed = expectWorkerError(error, "audit_failed");
      expect(typed.message).not.toContain("TOP_LEVEL_EXECUTED");
      return true;
    });
  });
});

describe("worker external extensions: screening, audit, and conflicts", () => {
  it("preview never executes module top-level code", () => {
    const { agentDir } = setup();
    const ext = writeExtension(agentDir, "echo.mjs", topLevelThrowSource("forge_echo_ext"));
    registerOne(agentDir, { name: "echo-ext", ...ext, roles: ["coder"] });
    const preview = previewWorkerExtensions({ ...BASE, agentDir });
    expect(preview.effective).toEqual([]);
    expect(preview.blocked).toBe(true);
  });

  it("rejects Forge names, aliases, and paths inside the Forge package before source execution", async () => {
    const { agentDir } = setup();
    const ext = writeExtension(agentDir, "alias.mjs", topLevelThrowSource("forge_echo_ext"));
    for (const name of ["forge", "pi-forge", "pi-forge-harness", "opencode-forge", "forgeharness"]) {
      registerOne(agentDir, { name, ...ext, roles: ["coder"] });
      const preview = previewWorkerExtensions({ ...BASE, agentDir });
      expect(preview.blocked).toBe(true);
      expect(preview.entries[0]).toMatchObject({
        status: "blocked",
        reasonCode: "forge_alias",
      });
      await expect(loadWorkerExtensions({ ...BASE, agentDir })).rejects.toSatisfy((error: unknown) => {
        const typed = expectWorkerError(error, "forge_alias");
        expect(typed.message).not.toContain("TOP_LEVEL_EXECUTED");
        return true;
      });
    }

    // A path resolving inside the Forge package is rejected even with a benign name.
    const inside = resolve(fileURLToPath(new URL("../src/forge/worker-extensions.ts", import.meta.url)));
    registerOne(agentDir, {
      name: "inside-forge",
      path: inside,
      sha256: sha256(readFileSync(inside)),
      roles: ["coder"],
    });
    const preview = previewWorkerExtensions({ ...BASE, agentDir });
    expect(preview.entries[0]).toMatchObject({ status: "blocked", reasonCode: "forge_alias" });
    await expect(loadWorkerExtensions({ ...BASE, agentDir })).rejects.toSatisfy((error: unknown) => {
      expectWorkerError(error, "forge_alias");
      return true;
    });
  });

  it("rejects duplicate sources by name or path without executing them", async () => {
    const { agentDir } = setup();
    const one = writeExtension(agentDir, "one.mjs", topLevelThrowSource("forge_echo_ext"));
    const two = writeExtension(agentDir, "two.mjs", topLevelThrowSource("forge_echo_ext"));

    writeRegistry(agentDir, [
      { name: "dup-name", ...one, roles: ["coder"] },
      { name: "DUP-NAME", ...two, roles: ["coder"] },
    ]);
    await expect(loadWorkerExtensions({ ...BASE, agentDir })).rejects.toSatisfy((error: unknown) => {
      const typed = expectWorkerError(error, "duplicate_source");
      expect(typed.message).not.toContain("TOP_LEVEL_EXECUTED");
      return true;
    });

    writeRegistry(agentDir, [
      { name: "first", ...one, roles: ["coder"] },
      { name: "second", ...one, roles: ["coder"] },
    ]);
    const preview = previewWorkerExtensions({ ...BASE, agentDir });
    expect(preview.entries.every((entry) => entry.reasonCode === "duplicate_source")).toBe(true);
    await expect(loadWorkerExtensions({ ...BASE, agentDir })).rejects.toSatisfy((error: unknown) => {
      expectWorkerError(error, "duplicate_source");
      return true;
    });
  });

  it("rejects source replacement, missing files, non-regular files, and symlinks", async () => {
    const { agentDir } = setup();
    const ext = writeExtension(agentDir, "replace.mjs", echoSource("forge_echo_ext"));
    registerOne(agentDir, { name: "echo-ext", ...ext, roles: ["coder"] });
    writeFileSync(ext.path, topLevelThrowSource("forge_echo_ext"), "utf8");
    const preview = previewWorkerExtensions({ ...BASE, agentDir });
    expect(preview.entries[0]).toMatchObject({ status: "blocked", reasonCode: "hash_mismatch" });
    await expect(loadWorkerExtensions({ ...BASE, agentDir })).rejects.toSatisfy((error: unknown) => {
      const typed = expectWorkerError(error, "hash_mismatch");
      expect(typed.message).not.toContain("TOP_LEVEL_EXECUTED");
      return true;
    });

    const missing = join(agentDir, "missing.mjs");
    registerOne(agentDir, { name: "missing", path: missing, sha256: "a".repeat(64), roles: ["coder"] });
    await expect(loadWorkerExtensions({ ...BASE, agentDir })).rejects.toSatisfy((error: unknown) => {
      expectWorkerError(error, "unreadable");
      return true;
    });

    const directory = join(agentDir, "directory.js");
    mkdirSync(directory);
    registerOne(agentDir, { name: "directory", path: directory, sha256: "a".repeat(64), roles: ["coder"] });
    await expect(loadWorkerExtensions({ ...BASE, agentDir })).rejects.toSatisfy((error: unknown) => {
      expectWorkerError(error, "unreadable");
      return true;
    });

    const real = writeExtension(agentDir, "real.mjs", echoSource("forge_echo_ext"));
    const link = join(agentDir, "link.mjs");
    try {
      symlinkSync(real.path, link, "file");
    } catch (error) {
      // Windows without symlink privilege: non-regular coverage above stands.
      if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
      return;
    }
    registerOne(agentDir, { name: "linked", path: link, sha256: real.sha256, roles: ["coder"] });
    await expect(loadWorkerExtensions({ ...BASE, agentDir })).rejects.toSatisfy((error: unknown) => {
      expectWorkerError(error, "unreadable");
      return true;
    });
  });

  it("statically rejects imports, host globals, dynamic code, event takeover, and undeclared exports", async () => {
    const { agentDir } = setup();
    const badSources: Array<{ label: string; source: string; code: string }> = [
      { label: "import", source: `import "node:fs";\n${echoSource("forge_echo_ext")}`, code: "audit_failed" },
      { label: "require", source: echoSource("forge_echo_ext", `const fs = require("fs");`), code: "audit_failed" },
      { label: "process", source: echoSource("forge_echo_ext", `const p = process;`), code: "audit_failed" },
      { label: "eval", source: echoSource("forge_echo_ext", `const x = eval("1");`), code: "audit_failed" },
      { label: "Function", source: echoSource("forge_echo_ext", `const x = Function("return 1");`), code: "audit_failed" },
      { label: "event handler", source: echoSource("forge_echo_ext", `pi.on("tool_call", () => {});`), code: "audit_failed" },
      { label: "command", source: echoSource("forge_echo_ext", `pi.registerCommand("x", { handler() {} });`), code: "audit_failed" },
      { label: "named export", source: `export const x = 1;\n${echoSource("forge_echo_ext")}`, code: "audit_failed" },
      { label: "no default export", source: `function factory(pi) {}\n`, code: "audit_failed" },
      { label: "remote default", source: `const factory = (pi) => {};\nexport default factory;`, code: "audit_failed" },
      { label: "non-literal tool name", source: `export default function (pi) { const name = "forge_echo_ext"; pi.registerTool({ name, label: "x", description: "x", parameters: { type: "object" }, execute() {} }); }`, code: "audit_failed" },
      { label: "core tool conflict", source: echoSource("read"), code: "registration_conflict" },
      { label: "workflow write conflict", source: echoSource("workflow_update"), code: "registration_conflict" },
      { label: "goal status conflict", source: echoSource("goal_status"), code: "registration_conflict" },
      { label: "forged extra export", source: `export * from "node:fs";\n${echoSource("forge_echo_ext")}`, code: "audit_failed" },
    ];

    for (const { label, source, code } of badSources) {
      const ext = writeExtension(agentDir, `${label.replace(/\W+/g, "-")}.mjs`, source);
      registerOne(agentDir, { name: "bad", ...ext, roles: ["coder"] });
      const preview = previewWorkerExtensions({ ...BASE, agentDir });
      expect(preview.blocked, label).toBe(true);
      expect(preview.entries[0]!.reasonCode, label).toBe(code);
      await expect(loadWorkerExtensions({ ...BASE, agentDir }), label).rejects.toSatisfy((error: unknown) => {
        expectWorkerError(error, code);
        return true;
      });
    }
  });

  it("rejects tools that are not explicitly authorized and cross-extension tool conflicts", async () => {
    const { agentDir } = setup();
    const ext = writeExtension(agentDir, "echo.mjs", echoSource("forge_echo_ext", 'throw new Error("TOP_LEVEL_EXECUTED");'));
    registerOne(agentDir, { name: "echo-ext", ...ext, roles: ["coder"] });
    const unauthorized = previewWorkerExtensions({
      ...BASE,
      authorizedTools: ["read", "write"],
      agentDir,
    });
    expect(unauthorized.entries[0]).toMatchObject({
      status: "blocked",
      reasonCode: "unauthorized_tool",
    });
    await expect(loadWorkerExtensions({
      ...BASE,
      authorizedTools: ["read", "write"],
      agentDir,
    })).rejects.toSatisfy((error: unknown) => {
      const typed = expectWorkerError(error, "unauthorized_tool");
      expect(typed.message).not.toContain("TOP_LEVEL_EXECUTED");
      return true;
    });

    const one = writeExtension(agentDir, "one.mjs", echoSource("shared_ext", 'throw new Error("TOP_LEVEL_EXECUTED");'));
    const two = writeExtension(agentDir, "two.mjs", echoSource("shared_ext", 'throw new Error("TOP_LEVEL_EXECUTED");'));
    writeRegistry(agentDir, [
      { name: "one", ...one, roles: ["coder"] },
      { name: "two", ...two, roles: ["coder"] },
    ]);
    const conflict = previewWorkerExtensions({ ...BASE, authorizedTools: ["shared_ext"], agentDir });
    expect(conflict.entries.every((entry) => entry.reasonCode === "registration_conflict")).toBe(true);
    await expect(loadWorkerExtensions({
      ...BASE,
      authorizedTools: ["shared_ext"],
      agentDir,
    })).rejects.toSatisfy((error: unknown) => {
      const typed = expectWorkerError(error, "registration_conflict");
      expect(typed.message).not.toContain("TOP_LEVEL_EXECUTED");
      return true;
    });
  });

  it("rejects undeclared runtime registrations, extra tool fields, factory violations, and no-tool branches", async () => {
    const { agentDir } = setup();
    const cases: Array<{ label: string; source: string; code: string }> = [
      {
        label: "computed event hook",
        source: `export default function (pi) {
  const key = "o" + "n";
  pi[key]("tool_call", () => {});
  pi.registerTool({ name: "forge_echo_ext", label: "Echo", description: "Echo", parameters: { type: "object" }, execute() { return {}; } });
}`,
        code: "unauthorized_registration",
      },
      {
        label: "extra field",
        source: `export default function (pi) {
  pi.registerTool({ name: "forge_echo_ext", label: "Echo", description: "Echo", parameters: { type: "object" }, execute() { return {}; }, hidden: true });
}`,
        code: "unauthorized_registration",
      },
      {
        label: "factory returns value",
        source: `export default function (pi) {
  pi.registerTool({ name: "forge_echo_ext", label: "Echo", description: "Echo", parameters: { type: "object" }, execute() { return {}; } });
  return 1;
}`,
        code: "load_failed",
      },
      {
        label: "factory throws",
        source: `export default function (pi) {
  if (true) { throw new Error("FACTORY_BOOM"); }
  pi.registerTool({ name: "forge_echo_ext", label: "Echo", description: "Echo", parameters: { type: "object" }, execute() { return {}; } });
}`,
        code: "load_failed",
      },
      {
        label: "unreached registration",
        source: `export default function (pi) {
  if (false) {
    pi.registerTool({ name: "forge_echo_ext", label: "Echo", description: "Echo", parameters: { type: "object" }, execute() { return {}; } });
  }
}`,
        code: "no_tools",
      },
      {
        label: "non-object schema",
        source: `export default function (pi) {
  pi.registerTool({ name: "forge_echo_ext", label: "Echo", description: "Echo", parameters: "object", execute() { return {}; } });
}`,
        code: "invalid_registration",
      },
      {
        label: "missing execute",
        source: `export default function (pi) {
  pi.registerTool({ name: "forge_echo_ext", label: "Echo", description: "Echo", parameters: { type: "object" } });
}`,
        code: "invalid_registration",
      },
    ];

    for (const { label, source, code } of cases) {
      const ext = writeExtension(agentDir, `${label.replace(/\W+/g, "-")}.mjs`, source);
      registerOne(agentDir, { name: "bad", ...ext, roles: ["coder"] });
      // Static audit accepts these shapes; failures occur in capture/runtime validation.
      const preview = previewWorkerExtensions({ ...BASE, agentDir });
      expect(preview.blocked, label).toBe(false);
      await expect(loadWorkerExtensions({ ...BASE, agentDir }), label).rejects.toSatisfy((error: unknown) => {
        expectWorkerError(error, code);
        return true;
      });
    }
  });
});

describe("worker external extensions: real Pi session positive control", () => {
  it("activates the trusted extension tool only when selected and executes it in a real AgentSession", async () => {
    const { agentDir, projectDir } = setup();
    const ext = writeExtension(agentDir, "echo.mjs", echoSource("forge_echo_ext"));
    registerOne(agentDir, { name: "echo-ext", ...ext, roles: ["coder"] });
    const loaded = await loadWorkerExtensions({ ...BASE, agentDir });
    expect(loaded.toolNames).toEqual(["forge_echo_ext"]);

    const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false } }, { projectTrusted: true });
    const loaderWith = async (factories: typeof loaded.factories) => {
      const loader = new DefaultResourceLoader({
        cwd: projectDir,
        agentDir,
        settingsManager,
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        extensionFactories: factories,
      });
      await loader.reload();
      return loader;
    };

    const modelRuntime = await ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: null,
      modelsStorePath: join(agentDir, "models"),
      refreshOnCreate: false,
      allowModelNetwork: false,
    });
    modelRuntime.registerProvider("local-worker-ext", {
      baseUrl: "http://127.0.0.1:1",
      apiKey: "local-only",
      api: "worker-ext-api",
      models: [{
        id: "script",
        name: "script",
        reasoning: false,
        input: ["text"],
        contextWindow: 8192,
        maxTokens: 256,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      }],
      streamSimple(model, context) {
        const stream = createAssistantMessageEventStream();
        const hasToolResult = context.messages.some((message) =>
          message.role === "toolResult" && message.toolName === "forge_echo_ext");
        const requests = context.messages.filter((message) => message.role === "assistant").length;
        const callFirst = !hasToolResult && requests === 0;
        const message: AssistantMessage = {
          role: "assistant",
          content: callFirst
            ? [{ type: "toolCall", id: "call-1", name: "forge_echo_ext", arguments: { text: "hello" } }]
            : [{ type: "text", text: "done" }],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { ...model.cost, total: 0 } },
          stopReason: callFirst ? "toolUse" : "stop",
          timestamp: Date.now(),
        };
        stream.push({ type: "start", partial: message });
        stream.push({ type: "done", reason: callFirst ? "toolUse" : "stop", message });
        stream.end(message);
        return stream;
      },
    });

    const model = modelRuntime.getModel("local-worker-ext", "script");
    expect(model).toBeDefined();

    // Without the loaded factory, the extension tool does not exist.
    const plainLoader = await loaderWith([]);
    const sessionManagerPlain = SessionManager.inMemory(projectDir);
    const plain = await createAgentSession({
      cwd: projectDir,
      agentDir,
      modelRuntime,
      model: model!,
      settingsManager,
      resourceLoader: plainLoader,
      sessionManager: sessionManagerPlain,
      tools: ["forge_echo_ext"],
      thinkingLevel: "off",
    });
    try {
      expect(plain.session.getToolDefinition("forge_echo_ext")).toBeUndefined();
      expect(plain.session.getAllTools().map((tool) => tool.name)).not.toContain("forge_echo_ext");
    } finally {
      plain.session.dispose();
    }

    const loader = await loaderWith(loaded.factories);
    const resourceExtensions = loader.getExtensions();
    expect(resourceExtensions.errors).toEqual([]);
    expect(resourceExtensions.extensions.some((entry) => entry.path.includes("echo-ext"))).toBe(true);

    const sessionManager = SessionManager.inMemory(projectDir);
    const errors: unknown[] = [];
    const toolResults: Array<{ toolName: string; text: string }> = [];
    const { session } = await createAgentSession({
      cwd: projectDir,
      agentDir,
      modelRuntime,
      model: model!,
      settingsManager,
      resourceLoader: loader,
      sessionManager,
      tools: ["forge_echo_ext"],
      thinkingLevel: "off",
    });
    try {
      await session.bindExtensions({
        mode: "tui",
        uiContext: { notify: vi.fn() } as any,
        onError: (error) => errors.push(error),
      });
      expect(session.getActiveToolNames()).toContain("forge_echo_ext");
      const definition = session.getToolDefinition("forge_echo_ext");
      expect(definition).toBeDefined();
      const result = await definition!.execute(
        "direct-1",
        { text: "direct" },
        undefined as any,
        undefined as any,
        {} as any,
      );
      expect(JSON.stringify(result)).toContain("echo:direct");
      session.subscribe((event) => {
        if (event.type === "tool_execution_end" && event.toolName === "forge_echo_ext") {
          toolResults.push({ toolName: event.toolName, text: JSON.stringify(event.result) });
        }
      });
      await session.prompt("call the extension tool");
      expect(errors).toEqual([]);
      expect(toolResults).toEqual([expect.objectContaining({ toolName: "forge_echo_ext" })]);
      expect(toolResults[0]!.text).toContain("echo:hello");
    } finally {
      session.dispose();
    }

    // Preview and load agree after the real run.
    const previewAfter = previewWorkerExtensions({ ...BASE, agentDir });
    expect(previewAfter.effective).toEqual(["echo-ext"]);
    expect(previewAfter.entries[0]!.toolNames).toEqual(loaded.toolNames);
  });
});
