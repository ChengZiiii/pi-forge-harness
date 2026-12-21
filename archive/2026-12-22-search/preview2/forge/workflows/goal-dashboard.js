import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { goalAuthorized, goalPlanReady } from "./index.js";
// Adapted from pi-goal-x 0.36.4 extensions/widgets/dashboard-format.ts.
export function percentageOf(done, total) {
    if (total <= 0)
        return 0;
    return Math.min(100, Math.max(0, Math.round((done / total) * 100)));
}
// Adapted from pi-goal-x dashboard-box.ts: plain theme, header, line and footer.
export function fit(value, width) {
    return visibleWidth(value) > width ? truncateToWidth(value, width, "…") : value;
}
export class Box {
    width;
    constructor(width) { this.width = Math.max(10, width); }
    header(left) {
        const inner = this.width - 2;
        const title = `─ ${fit(left, Math.max(4, inner - 4))}`;
        return `╭${title}${"─".repeat(Math.max(1, inner - visibleWidth(title)))}╮`;
    }
    line(content) {
        const inner = this.width - 2;
        const value = fit(content, inner - 1);
        return `│ ${value}${" ".repeat(Math.max(0, inner - 1 - visibleWidth(value)))}│`;
    }
    footer() { return `╰${"─".repeat(this.width - 2)}╯`; }
}
export function goalPresentation(state, now = Date.now()) {
    const goal = state.goal;
    const elapsed = goal.elapsedMinutes + (goal.activeSince === undefined ? 0 : Math.max(0, now - goal.activeSince) / 60000);
    let status;
    if (goal.completed)
        status = "complete";
    else if (!goalAuthorized(goal))
        status = "unapproved";
    else if (!Number.isFinite(goal.maxMinutes) || goal.maxMinutes <= 0 || !Number.isFinite(goal.elapsedMinutes) || goal.elapsedMinutes < 0 || !Number.isSafeInteger(goal.maxTurns) || goal.maxTurns <= 0 || !Number.isSafeInteger(goal.turnsUsed) || goal.turnsUsed < 0 || !Number.isSafeInteger(goal.noProgress) || goal.noProgress < 0)
        status = "blocked: invalid budget";
    else if (state.stopped)
        status = "stopped";
    else if (state.paused)
        status = "paused";
    else if (goal.completionRequested)
        status = "pending checks";
    else if (!goalPlanReady(state))
        status = "blocked: plan not approved";
    else if (elapsed >= goal.maxMinutes)
        status = "blocked: time budget";
    else if (goal.turnsUsed >= goal.maxTurns)
        status = "blocked: turn budget";
    else if (goal.noProgress >= 2)
        status = "blocked: no progress";
    else
        status = goal.activeSince === undefined ? "queued" : "active";
    return { status, elapsed };
}
/** Read-only projection of Forge's authoritative workflow state; never schedules work. */
export function renderGoalDashboard(states, now = Date.now(), width = 80) {
    const goals = states.filter(state => state.goal);
    if (!goals.length)
        return "Goals\nNo goals in this session.";
    return goals.flatMap(state => {
        const goal = state.goal, view = goalPresentation(state, now), box = new Box(width);
        return [box.header(`Goal ─ ${state.object}`), box.line(`Status: ${view.status}`),
            ...(goal.description ? [box.line(goal.description.replace(/\s+/g, " "))] : []),
            box.line(`Turns: ${goal.turnsUsed} / ${goal.maxTurns} · ${percentageOf(goal.turnsUsed, goal.maxTurns)}%`),
            box.line(`Minutes: ${Number(view.elapsed.toFixed(2))} / ${goal.maxMinutes} · ${percentageOf(view.elapsed, goal.maxMinutes)}%`),
            box.line(`No progress: ${goal.noProgress}`),
            ...(goal.completionFailures?.map(failure => box.line(`Check failed: ${failure.replace(/\s+/g, " ")}`)) ?? []), box.footer()];
    }).join("\n");
}
