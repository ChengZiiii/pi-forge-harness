import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { canonicalClaimPath, ForgeLedger } from "../src/forge/ledger.js";
import { setSessionPermissionOverride } from "../src/forge/permission-mode.js";
import { registerWorkflowCommands } from "../src/forge/workflows/commands.js";
import { projectWorkflowStore } from "../src/forge/workflows/workflow-ledger-store.js";
import { portableProjectDefinition, workflowRelativePath } from "../src/forge/workflows/project-workflow-files.js";
import { fixture, launchFixture, proposal, sessionBasis } from "./workflow-admission-fixture.js";

vi.mock("../src/current-trust.js", () => ({ currentTrust: (ctx: { trusted: boolean }) => ctx.trusted }));
afterEach(() => { vi.unstubAllEnvs(); });

function setup() {
  const f = fixture();
  vi.stubEnv("PI_CODING_AGENT_DIR", f.directory);
  const project = canonicalClaimPath(f.directory);
  f.ledger.attachFiles(f.runId, () => project);
  const store = projectWorkflowStore(f.ledger, f.runId, () => f.ownerGeneration, project);
  const service = launchFixture({ ...f, directory: project }, { projectStore: () => store });
  const ctx = { cwd: project, hasUI: true, trusted: true, sessionManager: { getSessionId: () => f.session },
    ui: { confirm: vi.fn(async () => true), notify: vi.fn() } };
  let handler!: (args: string, context: typeof ctx) => Promise<void>;
  const tools = ["read", "write"];
  registerWorkflowCommands({ on() {}, registerTool() {}, getActiveTools: () => tools,
    registerCommand(name: string, command: { handler: typeof handler }) { if (name === "workflow") handler = command.handler; },
  } as never, f.workflows);
  const call = async (args = "delete sample 1") => {
    ctx.ui.notify.mockClear();
    await handler(args, ctx);
    return ctx.ui.notify.mock.calls.at(-1)?.[0];
  };
  const definition = proposal({ mode: "swarm" });
  const save = (revision?: number) => service.saveProjectDefinition(project, "sample", revision, sessionBasis(f.session), definition);
  save();
  return { ...f, call, service, project, ctx, save, store, tools, definition };
}

it("hides a confirmed saved entry without touching its exported file or prior execution history; no revision ABA", async () => {
  const h = setup();
  const file = join(h.project, workflowRelativePath(portableProjectDefinition("sample", 1, { proposal: h.definition })!));
  const before = readFileSync(file);
  expect(h.store.claim("sample", h.session, "old").claimed).toBe(true);
  expect(h.store.settleClaim("sample", h.session, "old", "released")).toBe(true);
  const history = h.store.get("claim:sample");
  expect(await h.call()).toMatch(/Removed saved definition/);
  expect(h.ctx.ui.confirm).toHaveBeenCalledWith(expect.stringContaining("sample v1"), expect.stringContaining("history"));
  expect(JSON.parse(await h.call("list")).items).toEqual([]);
  expect(h.store.get("sample")).toBeUndefined();
  expect(h.store.get("claim:sample")).toEqual(history);
  expect(readFileSync(file)).toEqual(before);
  expect(h.save().revision).toBe(2);
  expect(await h.call()).toMatch(/stale/);
});

it("requires a precise current version, and cancellation leaves it visible", async () => {
  const h = setup();
  for (const args of ["delete sample", "delete sample 1e0", "delete sample 2", "delete sample 1 extra", "delete claim:sample 1"]) expect(await h.call(args)).toMatch(/Usage|stale|scope/);
  expect(h.ctx.ui.confirm).not.toHaveBeenCalled();
  h.ctx.ui.confirm.mockResolvedValue(false);
  await h.call();
  expect(h.store.list().items).toHaveLength(1);
});

it("allows manual deletion with --no-tools when no model tools are active", async () => {
  const h = setup();
  h.tools.length = 0;
  expect(await h.call()).toMatch(/Removed saved definition/);
  expect(h.ctx.ui.confirm).toHaveBeenCalledOnce();
  expect(JSON.parse(await h.call("list")).items).toEqual([]);
});

it.each(["revision", "session", "trust", "readOnly", "active", "unknown", "prepared", "history"])("rechecks %s changes across confirmation", async change => {
  const h = setup();
  h.ctx.ui.confirm.mockImplementation(async () => {
    if (change === "revision") h.save(1);
    if (change === "session") h.ctx.sessionManager.getSessionId = () => "other";
    if (change === "trust") h.ctx.trusted = false;
    if (change === "readOnly") setSessionPermissionOverride(h.session, "readOnly");
    if (change === "active" || change === "unknown") {
      const peer = new ForgeLedger(join(h.directory, "ledger.sqlite"));
      try {
        peer.createRun({ runId: "peer", parentSession: "peer", project: h.project });
        const generation = peer.acquireControl("peer", "other-owner");
        peer.claimProjectDefinition("peer", generation, h.project, "sample", "peer", "new");
        if (change === "unknown") peer.settleProjectDefinition("peer", generation, h.project, "sample", "peer", "new", "unknown");
      } finally { peer.close(); }
    }
    if (change === "prepared") h.service.prepare({ session: h.session, objectId: "other", targetId: "sample", basis: sessionBasis(h.session), proposal: proposal() });
    if (change === "history") h.workflows.bind({ session: h.session, object: "old", targetId: "sample", generation: 0, mode: "solo", paused: false, stopped: true, consumed: [] });
    return true;
  });
  try { expect(await h.call()).toMatch(/stale|Trusted|permission|active or uncertain|referenced/); }
  finally { if (change === "readOnly") setSessionPermissionOverride(h.session, undefined); }
  expect(h.store.list().items).toHaveLength(1);
});

it("rejects non-interactive and Worker requests before confirmation", async () => {
  const h = setup();
  h.ctx.hasUI = false;
  expect(await h.call()).toMatch(/interaction/);
  h.ctx.hasUI = true;
  setSessionPermissionOverride(h.session, "readOnly");
  try { expect(await h.call()).toMatch(/permission/); }
  finally { setSessionPermissionOverride(h.session, undefined); }
  h.workflows.configureDynamic({ isWorker: () => true } as never);
  expect(await h.call()).toMatch(/main session/);
  expect(h.ctx.ui.confirm).not.toHaveBeenCalled();
  expect(h.store.list().items).toHaveLength(1);
});
