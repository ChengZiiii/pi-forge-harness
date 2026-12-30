import type { WorkflowState } from "./workflows/workflow-types.js";

import type { ConcurrencyKind, ConcurrencyLimit, PreferenceSource } from "../execution-preferences.js";
export type { ConcurrencyKind, ConcurrencyLimit } from "../execution-preferences.js";
export { isConcurrencyLimit as validLimit } from "../execution-preferences.ts";
export type ConcurrencyResolution = { value: ConcurrencyLimit; source: PreferenceSource | "builtin" };
export type ConcurrencyResolver = (kind: ConcurrencyKind, override?: ConcurrencyLimit) => ConcurrencyResolution;

export function workflowKind(state: WorkflowState): ConcurrencyKind {
  if (state.composite?.record?.proposal.adapterId?.startsWith("dynamic.")) return "dynamic";
  return state.mode === "crew" || state.mode === "swarm" ? state.mode : "agent";
}
