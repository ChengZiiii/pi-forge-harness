import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ForgeLedger } from "../ledger.js";
import type { PreparationResult, PreparedWorkflow, TrustedWorkflowEvent, WorkflowBasis, WorkflowProposal } from "./launch-control.js";
import type { Decision, ModelBinding, WorkflowOperations, WorkflowState } from "./workflow-types.js";

export type DecisionChoice = "start" | "defer" | "attach_goal" | "resume_goal";
export type GoalDecisionDefinition = import("./workflow-types.js").GoalDefinition;
export type WorkflowStore = {
  get(id: string): unknown;
  claim(definitionId: string, session: string, executionId: string): { claimed: boolean; state: string; reason?: string };
  put(id: string, expectedRevision: number | undefined, value: unknown): { revision: number };
  settleClaim?(definitionId: string, session: string, executionId: string, state: "released" | "unknown"): boolean;
  list(cursor?: string, limit?: number): { items: unknown[]; nextCursor?: string };
};

export type { ModelBinding } from "./workflow-types.js";
export type WorkflowLaunchDependencies = {
  workflows: WorkflowOperations;
  ledger?: ForgeLedger;
  getLedger?: () => ForgeLedger | undefined;
  /** Live Pi runtime gate; never persist a readiness result in the root. */
  canDispatch?: () => boolean | { ok: boolean; reason?: string };
  runId?: () => string | undefined;
  ownerGeneration?: () => number | undefined;
  currentSession?: () => string | undefined;
  currentModelBinding?: () => ModelBinding | undefined;
  getAdmissionContext?: () => { manager: import("../../agent-manager.js").AgentManager; reconciler: { admitAuthorized: (input: { session: string; objectId: string; rootId: string; ownerEpoch: number; decisionId: string; nextState: WorkflowState; allowedTaskIds: string[] }) => { admitted: number; eligible?: number; publish?: () => void; blocked: string[] } | undefined } } | undefined;
  verifyBasis: (basis: WorkflowBasis, session: string, project: string) => { valid: boolean; digest?: string; approved: boolean; reason?: string };
  releaseProjectClaim?: (project: string, definitionId: string, session: string, executionId: string, terminalState: "released" | "unknown") => void;
  intervene?: (callId: string, action: string, reason: string, ctx: ExtensionContext) => Promise<string>;
  onStarted?: (session: string, objectId: string) => void | string;
  isTrustedContext: (ctx: ExtensionContext, project: string) => boolean;
  projectForSession: (session: string) => string | undefined;
  roleDigest?: (role: string, ctx: ExtensionContext) => string | undefined;
  isRoleAvailable: (role: string) => boolean;
  createContext: (session: string) => ExtensionContext | undefined;
  projectStore?: (project: string) => WorkflowStore | undefined;
  persistRequestBinding?: (session: string, requestId: string, binding: ModelBinding) => void;
  readRequestBinding?: (session: string, requestId: string) => ModelBinding | undefined;
  now?: () => number;
};

export type DecisionResult =
  | { status: "started"; objectId: string; revision: number; generation: number; mode: string; executionAuthorization: string; supervision: string }
  | { status: "deferred"; ref: string; objectId: string; reason: string }
  | { status: "needs_input" | "stale" | "blocked"; ref?: string; objectId?: string; missing: string[]; warnings: string[]; committedDecisionId?: string; admittedTaskIds?: string[] };

export type WorkflowInspectProjection = {
  sessionId: string;
  objectId: string;
  rootId: string | null;
  targetId: string | null;
  ownerEpoch: number | null;
  revision: number | null;
  kind: "direct" | "composite" | "execution" | "plan";
  sourceType: WorkflowBasis["kind"] | null;
  mode: "solo" | "crew" | "swarm";
  progress: { accepted: number | null; total: number | null; currentTask: string | null };
  supervision: "none" | "queued" | "active" | "paused" | "blocked";
  dispatch: "stopped" | "paused" | "blocked" | "enabled" | "not-started";
  stop: "stopped" | "none";
  reasons: string[];
  nextAction: string;
  goal: { id: string | null; turnsUsed: number | null; maxTurns: number | null; elapsedMinutes: number | null; maxMinutes: number | null; activeSince: number | null; noProgress: number | null } | null;
  queueHead: { objectId: string | null; rootId: string | null } | null;
  tasks: { running: number | null; failed: number | null; blocked: number | null; pendingVerification: number | null; unique: number | null } | null;
};

export interface WorkflowLaunchServiceContract {
  updateArrangement?(session: string, object: string, update: import("./arrangement.js").ArrangementUpdate): WorkflowState;
  planPreview?(session: string, ref: string): string[];
  checkSourceForResume?(state: WorkflowState, taskId?: string): void;
  prepare(input: { session: string; rootId?: string; objectId: string; targetId: string; basis: unknown; proposal: unknown; definitionRevision?: number }): PreparationResult;
  decide(ref: string, choice: DecisionChoice, event: TrustedWorkflowEvent, goal?: GoalDecisionDefinition): DecisionResult;
  controlRef(session: string, objectId: string): string | undefined;
  control(ref: string, action: "pause_supervision" | "resume_supervision" | "pause_dispatch" | "resume_dispatch" | "cancel", event: TrustedWorkflowEvent): { status: "applied" | "blocked" | "stale"; objectId?: string; reasons: string[] };
  inspect(session: string, object: string): WorkflowInspectProjection;
  getPrepared(ref: string): PreparedWorkflow | undefined;
  preparedFor(session: string, objectId: string): PreparedWorkflow | undefined;
  listProject(project: string, cursor?: string, limit?: number): { items: unknown[]; nextCursor?: string };
  prepareProjectRemoval(project: string, session: string, id: string, revision: number): () => void;
  saveProjectDefinition(project: string, definitionId: string, revision: number | undefined, basis: WorkflowBasis, proposal: WorkflowProposal): { id: string; revision: number; dispatched: false };
  claimProjectDefinition(project: string, definitionId: string, session: string, executionId: string): { claimed: boolean; reason?: string };
  releaseProjectDefinition(project: string, definitionId: string, session: string, executionId: string, terminal: "released" | "unknown"): boolean;
  currentGoalBinding?(session: string): ModelBinding | undefined;
  captureRequestBinding(session: string, requestId: string): ModelBinding | undefined;
  verifyRequestBinding(session: string, requestId: string): { valid: boolean; reason?: string };
  requireRequestBinding(session: string, requestId: string): void;
  removeRequestBinding(session: string, requestId: string): void;
  admit: import("./composite-types.js").StageAdmission;
  registerCompositeAdapter(id: string, adapter?: import("./composite-types.js").CompositeAdapter): () => void;
}
