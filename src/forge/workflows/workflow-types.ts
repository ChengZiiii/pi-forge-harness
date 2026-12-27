import type { PreparedWorkflow, WorkflowProposal } from "./launch-control.js";
import type { CloseCheck, PlanCheck } from "./plan-file.js";
import type { SwarmLedger, SwarmTask } from "./swarm-scheduler.js";

export type ModelBinding = { provider: string; modelId: string; source: "explicit" | "inherited" };
export type GoalDefinition = { id?: string; description: string; checks: PlanCheck[]; maxMinutes?: number; maxTurns?: number };
export type Decision = { id: string; session: string; object: string; generation: number; digest: string; action: "approve" | "approve_run" | "run" | "pause" | "resume" | "stop" | "reopen" | "discard" | "handoff" | "attach_goal" | "resume_goal"; targetSession?: string; shownVersion?: string; expiresAt?: number; source?: string; scope?: string; goal?: GoalDefinition };
export type ExecutionAuthorization = { decisionId: string; digest: string; version: string; session: string; scope?: string; authorizedAt?: number };
export type GoalState = {
  binding?: ModelBinding;
  activity?: { wakeId: string; turns: string[] };
  id?: string; maxMinutes: number; elapsedMinutes: number; turnsUsed: number; maxTurns: number; noProgress: number; completed?: boolean; description?: string; checks?: PlanCheck[]; authorization?: string; startedAt?: number; lastTurnId?: string; progressSinceSettlement?: boolean; progressEventIds?: string[]; continuationEvents?: string[]; supervisionPaused?: boolean; completionEvidence?: Array<{pass: boolean; evidence: string}>; activeSince?: number; completionRequested?: boolean; completionFailures?: string[] };
export type Stage = { objectId: string; taskId: string; mode: WorkflowProposal["mode"] };
export type CompositeScope = {
  record: PreparedWorkflow;
  stages: readonly Stage[];
  initialTaskIds?: readonly string[];
  modeEpoch: number;
  project: string;
};

export type WorkflowState = {
  projectDraft?: { kind: import("./project-workflow-files.js").ProjectFileKind; title: string; definition: unknown; missing: string[] };
  definitionSource?: (import("./launch-control.js").DefinitionSource & { launchId: string }) | null; userIntervened?: boolean; composite?: CompositeScope; session: string; object: string; generation: number; revision?: number; rootId?: string; targetId?: string; basisKind?: "plan" | "openspec" | "file" | "session"; proposalKind?: "direct" | "composite"; ownerEpoch?: number; roleDigests?: Record<string, string>; plan?: string; approvedDigest?: string; executionAuthorization?: ExecutionAuthorization; planCompletion?: { digest: string; evidence: CloseCheck[]; checks: Array<{ pass: boolean; evidence: string }> }; mode: "solo" | "crew" | "swarm"; paused: boolean; stopped: boolean; goal?: GoalState; goalHistory?: GoalState[]; swarm?: SwarmLedger; wave?: Record<string, number>; consumed: string[] };

/** The narrow workflow facade consumed by launch control; it avoids coupling the service to the runtime module. */
export interface WorkflowOperations {
  getMode(session: string): { mode: "normal" | "plan" | "corrupt"; epoch: number };
  getState(session: string, object: string): WorkflowState;
  snapshot(session: string): WorkflowState[];
  goalDecision(session: string): { action: "continue" | "stop"; object?: string; reason?: string; queue: Array<{ object: string; reason?: string }> };
  dispatch(session: string, object: string): SwarmTask[];
  decisionDigest(session: string, object: string): string;
  trustedCheckRoot?(): string;
  executionAuthorized(session: string, object: string): boolean;
  version(session: string, object: string): string;
  replace(state: WorkflowState, expectedGeneration: number): WorkflowState;
  bind(state: WorkflowState): unknown;
  decide(decision: Decision): WorkflowState;
}
