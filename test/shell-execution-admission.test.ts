import { beforeEach, expect, it, vi } from "vitest";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { BackgroundRequestContext } from "../src/forge/shell/background.js";
import { boundedBash } from "../src/forge/shell/tool.js";

// Exercise Pi's actual prefix handling, but never run a background process.
const { confirm, launch } = vi.hoisted(() => ({ confirm: vi.fn(), launch: vi.fn() }));
vi.mock("../src/forge/shell/execution.js", () => ({ launchShell: launch }));
vi.mock("../src/forge/shell/background.js", () => ({
  requestBackground: async (_ctx: unknown, request: BackgroundRequestContext) => {
    confirm(request.command);
    await request.launch(new AbortController().signal, () => {});
    return "started #fake";
  },
}));

beforeEach(() => {
  confirm.mockClear();
  launch.mockReset().mockResolvedValue({ done: Promise.resolve({ exitCode: 0 }) });
});

function request(command: string, commandPrefix?: string) {
  const cwd = process.cwd();
  const ctx = {
    cwd, tools: [{ name: "bash" }], hasUI: true,
    sessionManager: { getSessionId: () => "fixture", getSessionFile: () => undefined },
  } as unknown as ExtensionToolContext;
  return boundedBash(cwd, { commandPrefix }).execute("test", { command, run_in_background: true }, undefined, undefined, ctx);
}

it.each([
  "npm run deploy", "npm test && echo", "npm test; echo x", "npm test | cat", "npm test &",
  "npm run $(echo build)", "npm test `echo x`", "npm test > log", "npm test < input",
  "npm test\necho x", "npm test\n", "echo npm run build", "X=1 npm test", "npm run build -- deploy",
  "cargo clean", "dotnet publish", "grep hello .",
])("refuses before confirmation and launch: %j", async command => {
  await expect(request(command)).rejects.toThrow(/single explicit build\/test/);
  expect(confirm).not.toHaveBeenCalled();
  expect(launch).not.toHaveBeenCalled();
});

it("rechecks the complete Pi command including a configured prefix", async () => {
  await expect(request("npm run build", "export FLAG=1")).rejects.toThrow(/single explicit build\/test/);
  expect(confirm).not.toHaveBeenCalled();
  expect(launch).not.toHaveBeenCalled();
});

it("sends a single npm run build through the confirmation gate exactly once", async () => {
  const result = await request("npm run build");
  expect(confirm).toHaveBeenCalledExactlyOnceWith("npm run build");
  expect(launch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ command: "npm run build", requireTree: true }));
  expect(result.structuredContent).toMatchObject({ status: "started", receipt: "started #fake" });
});
