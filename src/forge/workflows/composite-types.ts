import type { WorkflowProposal } from "./launch-control.js";
import type { Stage, WorkflowState } from "./workflow-types.js";

export type StageAdmissionResult = { status: "admitted"; attemptId: string } | { status: "blocked"; reason: string };
export type StageAdmission = (rootId: string, objectId: string, taskId: string, attemptId: string, ownerEpoch: number) => StageAdmissionResult;
export type CompositeChild = Stage & {
  rootId: string; decisionId: string; ownerEpoch: number; attemptId: string;
  supervision: "none"; signal: AbortSignal; task: WorkflowProposal["tasks"][number];
  takeTurn(): boolean;
};
export type CompositeAdapter = {
  stages: readonly Stage[];
  /** Ready at commit. Remaining stages require explicit service admission. */
  initialTaskIds?: readonly string[];
  run(child: CompositeChild): Promise<void>;
  /** Trusted owner only. Checkpoint the interpreter in the launch transaction; publish after commit. */
  interpreter?: {
    initialize(state: WorkflowState): void;
    publish(state: WorkflowState, signal: AbortSignal): void;
    admit: StageAdmission;
    manifest: unknown;
  };
};
