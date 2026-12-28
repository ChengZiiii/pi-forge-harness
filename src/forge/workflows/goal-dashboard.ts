import { isTerminal, parsePlanLoose } from "./plan-file.js";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { executionAuthorized, activeMinutes, goalBlockReason, type WorkflowState } from "./index.js";

// Adapted from pi-goal-x 0.36.4 extensions/widgets/dashboard-format.ts.
export function percentageOf(done: number, total: number): number {
  if (total <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round((done / total) * 100)));
}

// Adapted from pi-goal-x dashboard-box.ts: plain theme, header, line and footer.
export function fit(value: string, width: number): string {
  return visibleWidth(value) > width ? truncateToWidth(value, width, "…") : value;
}
export class Box {
  readonly width: number;
  constructor(width: number) { this.width = Math.max(10, width); }
  header(left: string): string {
    const inner = this.width - 2;
    const title = `─ ${fit(left, Math.max(4, inner - 4))}`;
    return `╭${title}${"─".repeat(Math.max(1, inner - visibleWidth(title)))}╮`;
  }
  line(content: string): string {
    const inner = this.width - 2;
    const value = fit(content, inner - 1);
    return `│ ${value}${" ".repeat(Math.max(0, inner - 1 - visibleWidth(value)))}│`;
  }
  footer(): string { return `╰${"─".repeat(this.width - 2)}╯`; }
}

export type GoalViewState = WorkflowState & { sessionMode?: "normal" | "plan" | "corrupt"; queueReason?: string };

export function goalPresentation(state: GoalViewState, now = Date.now()): { status: string; elapsed: number } {
  const goal = state.goal!;
  const reason = goal.completed ? "completed" : state.plan && !parsePlanLoose(state.plan) ? "supervision-unverified" : goalBlockReason(state, () => now, () => state.sessionMode !== undefined && state.sessionMode !== "normal");
  let status: string;
  switch (reason) {
    case "supervision-unverified": status = "blocked: supervision unverified"; break;
    case "completed": status = "complete"; break;
    case "unauthorized": status = "unapproved"; break;
    case "stopped": status = "stopped"; break;
    case "paused": status = state.paused ? "paused" : "supervision paused"; break;
    case "completion-pending": status = "pending checks"; break;
    case "planning": status = state.sessionMode === "corrupt" ? "blocked: session mode" : "planning"; break;
    case "plan-not-approved": status = "blocked: plan not approved"; break;
    case "budget-time": status = "blocked: time budget"; break;
    case "budget-turns": status = "blocked: turn budget"; break;
    case "no-progress": status = "blocked: no progress"; break;
    case undefined:
      status = goal.activeSince !== undefined ? "active"
        : state.queueReason === "delivery-pending" || state.queueReason === "supervision-in-flight" ? `blocked: ${state.queueReason}` : "queued";
      break;
    default: status = "blocked: invalid budget";
  }
  // A stale timestamp on a blocked snapshot is not a billable interval.
  const elapsed = goal.elapsedMinutes + (status === "active" ? activeMinutes(goal, () => now) : 0);
  return { status, elapsed };
}

/** Read-only projection of Forge's authoritative workflow state; never schedules work. */
export function goalViewStates(states: readonly WorkflowState[], mode: GoalViewState["sessionMode"],
  queue: readonly { object: string; reason?: string }[] | (() => readonly { object: string; reason?: string }[]) = []): GoalViewState[] {
  // A damaged Plan in the queue must not erase other ledger rows.
  let rows: readonly { object: string; reason?: string }[];
  try { rows = typeof queue === "function" ? queue() : queue; }
  catch { rows = []; }
  const reasons = new Map(rows.map(item => [item.object, item.reason]));
  return states.map(state => ({ ...state, sessionMode: mode, queueReason: reasons.get(state.object) }));
}

export function executionPhase(state: WorkflowState): string {
  if (state.stopped || state.swarm?.state === "stopped") return "stopped";
  if (state.swarm?.state === "closed") return "closed";
  if (state.plan) {
    const plan = parsePlanLoose(state.plan);
    if (!plan) return "unknown";
    if (isTerminal(plan.status)) return "closed";
    if (plan.status === "draft") return "pending approval";
    if (!executionAuthorized(state)) return "awaiting run authorization";
    if (!state.paused && plan.tasks.length && plan.tasks.every(task => task.done)) return "pending checks";
  }
  if (state.paused) return "paused";
  return state.swarm?.state ?? (state.plan ? "executing" : "—");
}

export function renderGoalDashboard(states: readonly GoalViewState[], now = Date.now(), width = 80): string {
  const goals = states.filter(state => state.goal);
  if (!goals.length) return "Goals\nNo goals in this session.";
  return goals.flatMap(state => {
    const goal = state.goal!, view = goalPresentation(state, now), box = new Box(width);
    return [box.header(`Goal ─ ${state.object}`), box.line(`Status: ${view.status}`),
      ...(state.swarm || state.plan ? [box.line(`Execution: ${executionPhase(state)} · ${state.mode}`)] : []),
      ...(!goal.completed && state.paused && goal.supervisionPaused ? [box.line("Supervision paused")] : []),
      ...(goal.description ? [box.line(goal.description.replace(/\s+/g, " "))] : []),
      box.line(`Turns: ${goal.turnsUsed} / ${goal.maxTurns} · ${percentageOf(goal.turnsUsed, goal.maxTurns)}%`),
      box.line(`Minutes: ${Number.isFinite(view.elapsed) ? Number(view.elapsed.toFixed(2)) : "?"} / ${goal.maxMinutes} · ${percentageOf(view.elapsed, goal.maxMinutes)}%`),
      box.line(`No progress: ${goal.noProgress}`),
      ...((!goal.completed && (state.paused || goal.supervisionPaused) ? goal.completionFailures : undefined)?.map(failure => box.line(`Check failed: ${failure.replace(/\s+/g, " ")}`)) ?? []), box.footer()];
  }).join("\n");
}
