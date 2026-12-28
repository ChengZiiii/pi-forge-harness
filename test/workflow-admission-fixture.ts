import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach } from "vitest";
import { ForgeLedger } from "../src/forge/ledger.js";
import { registerWorkflows } from "../src/forge/workflows/index.js";
import { WorkflowLaunchService } from "../src/forge/workflows/launch-service.js";
import type { WorkflowStore } from "../src/forge/workflows/workflow-launch-types.js";
import type { TrustedWorkflowEvent, WorkflowBasis, WorkflowProposal } from "../src/forge/workflows/launch-control.js";

const opened: Array<{ ledger: ForgeLedger; directory: string }> = [];
afterEach(() => {
  for (const item of opened.splice(0)) {
    item.ledger.close();
    // Windows may release child-process handles just after SQLite closes.
    // Retry only directory removal; a persistent lock still fails the test.
    rmSync(item.directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
});

export function fixture(options: { now?: () => number; session?: string } = {}) {
  const directory = mkdtempSync(path.join(tmpdir(), "pi-forge-workflow-launch-"));
  const session = options.session ?? "session-a";
  const runId = `run-${session}`;
  const ledger = new ForgeLedger(path.join(directory, "ledger.sqlite"), { now: options.now });
  ledger.createRun({ runId, project: directory, parentSession: session });
  const ownerGeneration = ledger.acquireControl(runId, "fixture-owner");
  const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
  const api = { on(name: string, handler: (event: unknown, ctx: unknown) => void) { handlers.set(name, handler); } } as unknown as ExtensionAPI;
  const workflows = registerWorkflows(api, {
    verifyDecision: decision => decision.id.startsWith("trusted-") || decision.id.startsWith("launch-") ||
      (decision.source === "trusted-ui" && decision.id.startsWith("goal-") && ["attach_goal", "resume_goal"].includes(decision.action)),
    verifySnapshot: () => true,
    now: options.now,
  });
  workflows.attach(ledger, runId, ownerGeneration, session);
  workflows.configureRoleResolver(session, role => `fixture:${role}`);
  opened.push({ ledger, directory });
  return { directory, session, runId, ledger, ownerGeneration, workflows, handlers };
}

export function launchFixture(f: ReturnType<typeof fixture>, options: {
  now?: () => number;
  onStarted?: () => void;
  projectStore?: (project: string) => WorkflowStore | undefined;
  model?: () => { provider: string; modelId: string; source: "explicit" | "inherited" } | undefined;
  sourceApproved?: () => boolean;
  admission?: (input: { session: string; objectId: string; rootId: string; ownerEpoch: number; decisionId: string; allowedTaskIds: string[] }) => { admitted: number; blocked: string[] } | undefined;
} = {}) {
  const context = { cwd: f.directory } as unknown as ExtensionContext;
  const service = new WorkflowLaunchService({
    workflows: f.workflows,
    onStarted: options.onStarted,
    ledger: f.ledger,
    runId: () => f.runId,
    ownerGeneration: () => f.ownerGeneration,
    currentSession: () => f.session,
    currentModelBinding: options.model ?? (() => ({ provider: "fixture-provider", modelId: "fixture-model", source: "explicit" })),
    verifyBasis: basis => ({ valid: true, approved: options.sourceApproved?.() ?? true, digest: basis.kind === "session" ? basis.summaryDigest : basis.kind === "plan" ? basis.digest : basis.digest, reason: "source approval is not independently verified" }),
    getAdmissionContext: options.admission ? () => ({
      manager: {} as never,
      reconciler: { admitAuthorized: input => options.admission!(input) },
    }) : undefined,
    isTrustedContext: (ctx, project) => ctx === context && project === f.directory,
    projectForSession: session => session === f.session ? f.directory : undefined,
    roleDigest: role => `fixture:${role}`,
    isRoleAvailable: role => role === "fixture-reader",
    createContext: session => session === f.session ? context : undefined,
    projectStore: options.projectStore,
    now: options.now,
  });
  f.workflows.configureLaunch(service);
  return service;
}

export function proposal(overrides: Partial<WorkflowProposal> = {}): WorkflowProposal {
  return {
    kind: "direct", mode: "solo", objective: "Inspect the isolated fixture",
    tasks: [{ id: "task-1", description: "Read a fixture", dependencies: [], claims: [], acceptance: ["report fixture"], agent: "fixture-reader" }],
    seats: 1, supervision: "none", ...overrides,
  };
}

export function sessionBasis(sessionId: string, messageId = "message-1"): WorkflowBasis {
  return { kind: "session", sessionId, messageId, summaryDigest: "a".repeat(64) };
}

export function trustedEvent(prepared: { ref: string; sessionId: string; objectId: string }, now = Date.now(), overrides: Partial<TrustedWorkflowEvent> = {}): TrustedWorkflowEvent {
  return { eventId: "event-start-1", sessionId: prepared.sessionId, source: "interactive", objectId: prepared.objectId, preparedRef: prepared.ref, action: "start", createdAt: now, ...overrides };
}
