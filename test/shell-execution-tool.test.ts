import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createAgentSession, createBashToolDefinition, DefaultResourceLoader, SessionManager, SettingsManager,
  type ExtensionToolContext, type ExtensionFactory, type CreateAgentSessionOptions,
} from "@earendil-works/pi-coding-agent";
import { bindBash, boundedBash } from "../src/forge/shell/tool.js";

const ctx = (cwd: string) => ({
  cwd, hasUI: false, sessionManager: { getSessionId: () => "test-id", getSessionFile: () => undefined },
}) as unknown as ExtensionToolContext;

async function call(command: string, timeout?: number, signal?: AbortSignal, owner?: Parameters<typeof boundedBash>[1]) {
  const cwd = process.cwd();
  const tool = boundedBash(cwd, owner);
  const result = await tool.execute("test", { command, timeout }, signal, undefined, ctx(cwd));
  return { ...result, text: result.content.map(item => item.type === "text" ? item.text : "").join("") };
}

describe("Pi Bash output contract", () => {
  it("uses the prefix, session environment and second-based clamping", async () => {
    const result = await call(`printf '%s' "$FLAG/$PI_SESSION_ID"; exit 7`, 120000, undefined, { commandPrefix: "export FLAG='中文 space'" });
    expect(result).toMatchObject({ isError: true, structuredContent: { exit_code: 7, status: "failed", clamped: true } });
    expect(result.text).toContain("中文 space/test-id");
    expect(result.text).toMatch(/120000s.*600s/);
  });
  it("keeps Pi truncation and full output file", async () => {
    const result = await call(`node -e 'console.log("x".repeat(80000))'`);
    const file = result.details?.fullOutputPath;
    expect(file).toBeTruthy();
    try {
      expect(result.text).toContain("Full output:");
      expect(readFileSync(file!, "utf8").trim()).toHaveLength(80000);
    } finally { if (file) rmSync(file, { force: true }); }
  });
  it.each(["timeout", "cancelled"])("preserves output on %s", async reason => {
    const result = await call("printf partial; sleep 4", reason === "timeout" ? 0.65 : 3, reason === "cancelled" ? AbortSignal.timeout(650) : undefined);
    expect(result).toMatchObject({ isError: true, structuredContent: { reason, output: "partial" } });
    expect(result.text).toContain("partial");
  });
  it("reports a timeout even before shell startup; rejects expired Worker budget", async () => {
    expect(await call("sleep 2", 0.001)).toMatchObject({ isError: true, structuredContent: { reason: "timeout" } });
    await expect(call("exit 0", 1, undefined, { remainingMs: () => 0 })).rejects.toThrow(/budget/);
  });
  it("does not present grep exit 1 as interrupted", async () => {
    const result = await call("grep -F -- definitely-absent-123 package.json");
    expect(result.structuredContent).toMatchObject({ status: "completed", exit_code: 1, scope: ".", complete: null });
    expect(result.text).not.toContain("incomplete");
  });
  it("does not equate an early successful grep exit with exhaustive traversal", async () => {
    const result = await call("grep -m 1 name package.json");
    expect(result.structuredContent).toMatchObject({ kind: "search", status: "completed", exit_code: 0, scope: ".", complete: null });
    expect(result.text).toContain("Starting cwd: .; traversal coverage unknown");
  });
  it.each(["timeout", "cancelled"])("keeps real grep output and does not relaunch on %s", async reason => {
    const cwd = mkdtempSync(join(tmpdir(), "forge search "));
    const cancel = new AbortController();
    try {
      // Count actual invocations and give GNU grep one match, then keep the
      // input stream open. Cancel only after Pi has delivered that match.
      const commandPrefix = `grep() { printf x >> starts; { printf 'found-one\\n'; sleep 10; } | command grep --line-buffered "$@"; }`;
      const tool = boundedBash(cwd, { commandPrefix });
      const timeout = reason === "timeout" ? 2.5 : 5;
      const result = await tool.execute("search", { command: "grep -F found", timeout }, cancel.signal, update => {
        if (reason === "cancelled" && update.content.some(item => item.type === "text" && item.text.includes("found-one"))) cancel.abort();
      }, ctx(cwd));
      const text = result.content.map(item => item.type === "text" ? item.text : "").join("");
      const info = { kind: "search", status: reason, reason, scope: ".", complete: false, seconds: timeout,
        guidance: "Search incomplete; narrow the directory or file type, or locate filenames first. Do not retry unchanged." };
      expect(result).toMatchObject({ isError: true, details: { shell: info }, structuredContent: { ...info, output: expect.stringContaining("found-one") } });
      expect(text).toContain("found-one");
      expect(text).toContain("Starting cwd: .; traversal coverage unknown");
      expect(text).toContain(info.guidance);
      expect(text).not.toContain(cwd);
      expect(readFileSync(join(cwd, "starts"), "utf8")).toBe("x");
    } finally { cancel.abort(); rmSync(cwd, { recursive: true, force: true }); }
  }, 8000);
  it("does not run a refused request in the foreground", async () => {
    const tool = boundedBash(process.cwd());
    for (const command of ["grep x .", "npm run build"]) {
      await expect(tool.execute("test", { command, run_in_background: true }, undefined, undefined, ctx(process.cwd()))).rejects.toThrow();
    }
  });
});

async function withSession(options: CreateAgentSessionOptions, check: (session: Awaited<ReturnType<typeof createAgentSession>>["session"]) => Promise<void>, factories: ExtensionFactory[] = [bindBash]) {
  const cwd = mkdtempSync(join(tmpdir(), "forge pi shell "));
  const agentDir = join(cwd, "agent");
  const settingsManager = SettingsManager.inMemory({ shellCommandPrefix: "export FROM_PREFIX=enabled", defaultTools: ["read"] });
  const loader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, noThemes: true,
    noPromptTemplates: true, noContextFiles: true, extensionFactories: factories,
  });
  try {
    await loader.reload();
    const { session } = await createAgentSession({ cwd, agentDir, settingsManager, resourceLoader: loader, sessionManager: SessionManager.inMemory(cwd), ...options });
    try { await session.bindExtensions({}); await check(session); }
    finally { session.dispose(); }
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}

describe("real Pi activation", () => {
  it("keeps default-off, no-builtin and excluded tools disabled", async () => {
    for (const opts of [{}, { noTools: "builtin" as const }, { tools: ["read"] }, { excludeTools: ["bash"] }]) {
      await withSession(opts, async session => { expect(session.getActiveToolNames()).not.toContain("bash"); });
    }
  });
  it("wraps active bash, keeps manual Bash native and survives reload", async () => {
    await withSession({ tools: ["bash"] }, async session => {
      for (const reload of [false, true]) {
        if (reload) await session.reload();
        const tool = session.getToolDefinition("bash")!;
        expect(tool.parameters).toHaveProperty("properties.run_in_background");
        expect(tool.renderCall).toBeTypeOf("function");
        expect(tool.renderResult).toBeTypeOf("function");
        const result = await tool.execute("call", { command: "printf $FROM_PREFIX" }, undefined, undefined, ctx(session.cwd));
        expect(result.structuredContent).toMatchObject({ status: "completed", output: "enabled" });
        expect(await session.executeBash("printf $FROM_PREFIX")).toMatchObject({ exitCode: 0, output: "enabled" });
      }
    });
  });
  it("leaves a competing extension alone", async () => {
    const other = createBashToolDefinition(process.cwd());
    await withSession({ tools: ["bash"] }, async session => {
      expect(session.getToolDefinition("bash")?.execute).toBe(other.execute);
    }, [bindBash, pi => pi.registerTool(other)]);
  });
});
