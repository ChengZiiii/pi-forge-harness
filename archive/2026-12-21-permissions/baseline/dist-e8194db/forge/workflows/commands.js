import { randomUUID } from "node:crypto";
import { Type } from "@sinclair/typebox";
import { approvalDigest, digestPlan, executionAuthorized, goalDigest, noteGoalContinuation, noteGoalProgress, planVersion } from "./index.js";
import { parsePlan, renderPlan } from "./plan-file.js";
import { normalizeSwarmPath } from "./swarm-scheduler.js";
import { renderGoalDashboard } from "./goal-dashboard.js";
import { isValidType } from "../../agent-types.js";
const DECISION_TTL_MS = 5 * 60_000;
const PLAN_HELP = [
    "Plan control:",
    "  /plan                      show entry and current mode",
    "  /plan list | show [object] inspect without switching mode",
    "  /plan new [object]         explicitly enter Plan Mode for a new object",
    "  /plan edit [object]        explicitly enter Plan Mode bound to one draft",
    "  /plan exit [object]        return to normal mode; drafts and authorization stay",
    "  /plan approve <object>     approve displayed version only (no execution, keeps mode)",
    "  /plan approve <object> run approve and authorize execution in one explicit decision, exits planning",
    "  /plan approve-run <object> same combined decision",
    "  /plan run <object>         authorize already-approved matching version after leaving planning",
    "  /plan pause|resume|stop <object> operate only the specified execution",
    "  /plan discard|reopen|handoff <object> ...",
    "Plan Mode allows read/grep/find/ls, proven read-only investigation, result receipts, status and bounded draft edits; Shell, writes, Desktop, recursive/writable agents, RPC and new scheduled writes are blocked.",
].join("\n");
/**
 * Human-readable workflow panel for /plan|crew|swarm show (stage 7.4, U03).
 * Every line is derived from the persisted WorkflowState so the panel and the
 * database cannot disagree; it is a projection, never a second state store.
 * Distinct labels for reported vs stopped vs accepted — no shared green check.
 */
export function renderWorkflowPanel(state, now = Date.now()) {
    const lines = [];
    const status = state.stopped ? "stopped" : state.paused ? "paused" : executionAuthorized(state) ? "authorized" : state.plan ? parsePlan(state.plan).status : "no plan";
    lines.push(`Workflow ${state.object} — mode ${state.mode}, generation ${state.generation}, ${status}`);
    if (state.plan) {
        const plan = parsePlan(state.plan);
        lines.push(`Plan: ${plan.status}, approval digest ${approvalDigest(state).slice(0, 12)}…`);
    }
    if (state.swarm) {
        const seats = state.swarm.seats ?? "(default)";
        lines.push(`Execution: ${state.mode}, seats ${seats}, ${state.swarm.tasks.length} tasks`);
        for (const task of state.swarm.tasks) {
            const attempt = task.attempts.at(-1);
            const dep = task.dependencies.length ? `, deps ${task.dependencies.join("+")}` : "";
            const wave = state.wave?.[task.id] !== undefined ? `, wave ${state.wave[task.id]}` : "";
            // State, stop and acceptance are three different facts; show all three.
            const flags = [
                attempt ? attempt.status : "no attempt",
                attempt?.status === "reported" || attempt?.status === "unknown" ? "stop unknown" : "not stopped",
                task.state === "accepted" ? "accepted" : "not accepted",
            ];
            const rework = task.rework ? `, rework used ${task.rework.used}/${task.rework.budget}` : "";
            lines.push(`  ${task.id}: ${task.state}${wave}${dep} [${flags.join(", ")}]${rework}`);
            if (task.agent)
                lines.push(`    role: ${task.agent}`);
            if (attempt?.evidence?.length)
                lines.push(`    evidence: ${attempt.evidence.join("; ").slice(0, 160)}`);
        }
    }
    else {
        lines.push("Execution: solo (no task graph)");
    }
    if (state.goal) {
        const goal = state.goal;
        const elapsed = goal.elapsedMinutes + (goal.activeSince === undefined ? 0 : Math.max(0, now - goal.activeSince) / 60000);
        lines.push(`Goal: turns ${goal.turnsUsed}/${goal.maxTurns}, minutes ${elapsed.toFixed(1)}/${goal.maxMinutes}, no-progress ${goal.noProgress}${goal.completionRequested ? ", completion pending checks" : ""}`);
    }
    if (state.paused)
        lines.push("Paused: dispatch is held; in-flight work still accounts.");
    if (state.stopped)
        lines.push("Stopped: late approvals, receipts or goals cannot revive it.");
    return lines.join("\n");
}
/** Command wiring requires a transactional replace implementation from the host. */
export function registerWorkflowCommands(pi, workflows, goalChanged, executionChanged, backgroundTaskIds, manualAccept) {
    const session = (ctx) => ctx.sessionManager.getSessionId();
    const find = (sid, object) => workflows.getState(sid, object);
    const save = (state, generation) => workflows.replace(state, generation);
    const output = (value) => ({ content: [{ type: "text", text: JSON.stringify(value, null, 2) }], details: {} });
    // Referenced object/task ids must survive slash-command tokenization.
    const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
    const validateId = (value, label) => {
        if (typeof value !== "string" || !ID_RE.test(value))
            throw new Error(`Invalid ${label}: use 1-128 characters [A-Za-z0-9_.:-], starting alphanumeric`);
        return value;
    };
    const requireTrusted = (ctx) => {
        if (!ctx?.hasUI)
            throw new Error("Trusted user interaction unavailable");
        if (typeof ctx.isProjectTrusted !== "function" || ctx.isProjectTrusted() !== true)
            throw new Error("Trusted project required for workflow authorization");
    };
    const getMode = (sid) => typeof workflows.getMode === "function"
        ? workflows.getMode(sid)
        : { mode: "normal", epoch: 0 };
    const setMode = (sid, mode, selectedObject, expectedEpoch) => {
        if (typeof workflows.setMode !== "function")
            throw new Error("Explicit session mode storage unavailable");
        return workflows.setMode(sid, mode, selectedObject, expectedEpoch);
    };
    const versionOf = (sid, object) => typeof workflows.version === "function"
        ? workflows.version(sid, object)
        : planVersion(workflows.decisionDigest(sid, object));
    const selectObject = async (sid, ctx, purpose) => {
        const states = workflows.snapshot(sid);
        if (!states.length)
            throw new Error(`No workflow object is bound to this session for ${purpose}`);
        if (typeof ctx?.ui?.select !== "function")
            throw new Error(`Object id required for ${purpose}; interactive selection is unavailable`);
        const answer = await ctx.ui.select(`Select object for ${purpose}`, states.map(s => s.object));
        if (!answer)
            throw new Error(`${purpose} cancelled: no object selected`);
        return validateId(answer, "object id");
    };
    const resolveObject = async (sid, object, ctx, purpose) => {
        if (object)
            return validateId(object, "object id");
        return selectObject(sid, ctx, purpose);
    };
    const boundary = (sid, object) => {
        const state = find(sid, object);
        return {
            state,
            generation: state.generation,
            digest: workflows.decisionDigest(sid, object),
            version: versionOf(sid, object),
            epoch: getMode(sid).epoch,
        };
    };
    const checkBoundary = (sid, object, ctx, snap, started, expiresAt) => {
        if (session(ctx) !== sid)
            throw new Error("Session changed during confirmation");
        if (getMode(sid).epoch !== snap.epoch)
            throw new Error("Session mode changed during confirmation");
        const current = find(sid, object);
        if (current.generation !== snap.generation || workflows.decisionDigest(sid, object) !== snap.digest || versionOf(sid, object) !== snap.version)
            throw new Error("Workflow changed during confirmation");
        if (Date.now() > expiresAt)
            throw new Error("Trusted confirmation expired; no decision was applied");
    };
    const makeDecision = (sid, object, action, snap, expiresAt, extra = {}) => ({
        id: randomUUID(), session: sid, object, generation: snap.generation, digest: snap.digest,
        action, shownVersion: snap.version, expiresAt, source: "trusted-ui", ...extra,
    });
    const applyDecision = (decision) => {
        if (typeof workflows.decide === "function")
            return workflows.decide(decision);
        throw new Error("Transactional decision application unavailable");
    };
    const showDiff = (sid, object, state, snap) => {
        if (!state.plan)
            return "Plan: none";
        const prior = state.approvedDigest;
        const current = approvalDigest(state);
        const status = parsePlan(state.plan).status;
        return [
            `Displayed version: ${snap.version}`,
            `Approval digest: ${current}`,
            `Plan status: ${status}`,
            prior && prior !== current ? `Scope changed from previously approved digest ${prior}; this decision covers the displayed version only.` : "Scope matches the displayed plan and execution proposal.",
            "", state.plan,
            "", `Execution scope: ${JSON.stringify({ mode: state.mode, swarm: state.swarm ? { objective: state.swarm.objective, seats: state.swarm.seats, tasks: state.swarm.tasks.map(t => ({ id: t.id, description: t.description, dependencies: t.dependencies, claims: t.claims, acceptance: t.acceptance, agent: t.agent, isolation: t.isolation })) } : undefined, wave: state.wave }, null, 2)}`,
        ].join("\n");
    };
    const create = (sid, object, plan) => {
        validateId(object, "object id");
        const mode = getMode(sid);
        if (mode.mode === "plan" && mode.selectedObject && mode.selectedObject !== object)
            throw new Error(`Plan Mode is bound to ${mode.selectedObject}; draft editing is limited to the selected object.`);
        if (mode.mode === "corrupt")
            throw new Error("Explicit session mode record is corrupt; only read-only operations are allowed until the trusted user explicitly chooses a mode.");
        const existing = workflows.snapshot(sid).find(s => s.object === object);
        if (existing) {
            if (existing.plan) {
                const status = parsePlan(existing.plan).status;
                if (status !== "draft")
                    throw new Error(`Plan is ${status}; only draft plans may be edited (reopen or create a new revision explicitly).`);
            }
            if (existing.stopped && existing.plan)
                throw new Error("Execution is stopped; reopen or create a new object before editing.");
            const next = structuredClone(existing);
            next.plan = plan;
            next.revision = (next.revision ?? 0) + 1;
            return save(next, existing.generation);
        }
        const state = { session: sid, object, generation: 0, revision: 0, plan, mode: "solo", paused: false, stopped: false, consumed: [] };
        workflows.bind(state);
        return { ...state, notice: "Draft saved only. No session mode, approval or execution authorization changed." };
    };
    const controlDecision = async (action, object, ctx, extra = {}, detail = "") => {
        validateId(object, "object id");
        const sid = session(ctx), state = find(sid, object), snap = boundary(sid, object);
        requireTrusted(ctx);
        const started = Date.now(), expiresAt = started + DECISION_TTL_MS;
        const title = `Workflow ${action}: ${object}`;
        const body = `Session: ${sid}\nMode: ${getMode(sid).mode}${getMode(sid).selectedObject ? ` (${getMode(sid).selectedObject})` : ""}\nGeneration: ${snap.generation}\nVersion: ${snap.version}\nDigest: ${snap.digest}\n${detail}\n${state.plan ?? JSON.stringify(state, null, 2)}`;
        if (!await ctx.ui.confirm(title, body))
            return { cancelled: true };
        checkBoundary(sid, object, ctx, snap, started, expiresAt);
        const saved = applyDecision(makeDecision(sid, object, action, snap, expiresAt, extra));
        if (action === "pause" || action === "resume" || action === "stop")
            executionChanged?.(sid);
        return saved;
    };
    const authorizeRework = async (name, object, taskId, budgetArg, ctx) => {
        validateId(object, "object id");
        validateId(taskId, "task id");
        const sid = session(ctx), state = find(sid, object), snap = boundary(sid, object);
        requireTrusted(ctx);
        if (!state.swarm)
            throw new Error(`No ${name} execution bound to ${object}`);
        if (state.mode !== name)
            throw new Error(`/${name} rework only operates on ${name} executions; ${object} is ${state.mode}`);
        if (state.stopped || state.swarm.state === "stopped")
            throw new Error("Stopped execution cannot authorize rework; resume with a new trusted execution decision first");
        const task = state.swarm.tasks.find(t => t.id === taskId);
        if (!task)
            throw new Error(`Unknown task: ${taskId}`);
        if (task.state === "accepted")
            throw new Error("Accepted tasks cannot be reworked");
        if (!task.attempts.length)
            throw new Error("Task has no failed attempt to rework");
        if (task.state !== "failed" && task.state !== "reported")
            throw new Error(`Task is not awaiting a rework decision (state: ${task.state})`);
        const prior = task.attempts.at(-1);
        if (task.state === "reported" && !prior.checkFailure)
            throw new Error("Task has no failed acceptance evidence to rework");
        if (prior.checkFailure?.startsWith("Pre-existing content already satisfied check: "))
            throw new Error("Task requires a trusted no-modification decision, not rework");
        const budget = budgetArg === undefined ? 1 : Number(budgetArg);
        if (!Number.isSafeInteger(budget) || budget < 1 || budget > 8)
            throw new Error("Rework budget must be an integer between 1 and 8");
        const started = Date.now(), expiresAt = started + DECISION_TTL_MS;
        const body = [
            `Session: ${sid}`, `Mode: ${getMode(sid).mode}${getMode(sid).selectedObject ? ` (${getMode(sid).selectedObject})` : ""}`,
            `Generation: ${snap.generation}`, `Version: ${snap.version}`, `Digest: ${snap.digest}`,
            `Task: ${taskId} (state ${task.state}, attempts ${task.attempts.length})`,
            `Rework budget: ${budget} new attempt(s). Old attempts and failure evidence are preserved and never replayed as acceptance.`,
            `Latest failure: ${prior.checkFailure ?? prior.report ?? "(none)"}`,
            "This explicit trusted decision authorizes bounded rework only for this task and this version. No new attempt is created while the previous writer stop is unconfirmed; accepted tasks and dependencies are not rerun.",
        ].join("\n");
        if (!await ctx.ui.confirm(`Workflow rework: ${object}/${taskId}`, body))
            return { cancelled: true };
        checkBoundary(sid, object, ctx, snap, started, expiresAt);
        const current = find(sid, object);
        if (current.stopped || current.mode !== name)
            throw new Error("Execution changed during confirmation");
        const currentTask = current.swarm?.tasks.find(t => t.id === taskId);
        if (!currentTask || currentTask.state === "accepted" || (currentTask.state !== "failed" && currentTask.state !== "reported"))
            throw new Error("Task changed during confirmation");
        currentTask.rework = { budget, used: 0, decisionId: randomUUID(), authorizedAt: started };
        currentTask.state = "ready";
        delete currentTask.decision;
        delete currentTask.waitReason;
        if (current.goal)
            noteGoalProgress(current, `blocker:${object}:${taskId}:${currentTask.rework.decisionId}`, false);
        const saved = save(current, snap.generation);
        executionChanged?.(sid);
        return saved;
    };
    const approve = async (object, ctx, combined) => {
        validateId(object, "object id");
        const sid = session(ctx), state = find(sid, object), snap = boundary(sid, object);
        requireTrusted(ctx);
        if (!state.plan)
            throw new Error("No plan");
        const mode = getMode(sid);
        if (mixedCorrupt(mode))
            throw new Error("Explicit session mode record is corrupt; trusted user must explicitly choose a mode first.");
        if (snap.state.stopped && combined)
            throw new Error("Execution is stopped; reopen or discard before approving");
        if (combined && parsePlan(state.plan).status === "approved" && state.approvedDigest === snap.digest && executionAuthorized(state)) {
            return { ...state, notice: "Already approved and execution-authorized for the displayed version; no new decision consumed." };
        }
        const started = Date.now(), expiresAt = started + DECISION_TTL_MS;
        const title = combined ? `Approve and run: ${object}` : `Approve displayed version only: ${object}`;
        const body = [
            `Session: ${sid}`, `Mode: ${mode.mode}${mode.selectedObject ? ` (${mode.selectedObject})` : ""}`,
            combined ? "This single explicit decision records BOTH plan approval AND execution authorization, and exits Plan Mode." : "This approves the displayed version only; it starts nothing and keeps the current session mode.",
            showDiff(sid, object, state, snap), detailAction("approve", object, combined),
        ].join("\n\n");
        if (!await ctx.ui.confirm(title, body))
            return { cancelled: true };
        checkBoundary(sid, object, ctx, snap, started, expiresAt);
        const action = combined ? "approve_run" : "approve";
        const saved = applyDecision(makeDecision(sid, object, action, snap, expiresAt, { scope: "plan:" + snap.version }));
        if (combined) {
            if (getMode(sid).mode === "plan")
                setMode(sid, "normal", undefined, snap.epoch);
            executionChanged?.(sid);
        }
        return saved;
    };
    const detailAction = (action, object, combined = false) => `Requested action: ${action} ${object}${combined ? " (combined approve-and-run; one durable decision)" : ""}`;
    const mixedCorrupt = (mode) => mode.mode === "corrupt";
    const explicitRun = async (object, ctx, requestedMode) => {
        validateId(object, "object id");
        const sid = session(ctx), state = find(sid, object), snap = boundary(sid, object);
        requireTrusted(ctx);
        const mode = getMode(sid);
        if (mixedCorrupt(mode))
            throw new Error("Explicit session mode record is corrupt; trusted user must explicitly choose a mode first.");
        if (mode.mode === "plan")
            throw new Error("Exit Plan Mode first (/plan exit) before explicit run; mode was not changed.");
        if (!state.plan)
            throw new Error("No plan");
        if (parsePlan(state.plan).status !== "approved" || state.approvedDigest !== snap.digest)
            throw new Error("Approved matching plan version required");
        if (executionAuthorized(state))
            return { ...state, notice: "Already execution-authorized for the displayed version; no new decision consumed." };
        if (requestedMode && requestedMode !== state.mode) {
            if (requestedMode === "solo" && !state.swarm) { /* already solo */ }
            else
                throw new Error(`Execution mode change to ${requestedMode} changes the approved scope; build the concrete proposal and obtain a separate approval decision.`);
        }
        // Interactive direct selection of the execution proposal (stage 7.4):
        // mode and Goal mount are picked explicitly instead of typed as JSON.
        // Selections outside the approved scope are refused by the same scope
        // checks — the menu proposes; only the displayed proposal is consumed.
        if (!requestedMode && typeof ctx?.ui?.select === "function") {
            const modeChoice = await ctx.ui.select(`Execution mode for ${object}`, ["solo", "crew", "swarm"]);
            if (!modeChoice)
                return { cancelled: true };
            if (modeChoice !== state.mode) {
                throw new Error(`Execution mode ${modeChoice} differs from approved scope (${state.mode}); build the concrete proposal (e.g. /${modeChoice} begin ${object} {json-proposal}) and obtain a matching approval decision first.`);
            }
            if (!state.goal) {
                const goalChoice = await ctx.ui.select(`Attach Goal supervision to ${object}?`, ["no goal", "attach goal"]);
                if (!goalChoice)
                    return { cancelled: true };
                if (goalChoice === "attach goal") {
                    throw new Error(`Attaching a Goal is a scope change to the approved proposal; use /goal attach ${object} <turns> [minutes] so the change is displayed and confirmed on its own decision.`);
                }
            }
        }
        const started = Date.now(), expiresAt = started + DECISION_TTL_MS;
        const body = [
            `Session: ${sid}`, `Mode: ${mode.mode}`,
            "This explicit run authorizes only the displayed approved version and concrete execution proposal; it does not approve a different version.",
            showDiff(sid, object, state, snap),
            `Execution proposal: mode=${state.mode}, goal=${state.goal ? state.goal.description ?? "(attached)" : "(none)"}`,
        ].join("\n\n");
        if (!await ctx.ui.confirm(`Run approved workflow: ${object}`, body))
            return { cancelled: true };
        checkBoundary(sid, object, ctx, snap, started, expiresAt);
        const saved = applyDecision(makeDecision(sid, object, "run", snap, expiresAt, { scope: "run:" + snap.version }));
        executionChanged?.(sid);
        return saved;
    };
    const enterPlan = async (action, objectArg, ctx) => {
        const sid = session(ctx);
        requireTrusted(ctx);
        let object = objectArg ? validateId(objectArg, "object id") : undefined;
        if (!object) {
            if (action === "new") {
                if (typeof ctx?.ui?.input !== "function")
                    throw new Error("Object id required for new plan mode binding");
                const answer = await ctx.ui.input("New Plan Mode object id");
                object = validateId(answer, "object id");
            }
            else
                object = await selectObject(sid, ctx, `plan ${action}`);
        }
        const states = workflows.snapshot(sid);
        const existing = states.find(s => s.object === object);
        if (action === "new" && existing)
            throw new Error(`Object ${object} already exists; use edit or enter`);
        if (action === "edit") {
            if (!existing?.plan)
                throw new Error("No draft plan exists for edit");
            const status = parsePlan(existing.plan).status;
            if (status !== "draft")
                throw new Error(`Only draft plans may be edited; current status is ${status}`);
        }
        if (action === "enter" && !existing)
            throw new Error("Object is not bound to this session");
        const mode = getMode(sid), started = Date.now();
        const independent = countInFlight(states, object);
        const body = `Session: ${sid}\nBinding: object ${object}\nMode: plan (read-only planning)\nIndependent in-flight tasks: ${independent} (they are NOT cancelled; they keep running under their existing authorization and will not wake the main model automatically; use /plan pause <object> to pause a specific execution if desired).\nExit method: /plan exit (drafts, other workflows and existing authorization boundaries are retained; nothing is auto-dispatched and revoked tools are not restored).`;
        if (!await ctx.ui.confirm(`Enter Plan Mode (${action}): ${object}`, body))
            return { cancelled: true };
        if (session(ctx) !== sid || getMode(sid).epoch !== mode.epoch)
            throw new Error("Session or mode changed during confirmation");
        return setMode(sid, "plan", object, mode.epoch);
    };
    const countInFlight = (states, except) => {
        const trackedIds = new Set();
        let total = 0;
        for (const state of states) {
            if (state.object === except)
                continue;
            for (const task of state.swarm?.tasks ?? []) {
                if (!["reserved", "running", "unknown", "reported"].includes(task.state))
                    continue;
                total++;
                const callId = task.attempts.at(-1)?.callId;
                if (callId)
                    trackedIds.add(callId);
            }
        }
        try {
            for (const id of backgroundTaskIds?.() ?? [])
                if (!trackedIds.has(id))
                    total++;
        }
        catch { /* background count is informational; never block mode entry */ }
        return total;
    };
    const exitPlan = async (ctx) => {
        const sid = session(ctx);
        requireTrusted(ctx);
        const mode = getMode(sid);
        if (mode.mode === "normal")
            return { mode: "normal", epoch: mode.epoch, note: "Already normal; drafts and authorization boundaries retained." };
        if (mode.mode === "corrupt") {
            if (!await ctx.ui.confirm("Repair explicit session mode", "Stored explicit mode is corrupt. Choose normal mode explicitly? Only this choice is recorded; drafts are not inferred or changed."))
                return { cancelled: true };
            const repaired = setMode(sid, "normal", undefined, mode.epoch);
            return repaired;
        }
        if (!await ctx.ui.confirm("Exit Plan Mode", `Session: ${sid}\nBound object: ${mode.selectedObject ?? "(none)"}\nReturning to normal mode keeps drafts, other workflows and existing authorization boundaries. Nothing is auto-dispatched and revoked tools are not restored.`))
            return { cancelled: true };
        if (session(ctx) !== sid || getMode(sid).epoch !== mode.epoch)
            throw new Error("Session or mode changed during confirmation");
        return setMode(sid, "normal", undefined, mode.epoch);
    };
    const commandTools = new Map();
    for (const name of ["plan", "goal", "crew", "swarm"]) {
        pi.registerCommand(name, { description: `Inspect and control ${name} workflows`, handler: async (args, ctx) => {
                try {
                    const tokens = args.trim() ? args.trim().split(/\s+/) : [];
                    let [action = name === "plan" ? "entry" : "list", object, ...rest] = tokens;
                    if (name === "plan" && action === "help") {
                        ctx.ui.notify(PLAN_HELP, "info");
                        return;
                    }
                    if ((name === "crew" || name === "swarm") && action === "help") {
                        ctx.ui.notify([
                            `${name} control:`,
                            `  /${name} list | show <object> inspect without switching or dispatching`,
                            `  /${name} begin <object> {json-proposal} create the execution plan with trusted confirmation`,
                            `  /${name} pause|resume|stop <object> operate only the specified ${name} execution`,
                            `  /${name} accept <object> <task> independently review and accept a reported task`,
                            `  /${name} rework <object> <task> [budget] authorize bounded rework of a failed task`,
                            `  /${name} close <object> close the execution after every task is accepted and stopped`,
                        ].join("\n"), "info");
                        return;
                    }
                    if (name === "plan" && action === "entry") {
                        const sid = session(ctx);
                        ctx.ui.notify(JSON.stringify({ mode: getMode(sid), objects: workflows.snapshot(sid).map(s => s.object), help: PLAN_HELP }, null, 2), "info");
                        return;
                    }
                    if (action === "list" || (name === "goal" && action === "dashboard")) {
                        const states = workflows.snapshot(session(ctx));
                        ctx.ui.notify(name === "goal" ? renderGoalDashboard(states) : JSON.stringify(states, null, 2), "info");
                        return;
                    }
                    if (name === "plan" && action === "new") {
                        ctx.ui.notify(JSON.stringify(await enterPlan("new", object, ctx), null, 2), "info");
                        return;
                    }
                    if (name === "plan" && action === "edit") {
                        ctx.ui.notify(JSON.stringify(await enterPlan("edit", object, ctx), null, 2), "info");
                        return;
                    }
                    if (name === "plan" && action === "enter") {
                        ctx.ui.notify(JSON.stringify(await enterPlan("enter", object, ctx), null, 2), "info");
                        return;
                    }
                    if (name === "plan" && action === "exit") {
                        const sid = session(ctx);
                        const result = await exitPlan(ctx);
                        ctx.ui.notify(JSON.stringify({ ...result, mode: getMode(sid), drafts: workflows.snapshot(sid).filter(s => s.plan).map(s => s.object) }, null, 2), "info");
                        return;
                    }
                    if (name === "plan" && (action === "approve" || action === "approve-run" || action === "approve_run")) {
                        const sid = session(ctx);
                        const target = object ?? await selectObject(sid, ctx, "approve");
                        const combined = action !== "approve" || rest[0] === "run";
                        const result = await approve(target, ctx, combined);
                        ctx.ui.notify(JSON.stringify(result, null, 2), "info");
                        return;
                    }
                    if (name === "plan" && action === "run") {
                        const sid = session(ctx);
                        const target = object ?? await selectObject(sid, ctx, "run");
                        const result = await explicitRun(target, ctx, rest[0]);
                        ctx.ui.notify(JSON.stringify(result, null, 2), "info");
                        return;
                    }
                    if ((name === "crew" || name === "swarm") && action === "rework") {
                        if (!object || !rest[0])
                            throw new Error(`Usage: /${name} rework <object> <task> [budget]`);
                        const result = await authorizeRework(name, object, rest[0], rest[1], ctx);
                        ctx.ui.notify(JSON.stringify(result, null, 2), "info");
                        return;
                    }
                    const controlAction = (name === "plan" || name === "crew" || name === "swarm") && ["pause", "resume", "stop"].includes(action);
                    if (controlAction || (name === "plan" && ["discard", "reopen"].includes(action))) {
                        const sid = session(ctx);
                        const target = object ?? await selectObject(sid, ctx, action);
                        const mode = getMode(sid);
                        if (name !== "plan" && find(sid, target).mode !== name)
                            throw new Error(`/${name} ${action} only operates on ${name} executions; ${target} is ${find(sid, target).mode}`);
                        const detail = action === "reopen" ? "Reopen creates a new UNAUTHORIZED version; old execution must be quiescent." : action === "stop" ? "Stop terminates only the specified execution and does not authorize anything." : action === "resume" ? "Resume operates only the specified execution and never restores a stopped or unapproved version." : "";
                        let result;
                        if (action === "discard" || action === "reopen") {
                            const state = find(sid, target), snap = boundary(sid, target);
                            requireTrusted(ctx);
                            const started = Date.now(), expiresAt = started + DECISION_TTL_MS;
                            if (!await ctx.ui.confirm(`Workflow ${action}: ${target}`, `Session: ${sid}\nMode: ${mode.mode}\nVersion: ${snap.version}\nDigest: ${snap.digest}\n${detail}\n\n${state.plan ?? JSON.stringify(state, null, 2)}`)) {
                                ctx.ui.notify(JSON.stringify({ cancelled: true }), "info");
                                return;
                            }
                            checkBoundary(sid, target, ctx, snap, started, expiresAt);
                            result = applyDecision(makeDecision(sid, target, action, snap, expiresAt, { ...(action === "discard" && mode.selectedObject === target ? { scope: "discard-and-exit" } : {}) }));
                            if (action === "discard" && getMode(sid).mode === "plan" && getMode(sid).selectedObject === target)
                                setMode(sid, "normal", undefined, snap.epoch);
                        }
                        else {
                            result = await controlDecision(action, target, ctx, { scope: action }, detail);
                        }
                        ctx.ui.notify(JSON.stringify(result, null, 2), "info");
                        return;
                    }
                    if ((name === "crew" || name === "swarm") && action === "accept") {
                        const sid = session(ctx);
                        if (!manualAccept)
                            throw new Error("Trusted interactive acceptance unavailable");
                        if (!object || !rest[0])
                            throw new Error(`Usage: /${name} accept <object> <task>`);
                        validateId(object, "object id");
                        validateId(rest[0], "task id");
                        const state = find(sid, object);
                        if (!state.swarm)
                            throw new Error(`No ${name} execution bound to ${object}`);
                        if (state.mode !== name)
                            throw new Error(`/${name} accept only operates on ${name} executions; ${object} is ${state.mode}`);
                        const result = await manualAccept(object, rest[0], ctx);
                        ctx.ui.notify(JSON.stringify(result ?? { accepted: true, object, task: rest[0], mode: state.mode }, null, 2), "info");
                        return;
                    }
                    if (!object && name === "plan" && ["show", "status", "check"].includes(action))
                        object = await selectObject(session(ctx), ctx, action);
                    if (!object)
                        throw new Error(`Usage: /${name} <show|approve|reopen|pause|resume|stop|discard> <object>`);
                    validateId(object, "object id");
                    if (action === "show" || action === "status" || action === "check") {
                        const state = find(session(ctx), object);
                        ctx.ui.notify(name === "goal" ? renderGoalDashboard([state]) : renderWorkflowPanel(state), "info");
                        return;
                    }
                    if (name === "goal" && (action === "attach" || action === "detach")) {
                        const proposal = action === "attach" ? { maxTurns: Number(rest[0]), maxMinutes: rest[1] === undefined ? undefined : Number(rest[1]) } : undefined;
                        const result = action === "attach"
                            ? await confirmGoalAttach(session(ctx), object, ctx, proposal)
                            : await confirmChange(session(ctx), object, ctx, "goal detach", state => { if (!state.goal)
                                throw new Error("No goal"); delete state.goal; });
                        ctx.ui.notify(JSON.stringify(result, null, 2), "info");
                        return;
                    }
                    if (name === "plan" && action === "handoff") {
                        const targetSession = rest[0];
                        if (!targetSession)
                            throw new Error("Usage: /plan handoff <object> <targetSession>");
                        const sid = session(ctx);
                        const result = await confirmHandoff(sid, object, targetSession, ctx);
                        if (getMode(sid).mode === "plan" && getMode(sid).selectedObject === object)
                            setMode(sid, "normal");
                        ctx.ui.notify(JSON.stringify(result, null, 2), "info");
                        return;
                    }
                    if ((name === "crew" || name === "swarm") && action === "begin") {
                        const proposal = JSON.parse(rest.join(" "));
                        const result = await confirmBegin(session(ctx), { ...proposal, object }, name, ctx);
                        ctx.ui.notify(JSON.stringify(result, null, 2), "info");
                        return;
                    }
                    const tool = commandTools.get(`${name}_${action}`);
                    if (!tool)
                        throw new Error(`Unknown ${name} action: ${action}`);
                    const options = rest.length ? JSON.parse(rest.join(" ")) : {};
                    const result = await tool({ ...options, object }, session(ctx), ctx);
                    ctx.ui.notify(JSON.stringify(result, null, 2), "info");
                }
                catch (error) {
                    ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
                }
            } });
    }
    const objectSchema = Type.Object({ object: Type.String({ minLength: 1 }) });
    const optionalObjectSchema = Type.Object({ object: Type.Optional(Type.String({ minLength: 1 })) });
    const register = (name, description, parameters, execute) => {
        commandTools.set(name, execute);
        pi.registerTool({ name, label: name, description, parameters, execute: async (_id, args, signal, _update, ctx) => output(await execute(args, session(ctx), ctx, signal)) });
    };
    const confirmChange = async (sid, object, ctx, action, apply, proposal) => {
        validateId(object, "object id");
        const state = find(sid, object), generation = state.generation;
        requireTrusted(ctx);
        const digest = workflows.decisionDigest(sid, object);
        const epoch = getMode(sid).epoch, started = Date.now();
        if (!await ctx.ui.confirm(`Workflow ${action}: ${object}`, `Session: ${sid}\nGeneration: ${generation}\nDigest: ${digest}\n\n${JSON.stringify({ state, proposal }, null, 2)}`))
            return { cancelled: true };
        if (session(ctx) !== sid)
            throw new Error("Session changed during confirmation");
        if (getMode(sid).epoch !== epoch)
            throw new Error("Session mode changed during confirmation");
        if (Date.now() - started > DECISION_TTL_MS)
            throw new Error("Trusted confirmation expired; no change was applied");
        const current = find(sid, object);
        if (current.generation !== generation || workflows.decisionDigest(sid, object) !== digest)
            throw new Error("Workflow changed during confirmation");
        apply(current);
        const saved = save(current, generation);
        if (action.startsWith("goal "))
            goalChanged?.(sid);
        return saved;
    };
    const confirmHandoff = async (sid, object, targetSession, ctx) => {
        if (!targetSession || targetSession === sid)
            throw new Error("Handoff target session required and must differ");
        validateId(object, "object id");
        const state = find(sid, object), snap = boundary(sid, object);
        requireTrusted(ctx);
        const started = Date.now(), expiresAt = started + DECISION_TTL_MS;
        if (!await ctx.ui.confirm(`Workflow handoff: ${object}`, `From: ${sid}\nTo: ${targetSession}\nGeneration: ${snap.generation}\nVersion: ${snap.version}\nDigest: ${snap.digest}\nTarget does not inherit Plan Mode or source execution authorization.\n\n${JSON.stringify(state, null, 2)}`))
            return { cancelled: true };
        checkBoundary(sid, object, ctx, snap, started, expiresAt);
        return applyDecision(makeDecision(sid, object, "handoff", snap, expiresAt, { targetSession, scope: `handoff:${targetSession}` }));
    };
    const goalAuthorizedForResume = (goal) => goal.authorization === goalDigest(goal) && Boolean(goal.description?.trim() && goal.checks?.length && Number.isFinite(goal.startedAt));
    const budget = (args) => {
        const maxMinutes = args.maxMinutes ?? 4320, maxTurns = args.maxTurns;
        if (!Number.isFinite(maxMinutes) || maxMinutes <= 0 || !Number.isSafeInteger(maxTurns) || maxTurns <= 0)
            throw new Error("Goal requires finite positive minutes and integer turns");
        return { maxMinutes, maxTurns, elapsedMinutes: 0, turnsUsed: 0, noProgress: 0 };
    };
    const confirmGoalAttach = async (sid, object, ctx, args, signal) => {
        validateId(object, "object id");
        const state = find(sid, object), generation = state.generation;
        if (state.goal)
            throw new Error("Goal already attached");
        const proposal = structuredClone(args);
        let description = proposal.description, checks = proposal.checks;
        if (description === undefined && checks === undefined && state.plan && executionAuthorized(state)) {
            const plan = parsePlan(state.plan);
            if (plan.status === "approved") {
                description = plan.goal;
                checks = plan.checks;
            }
        }
        if (typeof description !== "string" || !description.trim() || !Array.isArray(checks) || !checks.length)
            throw new Error("Goal description and checks required from an approved, execution-authorized plan or explicit proposal");
        for (const check of checks) {
            if (!check || (check.kind === "shell" ? typeof check.cmd !== "string" || !check.cmd.trim() || (check.timeoutSec !== undefined && (!Number.isFinite(check.timeoutSec) || check.timeoutSec <= 0)) : check.kind !== "contains" || typeof check.file !== "string" || !check.file.trim() || typeof check.text !== "string" || !check.text.trim()))
                throw new Error("Invalid goal check");
        }
        const goal = { ...budget(proposal), description, checks: structuredClone(checks) };
        if (signal?.aborted)
            throw new Error("Goal attachment cancelled");
        requireTrusted(ctx);
        const digest = workflows.decisionDigest(sid, object);
        const epoch = getMode(sid).epoch, started = Date.now();
        const shellChecks = goal.checks.filter((c) => c.kind === "shell");
        const shellNotice = shellChecks.length
            ? `\n\nSHELL CHECKS (separate authorization, host-executed, bounded timeout):\n` + shellChecks.map((c, i) => `#${i + 1}: ${c.cmd} (timeout ${c.timeoutSec ?? 120}s; side effects and repeat execution possible)`).join("\n")
            : "";
        if (!await ctx.ui.confirm(`Workflow goal attach: ${object}`, `Session: ${sid}\nGeneration: ${generation}\nDigest: ${digest}\n\n${JSON.stringify({ state, proposal: goal }, null, 2)}${shellNotice}`))
            return { cancelled: true };
        if (signal?.aborted)
            throw new Error("Goal attachment cancelled");
        if (session(ctx) !== sid)
            throw new Error("Session changed during confirmation");
        if (getMode(sid).epoch !== epoch)
            throw new Error("Session mode changed during confirmation");
        if (Date.now() - started > DECISION_TTL_MS)
            throw new Error("Trusted confirmation expired; goal was not attached");
        const current = find(sid, object);
        if (current.generation !== generation || workflows.decisionDigest(sid, object) !== digest)
            throw new Error("Workflow changed during confirmation");
        const startedAt = Date.now();
        current.goal = { ...goal, startedAt, authorization: goalDigest(goal) };
        noteGoalProgress(current, `activate:${object}:${current.goal.authorization}:${startedAt}`, true);
        const saved = save(current, generation);
        goalChanged?.(sid);
        return saved;
    };
    const taskSchema = Type.Object({ id: Type.String({ minLength: 1 }), description: Type.String({ minLength: 1 }), dependencies: Type.Array(Type.String()), claims: Type.Optional(Type.Array(Type.Object({ path: Type.String({ minLength: 1 }), mode: Type.Union([Type.Literal("read"), Type.Literal("write"), Type.Literal("exclusive")]) }))), acceptance: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }), checks: Type.Optional(Type.Array(Type.Object({ kind: Type.Literal("contains"), file: Type.String({ minLength: 1 }), text: Type.String({ minLength: 1 }) }), { minItems: 1 })), wave: Type.Optional(Type.Integer({ minimum: 1 })), agent: Type.Optional(Type.String({ minLength: 1 })), isolation: Type.Optional(Type.Literal("worktree")) });
    const beginSchema = Type.Object({ object: Type.String({ minLength: 1 }), objective: Type.String({ minLength: 1 }), seats: Type.Optional(Type.Integer({ minimum: 1 })), tasks: Type.Array(taskSchema, { minItems: 1 }) });
    const defaultTaskAgent = (claims) => claims.length > 0 && claims.every(c => c.mode === "read") ? "Explore" : "general-purpose";
    const begin = (sid, args, mode, state) => {
        if (state.mode !== "solo" || state.swarm)
            throw new Error("Execution mode already active");
        if (!args.objective?.trim() || !Array.isArray(args.tasks) || !args.tasks.length || !Number.isSafeInteger(args.seats ?? 4) || (args.seats ?? 4) < 1)
            throw new Error("Invalid execution plan");
        const ids = new Set();
        const normalized = [];
        for (const task of args.tasks) {
            validateId(task.id, "task id");
            if (ids.has(task.id) || !task.description?.trim() || !Array.isArray(task.dependencies) || !Array.isArray(task.acceptance) || !task.acceptance.length || task.acceptance.some((criterion) => typeof criterion !== "string" || !criterion.trim()) || (mode === "crew" && (!Number.isSafeInteger(task.wave) || task.wave < 1)))
                throw new Error("Invalid or duplicate task");
            const claims = task.claims ?? [];
            if (!Array.isArray(claims))
                throw new Error("Invalid task claims");
            ids.add(task.id);
            for (const claim of claims) {
                normalizeSwarmPath(claim.path);
                if (!["read", "write", "exclusive"].includes(claim.mode))
                    throw new Error("Invalid claim mode");
            }
            if (task.agent !== undefined) {
                if (typeof task.agent !== "string" || !task.agent.trim())
                    throw new Error("Invalid task agent");
                if (!isValidType(task.agent))
                    throw new Error(`Unavailable role: ${task.agent}`);
            }
            if (task.isolation !== undefined && task.isolation !== "worktree")
                throw new Error("Invalid isolation: only worktree is supported");
            if (task.checks !== undefined) {
                if (!Array.isArray(task.checks) || !task.checks.length || task.checks.length !== task.acceptance.length)
                    throw new Error("Checks must cover every acceptance criterion");
                for (const check of task.checks) {
                    if (check.kind !== "contains" || typeof check.file !== "string" || typeof check.text !== "string" || !check.text.length || !normalizeSwarmPath(check.file))
                        throw new Error("Invalid contains check");
                }
            }
            normalized.push({ task, claims, agent: task.agent ?? defaultTaskAgent(claims) });
        }
        for (const task of args.tasks)
            if (task.dependencies.some((id) => !ids.has(id) || id === task.id || (mode === "crew" && args.tasks.find((t) => t.id === id).wave > task.wave)))
                throw new Error("Invalid dependency");
        const visit = (id, trail) => { if (trail.has(id))
            throw new Error("Cyclic dependencies"); const next = new Set(trail).add(id); for (const dep of args.tasks.find((t) => t.id === id).dependencies)
            visit(dep, next); };
        for (const id of ids)
            visit(id, new Set());
        state.mode = mode;
        state.swarm = { version: 1, runId: state.object, owner: sid, objective: args.objective, revision: 1, seats: args.seats ?? 4, state: "active", tasks: normalized.map(({ task: t, claims, agent }) => ({ id: t.id, description: t.description, dependencies: [...t.dependencies], claims: structuredClone(claims), acceptance: [...t.acceptance], agent, ...(t.checks ? { checks: structuredClone(t.checks) } : {}), ...(t.isolation ? { isolation: t.isolation } : {}), state: "ready", attempts: [] })), ownedChildren: [] };
        if (mode === "crew")
            state.wave = Object.fromEntries(args.tasks.map((t) => [t.id, t.wave]));
    };
    const confirmBegin = async (sid, args, mode, ctx) => {
        validateId(args.object, "object id");
        const existing = workflows.snapshot(sid).find(s => s.object === args.object);
        const base = existing ?? { session: sid, object: args.object, generation: 0, mode: "solo", paused: false, stopped: false, consumed: [] };
        const proposal = structuredClone(args);
        const proposed = structuredClone(base);
        begin(sid, proposal, mode, proposed);
        requireTrusted(ctx);
        const digest = existing ? workflows.decisionDigest(sid, args.object) : digestPlan(JSON.stringify(base));
        const epoch = getMode(sid).epoch;
        if (!await ctx.ui.confirm(`Workflow ${mode} begin: ${args.object}`, `Session: ${sid}\nGeneration: ${base.generation}\nDigest: ${digest}\nProposed execution scope changes the approval digest and requires a matching plan approval/run decision.\n\n${JSON.stringify({ state: base, proposal }, null, 2)}`))
            return { cancelled: true };
        if (session(ctx) !== sid || getMode(sid).epoch !== epoch)
            throw new Error("Session or mode changed during confirmation");
        if (existing) {
            const current = find(sid, args.object);
            if (current.generation !== base.generation || workflows.decisionDigest(sid, args.object) !== digest)
                throw new Error("Workflow changed during confirmation");
            begin(sid, proposal, mode, current);
            delete current.executionAuthorization;
            return save(current, base.generation);
        }
        if (workflows.snapshot(sid).some(s => s.object === args.object))
            throw new Error("Workflow created during confirmation");
        workflows.bind(base);
        return save(proposed, base.generation);
    };
    register("plan_write", "Create or update a draft plan. Drafts do not change session mode or authorize execution.", Type.Object({ object: Type.String({ minLength: 1 }), plan: Type.Object({ goal: Type.String(), context: Type.String(), approach: Type.String(), tasks: Type.Array(Type.String()), risks: Type.String(), acceptance: Type.Array(Type.String()), nonGoals: Type.Optional(Type.Array(Type.String())), checks: Type.Optional(Type.Array(Type.Union([Type.Object({ kind: Type.Literal("shell"), cmd: Type.String(), timeoutSec: Type.Optional(Type.Number()) }), Type.Object({ kind: Type.Literal("contains"), file: Type.String(), text: Type.String() })]))) }) }), (args, sid) => create(sid, args.object, renderPlan(args.plan, new Date().toISOString())));
    register("plan_help", "Show Plan Mode controls and restrictions", Type.Object({}), () => ({ help: PLAN_HELP }));
    register("plan_list", "List workflow objects without switching mode", Type.Object({}), (_args, sid) => workflows.snapshot(sid));
    register("plan_show", "Show one workflow object without switching mode", objectSchema, (args, sid) => find(sid, args.object));
    register("plan_new", "Enter Plan Mode bound to a new object after trusted confirmation", optionalObjectSchema, (args, _sid, ctx) => enterPlan("new", args.object, ctx));
    register("plan_enter", "Enter Plan Mode bound to an existing object after trusted confirmation", optionalObjectSchema, (args, _sid, ctx) => enterPlan("enter", args.object, ctx));
    register("plan_edit", "Enter Plan Mode bound to one current draft after trusted confirmation", optionalObjectSchema, (args, _sid, ctx) => enterPlan("edit", args.object, ctx));
    register("plan_exit", "Exit Plan Mode without approving, dispatching or restoring revoked tools", Type.Object({}), (_args, _sid, ctx) => exitPlan(ctx));
    register("plan_approve", "Approve the displayed plan version only; keeps mode and starts nothing", objectSchema, (args, _sid, ctx) => approve(args.object, ctx, false));
    register("plan_approve_run", "Approve the displayed version and authorize execution in one trusted decision, exiting Plan Mode", objectSchema, (args, _sid, ctx) => approve(args.object, ctx, true));
    register("plan_run", "Explicit trusted run of an approved matching version outside Plan Mode", Type.Object({ object: Type.String({ minLength: 1 }), mode: Type.Optional(Type.String()) }), (args, _sid, ctx) => explicitRun(args.object, ctx, args.mode));
    for (const action of ["pause", "resume", "stop"])
        register(`plan_${action}`, `Request trusted ${action} for the specified execution`, objectSchema, (args, _sid, ctx) => controlDecision(action, args.object, ctx, { scope: action }));
    register("plan_handoff", "Hand off a workflow object to another trusted session", Type.Object({ object: Type.String({ minLength: 1 }), targetSession: Type.String({ minLength: 1 }) }), (args, sid, ctx) => confirmHandoff(sid, args.object, args.targetSession, ctx));
    register("plan_tick", "Mark an approved plan task complete", Type.Object({ object: Type.String(), task: Type.Integer({ minimum: 1 }) }), (args, sid) => workflows.tick(sid, args.object, args.task));
    register("plan_close", "Run frozen checks and validate acceptance evidence", Type.Object({ object: Type.String(), evidence: Type.Array(Type.Object({ criterion: Type.String(), pass: Type.Boolean(), evidence: Type.String() })) }), (args, sid, _ctx, signal) => workflows.accept(sid, args.object, args.evidence, signal));
    register("plan_reopen", "Reopen a quiescent workflow as an unauthorized new version", objectSchema, async (args, _sid, ctx) => {
        const sid = session(ctx), state = find(sid, args.object), snap = boundary(sid, args.object), mode = getMode(sid);
        requireTrusted(ctx);
        const started = Date.now(), expiresAt = started + DECISION_TTL_MS;
        if (!await ctx.ui.confirm(`Workflow reopen: ${args.object}`, `Session: ${sid}\nVersion: ${snap.version}\nDigest: ${snap.digest}\nReopen requires quiescent old execution and produces an UNAUTHORIZED new version; approval and execution authorization are cleared.\n\n${state.plan ?? ""}`))
            return { cancelled: true };
        checkBoundary(sid, args.object, ctx, snap, started, expiresAt);
        void mode;
        return applyDecision(makeDecision(sid, args.object, "reopen", snap, expiresAt, { scope: "reopen" }));
    });
    register("plan_discard", "Discard an object keeping evidence; exits planning if it was the current editing object", objectSchema, async (args, _sid, ctx) => {
        const sid = session(ctx), state = find(sid, args.object), snap = boundary(sid, args.object), mode = getMode(sid);
        requireTrusted(ctx);
        const started = Date.now(), expiresAt = started + DECISION_TTL_MS;
        if (!await ctx.ui.confirm(`Workflow discard: ${args.object}`, `Session: ${sid}\nMode: ${mode.mode}${mode.selectedObject ? ` (${mode.selectedObject})` : ""}\nVersion: ${snap.version}\nDiscard keeps evidence; if this is the current editing object, Plan Mode exits (other objects are not harmed).\n\n${state.plan ?? JSON.stringify(state, null, 2)}`))
            return { cancelled: true };
        checkBoundary(sid, args.object, ctx, snap, started, expiresAt);
        const saved = applyDecision(makeDecision(sid, args.object, "discard", snap, expiresAt, { scope: "discard" }));
        if (getMode(sid).mode === "plan" && getMode(sid).selectedObject === args.object)
            setMode(sid, "normal", undefined, snap.epoch);
        return saved;
    });
    const goalCheckSchema = Type.Union([Type.Object({ kind: Type.Literal("shell"), cmd: Type.String({ minLength: 1 }), timeoutSec: Type.Optional(Type.Number({ exclusiveMinimum: 0 })) }), Type.Object({ kind: Type.Literal("contains"), file: Type.String({ minLength: 1 }), text: Type.String({ minLength: 1 }) })]);
    register("goal_write", "Create an unauthorized goal draft", Type.Object({ object: Type.String(), description: Type.Optional(Type.String({ minLength: 1 })), checks: Type.Optional(Type.Array(goalCheckSchema, { minItems: 1 })), maxMinutes: Type.Optional(Type.Number({ exclusiveMinimum: 0 })), maxTurns: Type.Number({ exclusiveMinimum: 0 }) }), (args, sid) => {
        validateId(args.object, "object id");
        const state = { session: sid, object: args.object, generation: 0, mode: "solo", paused: false, stopped: false, consumed: [], goal: { ...budget(args), description: args.description, checks: args.checks } };
        workflows.bind(state);
        return state;
    });
    register("goal_approve", "Approve and freeze goal description and checks", objectSchema, (args, sid, ctx) => confirmChange(sid, args.object, ctx, "goal approve", state => {
        const goal = state.goal;
        if (!goal || goal.completed || goal.authorization || !goal.description?.trim() || !Array.isArray(goal.checks) || !goal.checks.length)
            throw new Error("Unapproved goal description and checks required");
        for (const check of goal.checks)
            if (check.kind === "shell" ? !check.cmd?.trim() : check.kind !== "contains" || !check.file?.trim() || !check.text?.trim())
                throw new Error("Invalid goal check");
        goal.startedAt = Date.now();
        goal.authorization = goalDigest(goal);
        noteGoalProgress(state, `activate:${state.object}:${goal.authorization}:${goal.startedAt}`, true);
    }));
    register("goal_check", "Show goal budget and supervision status", objectSchema, (args, sid) => { const s = find(sid, args.object); if (!s.goal)
        throw new Error("No goal"); return s; });
    register("swarm_status", "Show swarm state and currently admissible tasks", objectSchema, (args, sid) => ({ state: find(sid, args.object), ready: workflows.dispatch(sid, args.object) }));
    for (const action of ["pause", "resume", "discard"])
        register(`goal_${action}`, `Request trusted goal ${action}`, objectSchema, (args, sid, ctx) => confirmChange(sid, args.object, ctx, `goal ${action}`, state => {
            if (!state.goal)
                throw new Error("No goal");
            if (action === "discard")
                delete state.goal;
            else if (action === "pause")
                state.goal.supervisionPaused = true;
            else {
                state.goal.supervisionPaused = false;
                state.goal.noProgress = 0;
                state.goal.progressSinceSettlement = false;
                if (goalAuthorizedForResume(state.goal))
                    noteGoalContinuation(state, `resume:${state.object}:${randomUUID()}`);
            }
        }));
    register("goal_complete", "Signal that the goal is ready for automatic frozen-check settlement", objectSchema, (args, sid) => workflows.requestGoalCompletion(sid, args.object));
    for (const mode of ["crew", "swarm"])
        register(`${mode}_begin`, `Request trusted ${mode} execution plan`, beginSchema, (args, sid, ctx) => confirmBegin(sid, args, mode, ctx));
    for (const mode of ["crew", "swarm"])
        register(`${mode}_close`, `Close ${mode} only after accepted tasks and confirmed stop`, objectSchema, (args, sid) => {
            validateId(args.object, "object id");
            if (typeof workflows.closeExecution === "function")
                return workflows.closeExecution(sid, args.object, mode);
            const state = find(sid, args.object), ledger = state.swarm;
            if (state.mode !== mode || !ledger || ledger.state === "closed" || ledger.tasks.some(t => t.state !== "accepted") || ledger.ownedChildren.length)
                throw new Error("Execution has unfinished tasks or unconfirmed children");
            ledger.state = "closed";
            return save(state, state.generation);
        });
    register("swarm_update", "Inspect swarm progress; updates require authoritative manager receipts", objectSchema, (args, sid) => {
        const state = find(sid, args.object);
        if (state.mode !== "swarm" || !state.swarm)
            throw new Error("No active swarm");
        return { state, ready: workflows.dispatch(sid, args.object), note: "Task transitions require authoritative manager receipts" };
    });
    register("goal_attach", "Request goal supervision with an approved, execution-authorized plan or explicit description and checks", Type.Object({ object: Type.String({ minLength: 1 }), description: Type.Optional(Type.String({ minLength: 1 })), checks: Type.Optional(Type.Array(goalCheckSchema, { minItems: 1 })), maxMinutes: Type.Optional(Type.Number({ exclusiveMinimum: 0 })), maxTurns: Type.Integer({ minimum: 1 }) }), (args, sid, ctx, signal) => confirmGoalAttach(sid, args.object, ctx, args, signal));
    register("goal_detach", "Request removal of goal supervision without resetting execution", objectSchema, (args, sid, ctx) => confirmChange(sid, args.object, ctx, "goal detach", state => { if (!state.goal)
        throw new Error("No goal"); delete state.goal; }));
}
