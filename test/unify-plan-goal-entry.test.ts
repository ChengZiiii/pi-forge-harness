import { afterEach, expect, it, vi } from "vitest";
import { createEventBus, createExtensionRuntime } from "@earendil-works/pi-coding-agent";
import { loadExtensionFromFactory } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js";
import { registerWorkflowCommands } from "../src/forge/workflows/commands.js";
import { canonicalClaimPath } from "../src/forge/ledger.js";
import { CombinedAutocompleteProvider } from "@earendil-works/pi-tui";
import { setSessionPermissionOverride, clearSessionPermissionState } from "../src/forge/permission-mode.js";
import { fixture, launchFixture } from "./workflow-admission-fixture.js";
import { portableWorkflowState, saveProjectWorkflowFile } from "../src/forge/workflows/project-workflow-files.js";
import { renderPlan } from "../src/forge/workflows/plan-file.js";

vi.mock("../src/current-trust.js", () => ({ currentTrust: () => true }));
afterEach(() => vi.unstubAllEnvs());
const legacy = {
  plan: "entry help list show status check write new enter edit exit approve approve-run approve_run run pause resume stop discard reopen handoff tick close",
  goal: "list dashboard show status check write approve pause resume discard complete attach detach revise",
};
const kinds = ["plan", "goal"] as const;
async function setup() {
  const f = fixture();
  vi.stubEnv("PI_CODING_AGENT_DIR", f.directory);
  f.runId = "entry-canonical";
  f.ledger.createRun({runId: f.runId, project: canonicalClaimPath(f.directory), parentSession: f.session});
  f.ownerGeneration = f.ledger.acquireControl(f.runId, "entry-owner");
  f.workflows.attach(f.ledger, f.runId, f.ownerGeneration, f.session);
  launchFixture(f);
  const runtime = createExtensionRuntime();
  let handle: any;
  const ext = await loadExtensionFromFactory(pi => { handle = registerWorkflowCommands(pi, f.workflows); }, f.directory, createEventBus(), runtime);
  const ctx: any = { cwd: f.directory, hasUI: true, mode: "rpc", sessionManager: { getSessionId: () => f.session },
    signal: new AbortController().signal, model: { id: "local", provider: "fixture" }, isIdle: () => true, hasPendingMessages: () => false,
    ui: { notify: vi.fn(), confirm: vi.fn(async () => false), input: vi.fn(async () => "demo"), select: vi.fn(), setWidget: vi.fn() } };
  const emit = async (event: string, data: any = {}) => {
    for (const fn of ext.handlers.get(event) ?? []) { const result = await fn(data, ctx); if (result) return result; }
  };
  const names = ["Agent", ...ext.tools.keys()];
  const send = vi.fn();
  Object.assign(runtime, { getSettings: () => ({}), getActiveTools: () => names, getAllTools: () => names.map(name => ({ name, sourceInfo: ext.sourceInfo })), sendUserMessage: send, setActiveTools: vi.fn() });
  f.handlers.get("session_start")!({}, ctx);
  await emit("session_start");
  const cmd = (kind: string) => ext.commands.get(kind)!;
  const run = (kind: string, args = "") => cmd(kind).handler(args, ctx);
  return { ...f, ctx, handle, names, runtime, emit, send, cmd, run, ext };
}

it("preserves Plan Mode confirmation and explicit diagnostics", async () => {
  const h = await setup();
  for (const args of ["new", "new demo"]) await h.run("plan", args);
  expect(h.ctx.ui.input).toHaveBeenCalledOnce();
  expect(h.ctx.ui.confirm).toHaveBeenCalledTimes(2);
  expect(h.ctx.ui.confirm.mock.calls[1][0]).toContain("Enter Plan Mode (new): demo");
  await h.run("plan", "entry");
  expect(JSON.parse(h.ctx.ui.notify.mock.lastCall[0])).toMatchObject({ objects: [], mode: { mode: "normal" } });
  await h.run("plan", "list");
  expect(JSON.parse(h.ctx.ui.notify.mock.lastCall[0])).toEqual([]);
  await h.run("goal", "list");
  const list = h.ctx.ui.notify.mock.lastCall[0];
  await h.run("goal", "dashboard");
  expect(h.ctx.ui.notify.mock.lastCall[0]).toEqual(list);
  expect(h.send).not.toHaveBeenCalled();
});

it.each(kinds)("%s legacy actions and malformed arguments never become requests", async kind => {
  const h = await setup();
  for (const action of [...legacy[kind].split(" "), "write demo {bad", "{bad", "[broken", "draft", ...(kind === "goal" ? ["new"] : [])]) {
    h.ctx.ui.notify.mockClear();
    await h.run(kind, action);
    expect(h.ctx.ui.notify, action).toHaveBeenCalled();
    expect(h.send, action).not.toHaveBeenCalled();
  }
});

it("prints diagnostics only in Pi text mode without polluting protocol streams", async () => {
  const h = await setup();
  h.ctx.hasUI = false;
  const err = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const out = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  try {
    for (const mode of ["print", "json", "rpc"]) {
      h.ctx.mode = mode;
      err.mockClear();
      for (const [kind, action] of [["plan", ""], ["goal", ""], ["plan", "entry"], ["plan", "list"], ["goal", "list"], ["goal", "dashboard"]] as const) {
        await h.run(kind, action);
      }
      if (mode === "print") {
        const text = err.mock.calls.map(([line]) => String(line).trim());
        expect(text).toEqual([expect.stringContaining("/plan list"), expect.stringContaining("/goal list"),
          expect.stringContaining('"mode"'), "[]", expect.stringContaining("No goals"), expect.stringContaining("No goals")]);
      } else expect(err).not.toHaveBeenCalled();
      expect(out).not.toHaveBeenCalled();
    }
    expect(h.send).not.toHaveBeenCalled();
  } finally { err.mockRestore(); out.mockRestore(); }
});

it.each(kinds)("%s bare command shares the menu page and returns, no UI gets guidance", async kind => {
  const h = await setup();
  await h.run(kind);
  await h.handle.showStatus(h.ctx, kind);
  expect(h.ctx.ui.select).toHaveBeenCalledTimes(2);
  expect(h.ctx.ui.select.mock.calls[0].slice(0,2)).toEqual(h.ctx.ui.select.mock.calls[1].slice(0,2));
  expect(h.handle.busy()).toBe(false);
  h.ctx.hasUI = false;
  await h.run(kind);
  expect(h.ctx.ui.notify.mock.lastCall[0]).toContain(`/${kind} list`);
  expect(h.send).not.toHaveBeenCalled();
});

it.each(kinds)("%s completion only edits; submit preserves newlines and disambiguates", async kind => {
  const h = await setup();
  const complete = h.cmd(kind).getArgumentCompletions!;
  const choices = complete("")!;
  expect(choices.map(item => item.label)).toEqual(expect.arrayContaining(["draft", "help", "pause", "resume"]));
  expect(choices.some(item => ["write", "check", "approve_run", "status"].includes(item.label))).toBe(false);
  for (const action of [...legacy[kind].split(" "), "help", "draft", "new"]) expect(complete(action)?.some(item => item.label === action), action).toBe(true);
  expect(complete("draft body")).toBeNull();
  const provider = new CombinedAutocompleteProvider([h.cmd(kind)], h.directory);
  const prefix = `/${kind} dr`;
  const lines = [prefix + "remaining text", "second line"];
  const suggestions = await provider.getSuggestions(lines, 0, prefix.length, { signal: h.ctx.signal });
  const applied = provider.applyCompletion(lines, 0, prefix.length, suggestions!.items[0], suggestions!.prefix);
  expect(applied.lines).toEqual([`/${kind} draft remaining text`, "second line"]);
  // Discarding the returned edit leaves the host's original buffer intact.
  expect(lines).toEqual([prefix + "remaining text", "second line"]);
  const insert = applied.lines[0].slice(kind.length + 2, applied.cursorCol);
  expect(h.send).not.toHaveBeenCalled();
  expect(h.ctx.ui.confirm).not.toHaveBeenCalled();
  const body = kind === "plan" ? "new demo\n  path" : "attach demo\n  path";
  for (const prefix of [insert, "draft "]) await h.run(kind, prefix + body);
  await h.run(kind, "newer  demo\n  path");
  if (kind === "goal") await h.run(kind, "new " + body);
  expect(h.send.mock.calls.map(c => c[0])).toEqual([body, body, "newer  demo\n  path", ...(kind === "goal" ? [body] : [])].map(text => `[${kind}]\n${text}`));
  await h.run(kind, "help");
  const help = h.ctx.ui.notify.mock.lastCall[0];
  for (const choice of choices) expect(help).toContain(choice.label);
  expect(help).toContain("起草");
});

it.each(kinds)("%s submits a document-only draft with no managed state", async kind => {
  const h = await setup();
  let delivered!: Promise<void>;
  h.send.mockImplementation(() => { delivered = (async () => {
    await h.emit("input", { source: "extension" });
    await h.emit("before_agent_start", { messageType: "user", systemPromptOptions: { sections: {} } });
    await h.emit("agent_start");
    await h.emit("message_start", { message: { role: "user" } });
    const input = { kind, title: "Audit", goal: "inspect", ...(kind === "goal" && { maxTurns: 2 }) };
    const toolName = "workflow_create";
    expect(await h.emit("tool_call", { toolName, input: { ...input, kind: "crew" } })).toMatchObject({ block: true });
    expect(await h.emit("tool_call", { toolName, input })).toBeUndefined();
    const saved = await h.ext.tools.get(toolName)!.definition.execute("id", input, h.ctx.signal, undefined, h.ctx);
    expect(saved.details).toMatchObject({ kind, path: expect.any(String) });
    await h.emit("agent_end", { messages: [] });
    await h.emit("agent_settled", { aborted: false });
  })(); });
  await h.run(kind, "Audit in two turns");
  await delivered;
  expect(h.workflows.snapshot(h.session)).toEqual([]);
  expect(h.workflows.projectOriginals(h.session, { kind })).toMatchObject({ total: 1 });
  expect(h.ledger.attemptsForRun(h.runId)).toHaveLength(0);
});

it.each(kinds)("%s still accepts a legacy draft once without executing", async kind => {
  const h = await setup();
  const model = h.ctx.model;
  const tool = `${kind}_write`;
  const args = kind === "plan" ? { object: "proposal", plan: { goal: "Audit", approach: "Inspect", context: "Demo", risks: "None", tasks: ["read"], acceptance: ["reviewed"] } }
    : { object: "proposal", description: "Audit", maxTurns: 2 };
  let delivered!: Promise<void>;
  h.send.mockImplementation(() => { delivered = (async () => {
    await h.emit("input", {source:"extension"});
    const sections: any = {};
    await h.emit("before_agent_start", {messageType:"user", systemPromptOptions:{sections}});
    expect(sections.forge_workflow_entry).toContain(`workflow_create (kind=${kind}`);
    if (kind === "goal") expect(sections.forge_workflow_entry).toContain("maxTurns");
    await h.emit("agent_start");
    await h.emit("message_start", {message:{role:"user"}});
    for (const toolName of ["Agent", "plan_new", "plan_approve_run", "goal_approve", "goal_attach", "crew_begin", "dynamic_prepare"]) {
      expect(await h.emit("tool_call", {toolName, input:{}})).toMatchObject({block:true});
    }
    expect(await h.emit("tool_call", {toolName:tool, input:args})).toBeUndefined();
    const write = (input: any) => h.ext.tools.get(tool)!.definition.execute("call",input,h.ctx.signal,undefined,h.ctx);
    if (kind === "goal") await expect(write({object:"missing"})).rejects.toThrow(/turns/);
    await write(args);
    await expect(write(args)).rejects.toThrow(/already exists/);
    await h.emit("agent_end", {messages:[]});
    await h.emit("agent_settled", {aborted:false});
  })(); });
  await h.run(kind, `Audit
2 turns`);
  await delivered;
  expect(h.send).toHaveBeenCalledOnce();
  expect(h.ctx.model).toBe(model);
  expect(h.ctx.ui.confirm).not.toHaveBeenCalled();
  expect(h.workflows.getMode(h.session).mode).toBe("normal");
  const states = h.workflows.snapshot(h.session);
  expect(states).toHaveLength(1);
  expect(states[0].executionAuthorization).toBeUndefined();
  expect(states[0].goal?.authorization).toBeUndefined();
  // The dashboard queue includes blocked drafts, not just eligible deliveries.
  const decision = h.workflows.goalDecision(h.session);
  expect(decision.action).toBe("stop");
  expect(decision.queue.filter(item => !item.reason)).toHaveLength(0);
  expect(states[0].goal?.continuationEvents ?? []).toHaveLength(0);
  expect(states[0].goal?.turnsUsed ?? 0).toBe(0);
  expect(h.ledger.attemptsForRun(h.runId)).toHaveLength(0);
  await h.run(kind);
  await h.handle.showStatus(h.ctx, kind);
  expect(h.ctx.ui.select).toHaveBeenCalledTimes(2);
  expect(h.ctx.ui.select.mock.calls[0][1]).toEqual(h.ctx.ui.select.mock.calls[1][1]);
  expect(JSON.stringify(h.ctx.ui.select.mock.calls[0][1])).toContain("Audit");
  expect(h.handle.busy()).toBe(false);
  expect(h.send).toHaveBeenCalledOnce();
});

it.each(kinds)("%s cancelled, switched and disabled submissions leave ordinary input untouched", async kind => {
  const h = await setup();
  const model = h.ctx.model;
  setSessionPermissionOverride(h.session, "readOnly");
  try {
    await h.run(kind, "read only");
    expect(h.ctx.ui.notify.mock.lastCall[0]).toContain("readOnly");
  } finally { clearSessionPermissionState(h.session); }
  h.ctx.model = undefined;
  await h.run(kind, "no model");
  h.ctx.model = model;
  const abort = new AbortController(); abort.abort(); h.ctx.signal = abort.signal;
  await h.run(kind, "cancelled");
  h.ctx.signal = new AbortController().signal;
  expect(h.send).not.toHaveBeenCalled();
  let result!: Promise<unknown>;
  h.send.mockImplementation(() => { result = (async () => {
    await h.emit("session_before_switch");
    return h.emit("input", {source:"extension"});
  })(); });
  await h.run(kind, "changed");
  expect(await result).toEqual({action:"handled"});
  h.names.splice(h.names.indexOf(`${kind}_write`), 1);
  await h.run(kind, "disabled");
  expect(h.ctx.ui.notify.mock.lastCall[0]).toContain(`${kind}_write`);
  expect(h.send).toHaveBeenCalledOnce();
  expect(h.runtime.setActiveTools).not.toHaveBeenCalled();
  const sections = {};
  expect(await h.emit("input", {source:"rpc", text:"normal", images:[{type:"image"}]})).toBeUndefined();
  await h.emit("before_agent_start", {messageType:"user", systemPromptOptions:{sections}});
  expect(sections).toEqual({});
  expect(await h.emit("tool_call", {toolName:"Agent", input:{}})).toBeUndefined();
  expect(h.workflows.snapshot(h.session)).toEqual([]);
});

const demo = { object: "demo", plan: { goal: "Original", context: "Review", approach: "Read", tasks: ["inspect"], risks: "None", acceptance: ["checked"] } };

it("plan_show locates one project original by exact source object and rejects ambiguous copies", async () => {
  const h = await setup();
  const plan = renderPlan(demo.plan, "now");
  const [first] = portableWorkflowState({ object: "launch", plan }, "first");
  const [other] = portableWorkflowState({ object: "launcher", plan }, "other");
  const index = h.ledger.workflowFileIndex(h.directory);
  saveProjectWorkflowFile(h.directory, first!, index);
  saveProjectWorkflowFile(h.directory, other!, index);
  const show = () => h.ext.tools.get("plan_show")!.definition.execute("call", { object: "launch" }, h.ctx.signal, undefined, h.ctx);
  const result = await show();
  expect(JSON.parse(result.content[0].text).item.id).toBe(first!.id);
  const [duplicate] = portableWorkflowState({ object: "launch", plan }, "second");
  saveProjectWorkflowFile(h.directory, duplicate!, index);
  await expect(show()).rejects.toThrow(/ambiguous/);
});

it.each(kinds)("D1 %s retains draft scope across retry but releases it on an independent user message", async kind => {
  const h = await setup();
  const write = (goal: string) => h.ext.tools.get("plan_write")!.definition.execute("call", { ...demo, plan: { ...demo.plan, goal } }, h.ctx.signal, undefined, h.ctx);
  await write("Original");
  const before = h.workflows.snapshot(h.session);
  let chain!: Promise<void>;
  h.send.mockImplementation(() => { chain = (async () => {
    await h.emit("input", { source: "extension" });
    await h.emit("before_agent_start", { messageType: "user", systemPromptOptions: { sections: {} } });
    await h.emit("agent_start");
    await h.emit("message_start", { message: { role: "user" } });
    const dispatch = () => h.emit("tool_call", { toolName: "Agent", input: {} });
    expect(await dispatch()).toMatchObject({ block: true });
    for (let i = 0; i < 2; i++) {
      await h.emit("agent_end", { messages: [{ role: "assistant", stopReason: "error" }] });
      h.ctx.signal = new AbortController().signal;
      await h.emit("agent_start");
      await h.emit("message_start", { message: { role: "assistant" } });
      expect.soft(await dispatch()).toMatchObject({ block: true });
      expect(await h.emit("tool_call", { toolName: `${kind}_write`, input: {} })).toBeUndefined();
      if (kind === "plan") await expect.soft(write("Overwrite")).rejects.toThrow(/already exists/);
    }
    expect(h.workflows.snapshot(h.session)).toEqual(before);
    await h.emit("message_start", { message: { role: "user" } });
    expect(await dispatch()).toBeUndefined();
    await h.emit("agent_end", { messages: [] });
    await h.emit("agent_settled", { aborted: false });
  })(); });
  await h.run(kind, "Review in 2 turns");
  await chain;
  expect(h.send).toHaveBeenCalledOnce();
  expect(h.ledger.attemptsForRun(h.runId)).toHaveLength(0);
});

it.each(kinds)("D2 %s does not require Agent to draft but refuses a replaced write tool", async kind => {
  const h = await setup();
  h.names.splice(h.names.indexOf("Agent"), 1);
  await h.emit("session_start");
  await h.run(kind, "review in two turns");
  expect(h.send).toHaveBeenCalledOnce();
  const all = h.runtime.getAllTools();
  h.runtime.getAllTools = () => all.map(tool => tool.name === `${kind}_write` ? { ...tool, sourceInfo: { ...tool.sourceInfo, path: "other-extension" } } : tool);
  await h.run(kind, "not delivered");
  expect(h.send).toHaveBeenCalledOnce();
  expect(h.ctx.ui.notify.mock.lastCall[0]).toContain(`${kind}_write`);
  expect(h.runtime.setActiveTools).not.toHaveBeenCalled();
});

it("D3 detects bound edit conflict before submitting and preserves the draft and mode", async () => {
  const h = await setup();
  await h.ext.tools.get("plan_write")!.definition.execute("call", demo, h.ctx.signal, undefined, h.ctx);
  h.ctx.ui.confirm.mockResolvedValueOnce(true);
  await h.run("plan", "edit demo");
  const before = h.workflows.snapshot(h.session), mode = h.workflows.getMode(h.session);
  expect(mode).toMatchObject({ mode: "plan", selectedObject: "demo" });
  await h.run("plan", "draft new audit");
  expect(h.send).not.toHaveBeenCalled();
  expect(h.ctx.ui.notify.mock.lastCall[0]).toMatch(/demo.*\/plan exit/);
  expect(h.workflows.getMode(h.session)).toEqual(mode);
  expect(h.workflows.snapshot(h.session)).toEqual(before);
  expect(h.ctx.ui.confirm).toHaveBeenCalledOnce();
});

it.each(kinds)("D4 %s preserves first-line indentation and blank lines without losing legacy priority", async kind => {
  const h = await setup();
  await h.run(kind, "  list");
  await h.run(kind, "\n  {bad");
  expect(h.send).not.toHaveBeenCalled();
  for (const body of ["  first\n  second", "\n  first\n\tsecond", "\r\n\tfirst\r\nlast  "]) {
    await h.run(kind, body);
    await h.run(kind, `draft ${body}`);
    expect(h.send.mock.calls.slice(-2).map(c => c[0])).toEqual(Array(2).fill(`[${kind}]\n${body}`));
  }
});

async function supervised(...ids: string[]) {
  const h = await setup();
  vi.stubEnv("PI_FORGE_AUTO_WAKE_ENABLED", "1");
  h.ctx.ui.confirm.mockResolvedValue(true);
  for (const id of ids) {
    await h.run("goal", `write ${id} {"description":"same title","checks":[{"kind":"contains","file":"proof.txt","text":"ok"}],"maxTurns":4}`);
    await h.run("goal", `approve ${id}`);
    expect(h.workflows.getState(h.session, id).goal?.authorization).toBeTruthy();
  }
  h.ctx.ui.confirm.mockClear();
  return h;
}

it("controls unique supervision without a UI, preserving dispatch and budget on replay", async () => {
  const h = await supervised("one");
  h.ctx.hasUI = false;
  const read = () => h.workflows.getState(h.session, "one");
  await h.run("goal", "pause");
  expect(read()).toMatchObject({ paused: false, goal: { supervisionPaused: true, turnsUsed: 0 } });
  const before = read();
  await h.run("goal", "pause one");
  expect(read()).toEqual(before);
  await h.run("goal", "resume");
  expect(read().goal?.supervisionPaused).toBe(false);
  expect(h.ctx.ui.confirm).not.toHaveBeenCalled();
});

it("does not guess between same-name Goals, accept cancellation or apply a late selector", async () => {
  const h = await supervised("one", "two");
  const read = () => h.workflows.snapshot(h.session);
  const initial = read();
  h.ctx.hasUI = false;
  await h.run("goal", "pause");
  expect(h.ctx.ui.notify.mock.lastCall[0]).toMatch(/Ambiguous Goal/);
  h.ctx.hasUI = true;
  await h.run("goal", "pause");
  expect(read()).toEqual(initial);
  h.ctx.ui.select.mockImplementationOnce(async (_title: string, labels: string[]) => {
    expect(new Set(labels).size).toBe(2);
    await h.run("goal", "pause two");
    await h.run("goal", "resume two");
    return labels.find(label => label.startsWith("two "));
  });
  await h.run("goal", "pause");
  expect(h.ctx.ui.notify.mock.lastCall[0]).toMatch(/changed during selection/);
  expect(read().some(s => s.goal?.supervisionPaused)).toBe(false);
  h.ctx.ui.select.mockImplementationOnce(async (_title: string, labels: string[]) => labels.find(label => label.startsWith("one ")));
  await h.run("goal", "pause");
  expect(read().filter(s => s.goal?.supervisionPaused).map(s => s.object)).toEqual(["one"]);
});
