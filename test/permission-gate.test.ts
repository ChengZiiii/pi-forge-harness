/**
 * Central permission gate tests (redesign-permission-modes).
 *
 * Covers main + Worker surfaces, native/Forge/MCP/unknown provenance,
 * standard/legacy/current YOLO/readOnly, nested calls, workflow decision
 * pass-through, existing-deny composition, and owning-session resolution.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const persistedTrust = vi.hoisted(() => new Map<string, boolean>());
const trustProjectRoot = vi.hoisted(() => ({ value: undefined as string | undefined }));
vi.mock("@earendil-works/pi-coding-agent", () => ({
  getAgentDir: vi.fn(() => agentDir),
  ProjectTrustStore: class {
    constructor(_dir: string) {}
    get(path: string) { return persistedTrust.get(path) ?? null; }
    set(path: string, value: boolean) { persistedTrust.set(path, value); }
  },
}));

import {
  clearSessionPermissionState,
  setSessionPermissionOverride,
  type ResolvedPermission,
} from "../src/forge/permission-mode.js";
import {
  evaluatePermissionGate,
  isProvablyReadOnlyCall,
  needsExistingExplicitConfirmation,
  permissionOwnerFromContext,
  registerPermissionGate,
  toolProvenance,
  type PermissionGateCall,
} from "../src/forge/permission-gate.js";
import { canonicalClaimPath } from "../src/forge/ledger.js";
import { clearTrustedProjectRoot, setTrustedProjectRoot } from "../src/project-trust.js";

let agentDir: string;
let projectDir: string;
let otherProject: string;
let originalAgentDirEnv: string | undefined;

const FORGE_PATH = "C:/forge/dist/index.js";
const WORKFLOW_CONFIRM_TOOLS = [
  "plan_new", "plan_enter", "plan_edit", "plan_exit",
  "plan_approve", "plan_approve_run", "plan_run",
  "plan_pause", "plan_resume", "plan_stop",
  "plan_reopen", "plan_discard", "plan_handoff",
  "goal_approve", "goal_pause", "goal_resume", "goal_discard",
  "goal_attach", "goal_detach",
  "crew_begin", "swarm_begin",
] as const;

function permission(overrides: Partial<ResolvedPermission> = {}): ResolvedPermission {
  return { mode: "standard", source: "default", legacy: false, sessionMemory: false, ...overrides };
}

function builtin(name: string) {
  return { name, sourceInfo: { source: "builtin", path: `builtin:${name}` } };
}

function sdk(name: string) {
  return { name, sourceInfo: { source: "sdk", path: `<sdk:${name}>` } };
}

function forgeTool(name: string) {
  return { name, sourceInfo: { source: "user", path: FORGE_PATH, scope: "user", origin: "top-level" } };
}

function otherTool(name: string, extra: Record<string, unknown> = {}) {
  return {
    name,
    sourceInfo: { source: "user", path: "/extensions/mcp-or-third-party/index.js", scope: "user", origin: "top-level" },
    ...extra,
  };
}

function mainTools(): any[] {
  return [
    forgeTool("computer_status"),
    forgeTool("get_subagent_result"),
    forgeTool("plan_help"),
    forgeTool("session_search"),
    forgeTool("grep"),
    forgeTool("find"),
    forgeTool("bash"),
    forgeTool("Agent"),
    forgeTool("computer"),
    forgeTool("todo"),
    forgeTool("plan_list"),
    forgeTool("plan_show"),
    forgeTool("goal_check"),
    forgeTool("swarm_status"),
    forgeTool("swarm_update"),
    ...WORKFLOW_CONFIRM_TOOLS.map(forgeTool),
    forgeTool("plan_write"),
    forgeTool("plan_tick"),
    forgeTool("plan_close"),
    forgeTool("goal_write"),
    forgeTool("goal_complete"),
    forgeTool("crew_close"),
    forgeTool("swarm_close"),
    builtin("read"),
    builtin("ls"),
    builtin("write"),
    builtin("edit"),
    // An MCP-like read-sounding tool with an unverified readOnlyHint must never
    // be treated as provably read-only.
    otherTool("mcp__fs__read_file", { annotations: { readOnlyHint: true } }),
    otherTool("third_party_read"),
  ];
}

function workerTools(): any[] {
  return [
    sdk("grep"),
    sdk("find"),
    sdk("bash"),
    sdk("session_search"),
    sdk("get_subagent_result"),
    sdk("computer_status"),
    sdk("computer"),
    sdk("todo"),
    sdk("Agent"),
    sdk("plan_approve"),
    sdk("plan_write"),
    sdk("goal_complete"),
    builtin("read"),
    builtin("ls"),
    builtin("write"),
    builtin("edit"),
    otherTool("mcp__fs__read_file", { annotations: { readOnlyHint: true } }),
    otherTool("worker_extension_tool"),
  ];
}

function createPi(tools: any[]) {
  const handlers = new Map<string, Array<(event: any, ctx: any) => Promise<any> | any>>();
  const pi: any = {
    on: vi.fn((event: string, handler: (event: any, ctx: any) => Promise<any> | any) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {
        const current = handlers.get(event) ?? [];
        const at = current.indexOf(handler);
        if (at >= 0) current.splice(at, 1);
      };
    }),
    getAllTools: vi.fn(() => tools),
  };
  return {
    pi,
    handlers,
    /** Mirror Pi's emitToolCall: first block wins; undefined passes to later handlers. */
    async emit(event: any, ctx: any) {
      for (const handler of handlers.get("tool_call") ?? []) {
        const result = await handler(event, ctx);
        if (result?.block) return result;
      }
      return undefined;
    },
  };
}

function makeCtx(sessionId = "main-1", cwd = projectDir) {
  const ui = {
    confirm: vi.fn(async () => true),
    select: vi.fn(async () => "Yes"),
    input: vi.fn(async () => "x"),
    notify: vi.fn(),
  };
  const ctx: any = {
    cwd,
    hasUI: true,
    ui,
    sessionManager: { getSessionId: () => sessionId },
  };
  return { ctx, ui };
}

function toolCall(toolName: string, input: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  return { type: "tool_call", toolCallId: `call-${toolName}`, toolName, input, ...extra };
}

function writeGlobal(value: unknown) {
  writeFileSync(join(agentDir, "forgeharness.json"), JSON.stringify(value));
}

const expectNoUi = (ui: ReturnType<typeof makeCtx>["ui"]) => {
  expect(ui.confirm).not.toHaveBeenCalled();
  expect(ui.select).not.toHaveBeenCalled();
  expect(ui.input).not.toHaveBeenCalled();
  expect(ui.notify).not.toHaveBeenCalled();
};

beforeEach(() => {
  agentDir = mkdtempSync(join(tmpdir(), "pi-gate-agent-"));
  projectDir = mkdtempSync(join(tmpdir(), "pi-gate-project-"));
  otherProject = mkdtempSync(join(tmpdir(), "pi-gate-other-"));
  mkdirSync(projectDir, { recursive: true });
  originalAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  clearTrustedProjectRoot();
  trustProjectRoot.value = undefined;
  persistedTrust.clear();
  for (const id of ["main-1", "main-2", "worker-session", "owner-session", "owner-yolo"]) {
    clearSessionPermissionState(id);
  }
});

afterEach(() => {
  for (const id of ["main-1", "main-2", "worker-session", "owner-session", "owner-yolo"]) {
    clearSessionPermissionState(id);
  }
  clearTrustedProjectRoot();
  if (originalAgentDirEnv == null) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalAgentDirEnv;
  rmSync(agentDir, { recursive: true, force: true });
  rmSync(projectDir, { recursive: true, force: true });
  rmSync(otherProject, { recursive: true, force: true });
});

describe("tool provenance", () => {
  it("trusts exact native and Forge paths, including Worker SDK tools, and marks MCP/unknown as other", () => {
    const main = createPi(mainTools());
    expect(toolProvenance(main.pi, "read", "main")).toBe("builtin");
    expect(toolProvenance(main.pi, "grep", "main")).toBe("forge");
    expect(toolProvenance(main.pi, "plan_approve", "main")).toBe("forge");
    expect(toolProvenance(main.pi, "mcp__fs__read_file", "main")).toBe("other");
    expect(toolProvenance(main.pi, "third_party_read", "main")).toBe("other");
    expect(toolProvenance(main.pi, "unknown_tool", "main")).toBe("other");

    const worker = createPi(workerTools());
    expect(toolProvenance(worker.pi, "read", "worker")).toBe("builtin");
    expect(toolProvenance(worker.pi, "grep", "worker")).toBe("forge");
    expect(toolProvenance(worker.pi, "plan_approve", "worker")).toBe("forge");
    expect(toolProvenance(worker.pi, "mcp__fs__read_file", "worker")).toBe("other");
    expect(toolProvenance(worker.pi, "worker_extension_tool", "worker")).toBe("other");
  });

  it("fails closed on missing, duplicate, or unavailable tool metadata", () => {
    const missing = createPi([builtin("read")]);
    expect(toolProvenance(missing.pi, "grep", "main")).toBe("other");

    const duplicate = createPi([forgeTool("computer_status"), forgeTool("get_subagent_result"), { name: "grep" }, otherTool("grep")]);
    expect(toolProvenance(duplicate.pi, "grep", "main")).toBe("other");

    const broken: any = { getAllTools: () => { throw new Error("unavailable"); } };
    expect(toolProvenance(broken, "read", "main")).toBe("other");
  });

  it("does not let a spoofed read-sounding third-party tool become read-only", () => {
    const tools = [
      forgeTool("computer_status"),
      forgeTool("get_subagent_result"),
      forgeTool("plan_help"),
      forgeTool("session_search"),
      otherTool("read", { annotations: { readOnlyHint: true } }),
      otherTool("grep"),
    ];
    const fake = createPi(tools);
    expect(toolProvenance(fake.pi, "read", "main")).toBe("other");
    expect(isProvablyReadOnlyCall({ toolName: "read", input: {} }, "other")).toBe(false);
    expect(isProvablyReadOnlyCall({ toolName: "mcp__fs__read_file", input: {} }, "other")).toBe(false);
  });

  it("requires shared Forge anchors; conflicting anchor paths fail closed", () => {
    const noAnchors = createPi([otherTool("grep"), builtin("read")]);
    expect(toolProvenance(noAnchors.pi, "grep", "main")).toBe("other");

    const conflicting = createPi([
      { name: "computer_status", sourceInfo: { source: "user", path: FORGE_PATH } },
      { name: "get_subagent_result", sourceInfo: { source: "user", path: "/different/index.js" } },
      { name: "plan_help", sourceInfo: { source: "user", path: FORGE_PATH } },
      { name: "session_search", sourceInfo: { source: "user", path: FORGE_PATH } },
      forgeTool("grep"),
    ]);
    expect(toolProvenance(conflicting.pi, "grep", "main")).toBe("other");
  });
});

describe("read-only classification", () => {
  it("allows exact native/Forge reads and blocks writes, shell, completion, MCP and unknown calls", () => {
    for (const name of ["read", "grep", "find", "ls"]) {
      expect(isProvablyReadOnlyCall({ toolName: name, input: {} }, "builtin")).toBe(true);
    }
    for (const name of [
      "session_search", "computer_status",
      "workflow_list", "workflow_show", "workflow_validate", "goal_status", "plan_help", "plan_list", "plan_show", "goal_check", "swarm_status", "swarm_update",
    ]) {
      expect(isProvablyReadOnlyCall({ toolName: name, input: {} }, "forge")).toBe(true);
    }
    expect(isProvablyReadOnlyCall(
      { toolName: "get_subagent_result", input: { agent_id: "a1", message_id: "m1" } },
      "forge",
    )).toBe(true);
    for (const input of [
      {},
      { agent_id: "a1" },
      { agent_id: "a1", wait: true },
      { agent_id: "a1", wait: false },
      { agent_id: "a1", verbose: true },
      { agent_id: "a1", message_id: "m1", wait: true },
      { agent_id: "a1", message_id: "m1", wait: false },
      { agent_id: "a1", message_id: "m1", verbose: true },
      { agent_id: "", message_id: "m1" },
      { agent_id: "a1", message_id: " " },
    ]) {
      expect(
        isProvablyReadOnlyCall({ toolName: "get_subagent_result", input }, "forge"),
        JSON.stringify(input),
      ).toBe(false);
    }
    for (const name of ["write", "edit", "bash", "powershell", "plan_write", "goal_write", "plan_tick", "goal_complete"]) {
      expect(isProvablyReadOnlyCall({ toolName: name, input: {} }, "forge")).toBe(false);
    }
    expect(isProvablyReadOnlyCall({ toolName: "grep", input: {} }, "other")).toBe(false);
    expect(isProvablyReadOnlyCall({ toolName: "mcp__fs__read_file", input: {} }, "other")).toBe(false);
    expect(isProvablyReadOnlyCall({ toolName: "unknown", input: {} }, "forge")).toBe(false);
  });

  it("respects exact input shapes for todo, Agent estimate_only and desktop actions", () => {
    expect(isProvablyReadOnlyCall({ toolName: "todo", input: { action: "list" } }, "forge")).toBe(true);
    expect(isProvablyReadOnlyCall({ toolName: "todo", input: { action: "get" } }, "forge")).toBe(true);
    for (const action of ["create", "update", "delete", "clear", undefined]) {
      expect(isProvablyReadOnlyCall({ toolName: "todo", input: action === undefined ? {} : { action } }, "forge")).toBe(false);
    }

    expect(isProvablyReadOnlyCall({ toolName: "Agent", input: { estimate_only: true } }, "forge")).toBe(true);
    expect(isProvablyReadOnlyCall({ toolName: "Agent", input: {} }, "forge")).toBe(false);
    expect(isProvablyReadOnlyCall({ toolName: "Agent", input: { estimate_only: false } }, "forge")).toBe(false);
    expect(isProvablyReadOnlyCall({ toolName: "Agent", input: { estimate_only: "true" } }, "forge")).toBe(false);

    for (const action of ["capture", "zoom", "verify", "wait", "list_apps", "list_windows"]) {
      expect(isProvablyReadOnlyCall({ toolName: "computer", input: { action } }, "forge")).toBe(true);
    }
    for (const action of ["click", "focus_app", "launch_app", "type", undefined]) {
      expect(isProvablyReadOnlyCall(
        { toolName: "computer", input: action === undefined ? {} : { action } },
        "forge",
      )).toBe(false);
    }
    // Desktop read classification requires Forge provenance.
    expect(isProvablyReadOnlyCall({ toolName: "computer", input: { action: "capture" } }, "other")).toBe(false);
  });

  it("identifies existing explicit confirmation surfaces only for Forge provenance", () => {
    for (const toolName of ["goal_start", "goal_approve"]) {
      expect(needsExistingExplicitConfirmation({ toolName, input: {} }, "forge")).toBe(true);
      expect(needsExistingExplicitConfirmation({ toolName, input: { draft: {} } }, "forge")).toBe(false);
    }
    for (const name of WORKFLOW_CONFIRM_TOOLS) {
      expect(needsExistingExplicitConfirmation({ toolName: name, input: {} }, "forge")).toBe(true);
      expect(needsExistingExplicitConfirmation({ toolName: name, input: {} }, "other")).toBe(false);
    }
    for (const name of ["plan_write", "plan_tick", "plan_close", "goal_write", "goal_complete", "crew_close", "swarm_close"]) {
      expect(needsExistingExplicitConfirmation({ toolName: name, input: {} }, "forge")).toBe(false);
    }
    expect(needsExistingExplicitConfirmation({ toolName: "bash", input: { run_in_background: true } }, "forge")).toBe(true);
    expect(needsExistingExplicitConfirmation({ toolName: "bash", input: { run_in_background: "true" } }, "forge")).toBe(false);
    expect(needsExistingExplicitConfirmation({ toolName: "bash", input: {} }, "forge")).toBe(false);
    expect(needsExistingExplicitConfirmation({ toolName: "bash", input: { run_in_background: true } }, "other")).toBe(false);
  });
});

describe("main gate policy and composition", () => {
  it("keeps standard behavior with zero gate prompts", async () => {
    const fake = createPi(mainTools());
    registerPermissionGate(fake.pi, { surface: "main" });
    const { ctx, ui } = makeCtx("main-1");
    for (const [name, input] of [
      ["read", { path: "a.ts" }],
      ["write", { path: "a.ts", content: "x" }],
      ["bash", { command: "echo hi" }],
      ["grep", { pattern: "x" }],
      ["mcp__fs__read_file", { path: "a.ts" }],
      ["plan_approve", { object: "o1" }],
    ] as const) {
      await expect(fake.emit(toolCall(name, input), ctx)).resolves.toBeUndefined();
    }
    expectNoUi(ui);
  });

  it("fails closed when the main session id is missing instead of bypassing global readOnly", async () => {
    writeGlobal({ permission: { version: 2, global: "readOnly" } });
    const { pi, emit } = createPi(mainTools());
    registerPermissionGate(pi, { surface: "main" });
    const { ctx } = makeCtx("main-1");
    ctx.sessionManager.getSessionId = () => undefined;

    await expect(emit(toolCall("write", { path: "a.ts" }), ctx)).resolves.toMatchObject({
      block: true,
      reason: "Main permission owner is unavailable; refusing tool call.",
    });
  });

  it("fails closed when the main project is missing instead of bypassing global readOnly", async () => {
    writeGlobal({ permission: { version: 2, global: "readOnly" } });
    const { pi, emit } = createPi(mainTools());
    registerPermissionGate(pi, { surface: "main" });
    const { ctx } = makeCtx("main-1");
    ctx.cwd = undefined;

    await expect(emit(toolCall("write", { path: "a.ts" }), ctx)).resolves.toMatchObject({
      block: true,
      reason: "Main permission owner is unavailable; refusing tool call.",
    });
  });

  it("preserves standard pass-through with a valid main identity", async () => {
    writeGlobal({ permission: { version: 2, global: "standard" } });
    const { pi, emit } = createPi(mainTools());
    registerPermissionGate(pi, { surface: "main" });
    const { ctx } = makeCtx("main-1", projectDir);

    await expect(emit(toolCall("write", { path: "a.ts" }), ctx)).resolves.toBeUndefined();
  });

  it("lets current full YOLO pass every valid call without adding prompts or overriding denies", async () => {
    setSessionPermissionOverride("main-1", "yolo");
    const tools = mainTools();
    const { pi, emit } = createPi(tools);
    registerPermissionGate(pi, { surface: "main" });
    const { ctx, ui } = makeCtx("main-1");
    for (const [name, input] of [
      ["read", { path: "a.ts" }],
      ["write", { path: "a.ts", content: "x" }],
      ["edit", { path: "a.ts" }],
      ["bash", { command: "npm test" }],
      ["bash", { command: "npm run build", run_in_background: true }],
      ["grep", { pattern: "x" }],
      ["find", { pattern: "*" }],
      ["mcp__fs__read_file", { path: "a.ts" }],
      ["third_party_read", {}],
      ["unknown_tool", {}],
      ["Agent", { prompt: "work" }],
      ["plan_approve", { object: "o1" }],
      ["plan_write", { object: "o1" }],
    ] as const) {
      await expect(emit(toolCall(name, input), ctx)).resolves.toBeUndefined();
    }
    await expect(emit(toolCall("read", { path: "nested.ts" }, { parentToolCallId: "parent-1" }), ctx)).resolves.toBeUndefined();
    expectNoUi(ui);

    // Existing independent denies still win when composed before or after the gate.
    const denyBefore = createPi(tools);
    denyBefore.pi.on("tool_call", () => ({ block: true, reason: "plan mode" }));
    registerPermissionGate(denyBefore.pi, { surface: "main" });
    await expect(denyBefore.emit(toolCall("write", { path: "a.ts" }), ctx)).resolves.toEqual({ block: true, reason: "plan mode" });

    const denyAfter = createPi(tools);
    registerPermissionGate(denyAfter.pi, { surface: "main" });
    denyAfter.pi.on("tool_call", () => ({ block: true, reason: "role denies tool" }));
    await expect(denyAfter.emit(toolCall("write", { path: "a.ts" }), ctx)).resolves.toEqual({ block: true, reason: "role denies tool" });
    expectNoUi(ui);
  });

  it("keeps legacy narrow values unchanged in the gate", async () => {
    for (const legacy of ["session", "readOnly", "yolo"] as const) {
      writeGlobal({ permissionMode: legacy });
      const resolved = { mode: legacy === "session" ? "standard" : legacy, source: "global", legacy: true, sessionMemory: legacy === "session" } as ResolvedPermission;
      expect(evaluatePermissionGate({
        resolved,
        call: { toolName: "write", input: {} },
        provenance: "builtin",
      })).toEqual({
        block: false,
        policy: legacy === "session" ? "standard" : "legacy-narrow",
      });
    }
    writeGlobal({ permissionMode: "yolo" });
    const { pi, emit } = createPi(mainTools());
    registerPermissionGate(pi, { surface: "main" });
    const { ctx, ui } = makeCtx("main-1");
    for (const name of ["write", "bash", "mcp__fs__read_file", "plan_approve"]) {
      await expect(emit(toolCall(name, {}), ctx)).resolves.toBeUndefined();
    }
    expectNoUi(ui);
  });

  it("readOnly allows provable reads/status and nested reads, and blocks non-read or unprovable calls", async () => {
    setSessionPermissionOverride("main-1", "readOnly");
    const { pi, emit } = createPi(mainTools());
    registerPermissionGate(pi, { surface: "main" });
    const { ctx, ui } = makeCtx("main-1");

    const allowed: Array<[string, Record<string, unknown>]> = [
      ["read", { path: "a.ts" }],
      ["ls", { path: "." }],
      ["grep", { pattern: "needle" }],
      ["find", { pattern: "*" }],
      ["get_subagent_result", { agent_id: "a1", message_id: "m1" }],
      ["session_search", { query: "needle" }],
      ["computer_status", {}],
      ["plan_help", {}],
      ["plan_list", {}],
      ["plan_show", { object: "o1" }],
      ["goal_check", { object: "o1" }],
      ["swarm_status", { object: "o1" }],
      ["swarm_update", { object: "o1" }],
      ["todo", { action: "list" }],
      ["todo", { action: "get", id: "t1" }],
      ["Agent", { estimate_only: true }],
      ["computer", { action: "capture" }],
      ["computer", { action: "list_windows" }],
    ];
    for (const [name, input] of allowed) {
      await expect(emit(toolCall(name, input), ctx)).resolves.toBeUndefined();
    }
    await expect(emit(toolCall("read", { path: "nested.ts" }, { parentToolCallId: "parent-1" }), ctx)).resolves.toBeUndefined();

    const blocked: Array<[string, Record<string, unknown>]> = [
      ["write", { path: "a.ts", content: "x" }],
      ["edit", { path: "a.ts" }],
      ["bash", { command: "echo hi" }],
      ["bash", { command: "echo hi", run_in_background: false }],
      ["mcp__fs__read_file", { path: "a.ts" }],
      ["third_party_read", {}],
      ["unknown_tool", {}],
      ["get_subagent_result", { agent_id: "a1" }],
      ["get_subagent_result", { agent_id: "a1", wait: true }],
      ["get_subagent_result", { agent_id: "a1", message_id: "m1", wait: true }],
      ["todo", { action: "create" }],
      ["todo", { action: "update" }],
      ["todo", { action: "delete" }],
      ["Agent", { prompt: "work" }],
      ["Agent", { estimate_only: false }],
      ["computer", { action: "click" }],
      ["computer", { action: "focus_app" }],
      ["computer", { action: "capture_evil" }],
      ["plan_write", { object: "o1" }],
      ["forge_prepare", { groups: ["plan"] }],
      ["plan_tick", { object: "o1", task: 1 }],
      ["plan_close", { object: "o1" }],
      ["goal_write", { object: "o1" }],
      ["goal_complete", { object: "o1" }],
      ["crew_close", { object: "o1" }],
      ["swarm_close", { object: "o1" }],
    ];
    for (const [name, input] of blocked) {
      const result = await emit(toolCall(name, input), ctx);
      expect(result, `${name} should be blocked`).toMatchObject({ block: true });
      expect(result.reason).toContain("provably read-only");
      expect(result.reason).toContain(name);
    }
    const nestedWrite = await emit(toolCall("write", { path: "nested.ts" }, { parentToolCallId: "parent-1" }), ctx);
    expect(nestedWrite).toMatchObject({ block: true });
    expectNoUi(ui);
  });

  it("routes only ordinary explicit background Agent requests to the per-run decision", () => {
    const input = { run_in_background: true };
    expect(needsExistingExplicitConfirmation({ toolName: "Agent", input }, "forge")).toBe(true);
    expect(needsExistingExplicitConfirmation({ toolName: "Agent", input }, "other")).toBe(false);
    for (const extra of [{ schedule: "daily" }, { resume: "existing" }]) {
      expect(needsExistingExplicitConfirmation({ toolName: "Agent", input: { ...input, ...extra } }, "forge")).toBe(false);
    }
  });

  it("readOnly passes workflow decisions and background Bash requests to their existing confirms", async () => {
    setSessionPermissionOverride("main-1", "readOnly");
    const { pi, emit } = createPi(mainTools());
    registerPermissionGate(pi, { surface: "main" });
    const { ctx, ui } = makeCtx("main-1");

    for (const name of WORKFLOW_CONFIRM_TOOLS) {
      await expect(emit(toolCall(name, { object: "o1" }), ctx), name).resolves.toBeUndefined();
    }
    await expect(emit(toolCall("bash", {
      command: "npm run build",
      run_in_background: true,
    }), ctx)).resolves.toBeUndefined();
    // Nested explicit decision still reaches its own handler untouched.
    await expect(emit(toolCall("plan_approve", { object: "o1" }, { parentToolCallId: "parent-1" }), ctx)).resolves.toBeUndefined();
    expectNoUi(ui);

    const calls: PermissionGateCall[] = [
      { toolName: "plan_approve", input: { object: "o1" } },
      { toolName: "bash", input: { command: "npm run build", run_in_background: true } },
    ];
    for (const call of calls) {
      const provenance = toolProvenance(pi, call.toolName, "main");
      expect(evaluatePermissionGate({
        resolved: permission({ mode: "readOnly" }),
        call,
        provenance,
      })).toEqual({ block: false, policy: "existing-confirm" });
    }
  });

  it("does not widen spoofed or non-Forge confirm/background names in readOnly", async () => {
    setSessionPermissionOverride("main-1", "readOnly");
    const tools = [
      forgeTool("computer_status"),
      forgeTool("get_subagent_result"),
      forgeTool("plan_help"),
      forgeTool("session_search"),
      otherTool("plan_approve"),
      otherTool("bash"),
      builtin("read"),
    ];
    const { pi, emit } = createPi(tools);
    registerPermissionGate(pi, { surface: "main" });
    const { ctx, ui } = makeCtx("main-1");
    await expect(emit(toolCall("read", {}), ctx)).resolves.toBeUndefined();
    for (const [name, input] of [
      ["plan_approve", { object: "o1" }],
      ["goal_approve", { object: "o1" }],
      ["bash", { command: "npm run build", run_in_background: true }],
    ] as const) {
      await expect(emit(toolCall(name, input), ctx), name).resolves.toMatchObject({ block: true });
    }
    expectNoUi(ui);
  });

  it("allows built-in native grep/find only with exact builtin provenance", async () => {
    setSessionPermissionOverride("main-1", "readOnly");
    const tools = [
      forgeTool("computer_status"),
      forgeTool("get_subagent_result"),
      forgeTool("plan_help"),
      forgeTool("session_search"),
      builtin("grep"),
      builtin("find"),
      builtin("read"),
      builtin("write"),
    ];
    const { pi, emit } = createPi(tools);
    registerPermissionGate(pi, { surface: "main" });
    const { ctx, ui } = makeCtx("main-1");
    for (const name of ["grep", "find", "read"]) {
      await expect(emit(toolCall(name, { pattern: "*" }), ctx)).resolves.toBeUndefined();
    }
    await expect(emit(toolCall("write", { path: "a.ts" }), ctx)).resolves.toMatchObject({ block: true });
    expectNoUi(ui);
  });

  it("resolves the effective mode per session and trusted project on every call", async () => {
    const key = canonicalClaimPath(projectDir);
    writeGlobal({
      permission: {
        version: 2,
        global: "standard",
        projects: { [key]: { mode: "readOnly" } },
      },
    });
    const { pi, emit } = createPi(mainTools());
    registerPermissionGate(pi, { surface: "main" });

    // Untrusted project ignores its stored override -> global standard passes.
    const untrusted = makeCtx("main-1", projectDir);
    await expect(emit(toolCall("write", {}), untrusted.ctx)).resolves.toBeUndefined();

    setTrustedProjectRoot(projectDir);
    await expect(emit(toolCall("write", {}), untrusted.ctx)).resolves.toBeUndefined();
    untrusted.ctx.isProjectTrusted = () => true;
    // Trusted project -> readOnly blocks write.
    await expect(emit(toolCall("write", {}), untrusted.ctx)).resolves.toMatchObject({ block: true });

    // Session override beats trusted project.
    setSessionPermissionOverride("main-1", "yolo");
    await expect(emit(toolCall("write", {}), untrusted.ctx)).resolves.toBeUndefined();

    // A different session still uses the project readOnly mode.
    const second = makeCtx("main-2", projectDir);
    second.ctx.isProjectTrusted = () => true;
    await expect(emit(toolCall("write", {}), second.ctx)).resolves.toMatchObject({ block: true });
    expectNoUi(untrusted.ui);
    expectNoUi(second.ui);

    // Other untrusted project falls back to global standard.
    const other = makeCtx("main-1", otherProject);
    clearSessionPermissionState("main-1");
    await expect(emit(toolCall("write", {}), other.ctx)).resolves.toBeUndefined();

    // Switching the session override at runtime applies to the next call.
    setSessionPermissionOverride("main-1", "readOnly");
    await expect(emit(toolCall("write", {}), untrusted.ctx)).resolves.toMatchObject({ block: true });
    setSessionPermissionOverride("main-1", undefined);
    await expect(emit(toolCall("write", {}), untrusted.ctx)).resolves.toMatchObject({ block: true });
    expectNoUi(other.ui);
  });

  it("never borrows a shared trusted root to enable project YOLO without live trust", async () => {
    setTrustedProjectRoot(projectDir);
    persistedTrust.set(projectDir, true);
    writeGlobal({ permission: { version: 2, global: "readOnly", projects: { [canonicalClaimPath(projectDir)]: { mode: "yolo" } } } });
    const { ctx } = makeCtx();
    const fake = createPi(mainTools());
    registerPermissionGate(fake.pi);
    await expect(fake.emit(toolCall("write"), ctx)).resolves.toMatchObject({ block: true });
    expect(permissionOwnerFromContext(ctx).isProjectTrusted?.()).toBe(false);
  });

  it("rechecks role trust for project reads and writes while leaving global roles available", async () => {
    const { resolveRoleEnvironment, resolveRoleTarget, listRoleTargets } = await import("../src/forge/pool/role-target.js");
    const { deleteRoleFile } = await import("../src/forge/pool/role-store.js");
    setTrustedProjectRoot(projectDir);
    const { ctx } = makeCtx();
    expect(resolveRoleEnvironment(ctx, { projectTrusted: true }).projectTrusted).toBe(false);
    ctx.isProjectTrusted = () => true;
    const env = resolveRoleEnvironment(ctx);
    for (const dir of [env.projectAgentsDir, env.globalAgentsDir]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "sample.md"), "Role instructions.");
    }
    const target = resolveRoleTarget(env, "sample", "project");
    expect(target.exists).toBe(true);
    persistedTrust.set(projectDir, false);
    expect(resolveRoleTarget(env, "sample", "project").issue).toMatch(/not trusted/i);
    expect(listRoleTargets(env).some(t => t.scope === "project")).toBe(false);
    await expect(deleteRoleFile({ env, target, expectedVersion: target.version! })).rejects.toMatchObject({ code: "trust-changed" });
    const global = resolveRoleTarget(env, "sample", "global");
    expect(global.exists).toBe(true);
    await deleteRoleFile({ env, target: global, expectedVersion: global.version! });
    expect(resolveRoleTarget(env, "sample", "global").exists).toBe(false);
  });

  it("honors persisted project trust revocation despite a cached host trust getter", async () => {
    const { ProjectTrustStore } = await import("@earendil-works/pi-coding-agent");
    const store = new ProjectTrustStore(agentDir);
    store.set(projectDir, true);
    const { ctx } = makeCtx();
    ctx.isProjectTrusted = () => true;
    writeGlobal({ permission: { version: 2, global: "yolo", projects: { [canonicalClaimPath(projectDir)]: { mode: "readOnly" } } } });
    const fake = createPi(mainTools());
    registerPermissionGate(fake.pi);
    await expect(fake.emit(toolCall("write", {}), ctx)).resolves.toMatchObject({ block: true });
    store.set(projectDir, false);
    await expect(fake.emit(toolCall("write", {}), ctx)).resolves.toBeUndefined();
  });

  it("uses live host trust rather than another session's cached project", async () => {
    const key = canonicalClaimPath(projectDir);
    writeGlobal({ permission: { version: 2, global: "yolo", projects: { [key]: { mode: "readOnly" } } } });
    const { ctx } = makeCtx();
    ctx.isProjectTrusted = () => true;
    setTrustedProjectRoot(projectDir);
    setTrustedProjectRoot(otherProject);
    const fake = createPi(mainTools());
    registerPermissionGate(fake.pi);
    await expect(fake.emit(toolCall("write", {}), ctx)).resolves.toMatchObject({ block: true });
    setTrustedProjectRoot(projectDir);
    ctx.isProjectTrusted = () => false;
    await expect(fake.emit(toolCall("write", {}), ctx)).resolves.toBeUndefined();
  });

  it("fails closed for reads when tool metadata is unavailable", async () => {
    setSessionPermissionOverride("main-1", "readOnly");
    const { pi, emit } = createPi(mainTools());
    (pi.getAllTools as any).mockImplementation(() => { throw new Error("metadata unavailable"); });
    registerPermissionGate(pi, { surface: "main" });
    const { ctx, ui } = makeCtx("main-1");
    await expect(emit(toolCall("read", {}), ctx)).resolves.toMatchObject({ block: true });
    expectNoUi(ui);
  });
});

describe("Worker gate ownership and policy", () => {
  it("rechecks main trust on Worker calls without consulting the Worker project", async () => {
    const key = canonicalClaimPath(projectDir);
    writeGlobal({ permission: { version: 2, global: "readOnly", projects: { [key]: { mode: "yolo" } } } });
    const main = makeCtx("main", projectDir);
    const worker = makeCtx("worker", otherProject);
    let trusted = true;
    main.ctx.isProjectTrusted = () => trusted;
    worker.ctx.isProjectTrusted = () => true;
    const owner = { ...permissionOwnerFromContext(main.ctx), projectTrusted: true };
    const { pi, emit } = createPi(workerTools());
    registerPermissionGate(pi, { surface: "worker", owner });
    await expect(emit(toolCall("write"), worker.ctx)).resolves.toBeUndefined();
    trusted = false;
    await expect(emit(toolCall("write"), worker.ctx)).resolves.toMatchObject({ block: true });
    main.ctx.isProjectTrusted = () => { throw new Error("host unavailable"); };
    await expect(emit(toolCall("write"), worker.ctx)).resolves.toMatchObject({ block: true });
  });

  it("uses the fixed owning main session/project, never the Worker's own event context", async () => {
    writeGlobal({ permission: { version: 2, global: "readOnly" } });
    // If the gate wrongly used the Worker's own session id, this override would
    // allow the write; the owning main session remains readOnly.
    setSessionPermissionOverride("worker-session", "yolo");
    const { pi, emit } = createPi(workerTools());
    registerPermissionGate(pi, {
      surface: "worker",
      owner: { sessionId: "owner-session", project: projectDir },
    });
    const workerCtx = makeCtx("worker-session", otherProject);
    await expect(emit(toolCall("read", {}), workerCtx.ctx)).resolves.toBeUndefined();
    await expect(emit(toolCall("write", {}), workerCtx.ctx)).resolves.toMatchObject({ block: true });
    await expect(emit(toolCall("write", {}, { parentToolCallId: "parent-1" }), workerCtx.ctx)).resolves.toMatchObject({ block: true });
    expectNoUi(workerCtx.ui);

    // Conversely an owning session override beats the Worker's own readOnly
    // override and global default.
    setSessionPermissionOverride("owner-yolo", "yolo");
    setSessionPermissionOverride("worker-session", "readOnly");
    const yolo = createPi(workerTools());
    registerPermissionGate(yolo.pi, {
      surface: "worker",
      owner: { sessionId: "owner-yolo", project: projectDir },
    });
    const workerYoloCtx = makeCtx("worker-session", otherProject);
    await expect(yolo.emit(toolCall("write", {}), workerYoloCtx.ctx)).resolves.toBeUndefined();
    await expect(yolo.emit(toolCall("mcp__fs__read_file", {}), workerYoloCtx.ctx)).resolves.toBeUndefined();
    expectNoUi(workerYoloCtx.ui);
  });

  it("applies readOnly to Worker native/Forge/nested/workflow/background calls without prompts", async () => {
    setSessionPermissionOverride("owner-session", "readOnly");
    const { pi, emit } = createPi(workerTools());
    registerPermissionGate(pi, {
      surface: "worker",
      owner: { sessionId: "owner-session", project: projectDir },
    });
    const workerCtx = makeCtx("worker-session", otherProject);

    for (const [name, input] of [
      ["read", { path: "a.ts" }],
      ["ls", { path: "." }],
      ["grep", { pattern: "needle" }],
      ["find", { pattern: "*" }],
      ["session_search", { query: "needle" }],
      ["get_subagent_result", { agent_id: "a1", message_id: "m1" }],
      ["computer_status", {}],
      ["computer", { action: "capture" }],
      ["todo", { action: "list" }],
      ["Agent", { estimate_only: true }],
    ] as const) {
      await expect(emit(toolCall(name, input), workerCtx.ctx), name).resolves.toBeUndefined();
    }
    await expect(emit(toolCall("read", { path: "nested.ts" }, { parentToolCallId: "parent-1" }), workerCtx.ctx)).resolves.toBeUndefined();

    for (const [name, input] of [
      ["write", { path: "a.ts" }],
      ["edit", { path: "a.ts" }],
      ["bash", { command: "echo hi" }],
      ["mcp__fs__read_file", { path: "a.ts" }],
      ["worker_extension_tool", {}],
      ["unknown_tool", {}],
      ["get_subagent_result", { agent_id: "a1" }],
      ["get_subagent_result", { agent_id: "a1", wait: true }],
      ["computer", { action: "click" }],
      ["todo", { action: "create" }],
      ["Agent", { prompt: "work" }],
      ["plan_write", { object: "o1" }],
      ["goal_complete", { object: "o1" }],
    ] as const) {
      await expect(emit(toolCall(name, input), workerCtx.ctx), name).resolves.toMatchObject({ block: true });
    }
    await expect(emit(toolCall("write", {}, { parentToolCallId: "parent-1" }), workerCtx.ctx)).resolves.toMatchObject({ block: true });

    // Explicit workflow/background confirms pass to their existing handlers.
    await expect(emit(toolCall("plan_approve", { object: "o1" }), workerCtx.ctx)).resolves.toBeUndefined();
    await expect(emit(toolCall("bash", {
      command: "npm run build",
      run_in_background: true,
    }), workerCtx.ctx)).resolves.toBeUndefined();
    expectNoUi(workerCtx.ui);
  });

  it("blocks spoofed Worker extension tools named like reads or confirms", async () => {
    setSessionPermissionOverride("owner-session", "readOnly");
    const tools = [
      builtin("read"),
      // An extension tool (not SDK customTool) spoofing a Forge name.
      otherTool("grep"),
      otherTool("session_search"),
      otherTool("plan_approve"),
      otherTool("forge_prepare"),
      otherTool("bash"),
    ];
    const { pi, emit } = createPi(tools);
    registerPermissionGate(pi, {
      surface: "worker",
      owner: { sessionId: "owner-session", project: projectDir },
    });
    const workerCtx = makeCtx("worker-session", otherProject);
    await expect(emit(toolCall("read", {}), workerCtx.ctx)).resolves.toBeUndefined();
    for (const [name, input] of [
      ["grep", { pattern: "x" }],
      ["session_search", { query: "x" }],
      ["plan_approve", { object: "o1" }],
      ["forge_prepare", { groups: ["plan"] }],
      ["bash", { command: "npm run build", run_in_background: true }],
    ] as const) {
      await expect(emit(toolCall(name, input), workerCtx.ctx), name).resolves.toMatchObject({ block: true });
    }
    expectNoUi(workerCtx.ui);
  });

  it("fails closed rather than falling back to a global mode when Worker owner is missing", async () => {
    writeGlobal({ permission: { version: 2, global: "yolo" } });
    setSessionPermissionOverride("worker-session", "yolo");
    const { pi, emit } = createPi(workerTools());
    // Missing owner may not inherit a permissive global YOLO from the host process.
    registerPermissionGate(pi, { surface: "worker" });
    const workerCtx = makeCtx("worker-session", otherProject);
    await expect(emit(toolCall("write", {}), workerCtx.ctx)).resolves.toMatchObject({ block: true });
    expectNoUi(workerCtx.ui);
    expect(permissionOwnerFromContext(workerCtx.ctx)).toMatchObject({
      sessionId: "worker-session",
      project: otherProject,
      projectTrusted: false,
    });
    expect(permissionOwnerFromContext(undefined)).toEqual({});
  });
});
