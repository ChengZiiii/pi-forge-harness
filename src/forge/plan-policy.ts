import { createHash } from "node:crypto";
import { parsePlan } from "./workflows/plan-file.js";

/** Semantic approval content: excludes timestamps, status, ticks and audit logs. */
export function canonicalPlanContent(plan: string): unknown {
  try {
    const doc = parsePlan(plan);
    return {
      goal: doc.goal.trim(),
      nonGoals: (doc.sections.get("Non-Goals") ?? "").trim(),
      context: (doc.sections.get("Context Findings") ?? "").trim(),
      approach: (doc.sections.get("Approach and Alternatives") ?? "").trim(),
      requirements: doc.sections.get("Requirements"),
      checkPurposes: doc.sections.get("Check Purposes"),
      tasks: doc.tasks.map(task => ({ n: task.n, text: task.text.trim() })),
      risks: (doc.sections.get("Risks") ?? "").trim(),
      acceptance: doc.acceptance.map(item => item.trim()),
      checks: doc.checks.map(check => check.kind === "shell"
        ? { kind: check.kind, cmd: check.cmd.trim(), timeoutSec: check.timeoutSec ?? 120 }
        : { kind: check.kind, file: check.file.trim(), text: check.text }),
    };
  } catch {
    return { raw: plan };
  }
}

/** Substantive execution scope (division of labor, claims, roles, wave and checks). */
export function canonicalExecutionScope(state: {
  mode: string;
  swarm?: { objective: string; seats: number; tasks: Array<{ id: string; description: string; dependencies: string[]; claims: Array<{ path: string; mode: string }>; acceptance: string[]; checks?: unknown; agent?: string; isolation?: string }> } | undefined;
  wave?: Record<string, number> | undefined;
}): unknown {
  const swarm = state.swarm ? {
    objective: state.swarm.objective.trim(),
    seats: state.swarm.seats,
    tasks: state.swarm.tasks.map(task => ({
      id: task.id,
      description: task.description.trim(),
      dependencies: [...task.dependencies].sort(),
      claims: task.claims.map(claim => ({ path: claim.path, mode: claim.mode })).sort((a, b) => a.path.localeCompare(b.path) || a.mode.localeCompare(b.mode)),
      acceptance: task.acceptance.map(item => item.trim()),
      ...(task.checks ? { checks: structuredClone(task.checks) } : {}),
      ...(task.agent ? { agent: task.agent } : {}),
      ...(task.isolation ? { isolation: task.isolation } : {}),
    })),
  } : undefined;
  return {
    mode: state.mode,
    ...(swarm ? { swarm } : {}),
    ...(state.wave ? { wave: Object.fromEntries(Object.entries(state.wave).sort(([a], [b]) => a.localeCompare(b))) } : {}),
  };
}

export function arrangementDigest(state: Parameters<typeof canonicalExecutionScope>[0] & { roleDigests?: Record<string, string> }) {
  return createHash("sha256").update(JSON.stringify([canonicalExecutionScope(state), state.roleDigests])).digest("hex");
}

export function approvalDigest(state: {
  arrangement?: import("./workflows/workflow-types.js").WorkflowState["arrangement"];
  mappedPlans?: import("./workflows/launch-control.js").PlanMapping[];
  plan?: string;
  mode: string;
  swarm?: Parameters<typeof canonicalExecutionScope>[0]["swarm"];
  wave?: Record<string, number>;
}): string {
  return createHash("sha256").update(JSON.stringify({
    version: 1,
    plan: state.plan ? canonicalPlanContent(state.plan) : null,
    execution: state.arrangement && state.arrangement.original.mode === state.mode && state.arrangement.graphDigest === arrangementDigest(state)
      ? { original: state.arrangement.original, roles: state.arrangement.roles } : canonicalExecutionScope(state),
    ...(state.mappedPlans && { mappedPlans: state.mappedPlans }),
  })).digest("hex");
}

export function planVersion(digest: string): string { return `sha256:${digest}`; }

export type PlanModeState = { mode: "normal" | "plan" | "corrupt"; epoch: number; selectedObject?: string };

const SAFE_READ_TOOLS = new Set(["read", "grep", "find", "ls", "get_subagent_result"]);
const READONLY_STATUS_TOOLS = new Set(["workflow_list", "workflow_show", "workflow_validate", "goal_status", "goal_check", "swarm_status", "swarm_update"]);
const PLAN_CONTROL_TOOLS = new Set([
  "plan_mode", "plan_decide", "run_control",
  "plan_write", "plan_help", "plan_enter", "plan_edit", "plan_exit", "plan_new",
  "plan_approve", "plan_approve_run", "plan_run", "plan_pause", "plan_resume", "plan_stop",
  "plan_reopen", "plan_discard", "plan_handoff", "plan_list", "plan_show",
]);

/** Final tool-call policy. Visibility is UX only; this is rechecked before execution. */
export function evaluatePlanTool(mode: PlanModeState, event: { toolName: string; input?: any }): string | undefined {
  if (mode.mode === "normal") return undefined;
  const name = event.toolName;
  if (SAFE_READ_TOOLS.has(name)) return undefined;
  if (mode.mode === "corrupt") {
    if (name === "plan_help" || (name === "plan_mode" && event.input?.action === "help")) return undefined;
    return "Explicit session mode record is corrupt or unreadable; only proven read-only operations are allowed until the trusted user explicitly chooses a mode.";
  }
  if (READONLY_STATUS_TOOLS.has(name)) return undefined;
  if (name === "plan_write") {
    if (mode.selectedObject && event.input?.object !== mode.selectedObject) return `Plan Mode is bound to ${mode.selectedObject}; plan_write may only edit the selected object.`;
    return undefined;
  }
  if (name === "Agent") {
    const input = event.input ?? {};
    if (input.schedule !== undefined) return "Plan Mode forbids creating scheduled jobs.";
    if (input.isolation === "worktree") return "Plan Mode forbids worktree/mutating isolation.";
    if (input.resume !== undefined || input.resume_from !== undefined) return "Plan Mode forbids resuming a writer.";
    return undefined; // spawn policy verifies effective read-only capability
  }
  if (PLAN_CONTROL_TOOLS.has(name)) return undefined;
  return `Plan Mode is read-only: tool ${name} is blocked until the trusted user exits Plan Mode.`;
}
