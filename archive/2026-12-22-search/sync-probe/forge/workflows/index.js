import { createHash } from "node:crypto";
import { canonicalClaimPath } from "../ledger.js";
import { runCheck } from "../tools/run-check.js";
import { isAbsolute } from "node:path";
export const MAX_FROZEN_CHECKS = 24;
export const MAX_TOTAL_CHECK_MS = 600_000;
import { appendReopenSection, closeCheckFailures, parsePlan, tickTask, transitionStatus } from "./plan-file.js";
import { approvalDigest as semanticApprovalDigest, evaluatePlanTool, planVersion as formatPlanVersion } from "../plan-policy.js";
import { selectSwarmReady, swarmClaimsConflict } from "./swarm-scheduler.js";
export * as planFile from "./plan-file.js";
export * as goalFile from "./goal-file.js";
export * as crewGate from "./crew-gate.js";
export * as swarmScheduler from "./swarm-scheduler.js";
export { canonicalPlanContent, canonicalExecutionScope, evaluatePlanTool, planVersion } from "../plan-policy.js";
export function digestPlan(plan) { return createHash("sha256").update(plan).digest("hex"); }
export function approvalDigest(state) { return semanticApprovalDigest(state); }
export function workflowVersion(state) { return formatPlanVersion(approvalDigest(state)); }
export function executionAuthorized(state) {
    if (!state.plan)
        return true;
    const digest = approvalDigest(state);
    const auth = state.executionAuthorization;
    return parsePlan(state.plan).status === "approved" && state.approvedDigest === digest &&
        Boolean(auth && auth.digest === digest && auth.version === formatPlanVersion(digest) && auth.session === state.session);
}
export function goalDigest(goal) { return digestPlan(JSON.stringify({ description: goal.description, checks: goal.checks, maxMinutes: goal.maxMinutes, maxTurns: goal.maxTurns })); }
export function goalAuthorized(goal) { return Boolean(goal.description?.trim() && goal.checks?.length && goal.authorization === goalDigest(goal) && Number.isFinite(goal.startedAt)); }
/** Record an attributed goal progress event once; repeated IDs are ignored. */
export function noteGoalProgress(state, eventId, continuation = false) {
    const goal = state.goal;
    if (!goal || goal.completed || !goalAuthorized(goal) || typeof eventId !== "string" || !eventId.trim())
        return false;
    goal.progressEventIds ??= [];
    if (goal.progressEventIds.includes(eventId))
        return false;
    goal.progressEventIds.push(eventId);
    goal.progressSinceSettlement = true;
    if (continuation) {
        goal.continuationEvents ??= [];
        if (!goal.continuationEvents.includes(eventId))
            goal.continuationEvents.push(eventId);
    }
    return true;
}
/** Queue a continuation event (e.g. explicit goal activation/resume) once. */
export function noteGoalContinuation(state, eventId) {
    const goal = state.goal;
    if (!goal || goal.completed || !goalAuthorized(goal) || typeof eventId !== "string" || !eventId.trim())
        return false;
    goal.continuationEvents ??= [];
    if (goal.continuationEvents.includes(eventId))
        return false;
    goal.continuationEvents.push(eventId);
    return true;
}
/** A closed plan is usable only for goal settlement, never as dispatch approval. */
export function verifiedPlanCompletion(state) {
    if (!state.plan || !state.planCompletion || state.planCompletion.digest !== digestPlan(state.plan))
        return false;
    const doc = parsePlan(state.plan), completion = state.planCompletion;
    if (doc.status !== "done" || !Array.isArray(completion.evidence) || !Array.isArray(completion.checks))
        return false;
    if (completion.evidence.some(item => typeof item?.criterion !== "string" || item.pass !== true || typeof item.evidence !== "string" || !item.evidence.trim()))
        return false;
    return closeCheckFailures(doc, completion.evidence).length === 0 && completion.checks.length === doc.checks.length && completion.checks.every(item => item?.pass === true && typeof item.evidence === "string" && Boolean(item.evidence.trim()));
}
export function goalPlanReady(state) {
    return !state.plan || (parsePlan(state.plan).status === "approved" && state.approvedDigest === approvalDigest(state)) || verifiedPlanCompletion(state);
}
/** In-memory rules facade. Durable storage, transactional claims and dispatch remain host responsibilities. */
export function registerWorkflows(pi, dependencies = {}) {
    const states = new Map();
    const modes = new Map();
    let attached;
    const normalMode = () => ({ mode: "normal", epoch: 0 });
    const readMode = (session) => {
        if (attached) {
            if (session !== attached.session)
                return normalMode();
            const record = attached.ledger.getSessionModeRecord(attached.project, session);
            if (!record)
                return normalMode();
            if (record.corrupt || (record.mode !== "normal" && record.mode !== "plan")) {
                return { mode: "corrupt", epoch: record.epoch, ...(record.selectedObject ? { selectedObject: record.selectedObject } : {}) };
            }
            return { mode: record.mode, epoch: record.epoch, ...(record.selectedObject ? { selectedObject: record.selectedObject } : {}) };
        }
        const current = modes.get(session);
        return current ? { ...current } : normalMode();
    };
    const checkState = (before) => {
        const current = get(before.session, before.object);
        if (JSON.stringify(current) !== JSON.stringify(before))
            throw new Error("workflow changed during checks");
        if (attached) {
            const scope = attached.ledger.workflowScope(attached.runId, attached.generation, attached.session);
            if (scope.project !== attached.project || canonicalClaimPath(scope.project) !== attached.project)
                throw new Error("workflow project changed during checks");
        }
    };
    const checkPlan = async (before, checks, signal) => {
        if (!checks.length)
            return [];
        if (signal?.aborted)
            throw new Error("frozen checks cancelled; result is not acceptable");
        if (checks.length > MAX_FROZEN_CHECKS)
            throw new Error(`frozen checks exceed limit (${MAX_FROZEN_CHECKS})`);
        const plannedMs = checks.reduce((total, check) => total + (check.kind === "shell" ? Math.min(Math.max(1, check.timeoutSec ?? 120), 600) * 1000 : 0), 0);
        if (plannedMs > MAX_TOTAL_CHECK_MS)
            throw new Error(`frozen shell check budget exceeds ${MAX_TOTAL_CHECK_MS / 1000}s`);
        if (dependencies.runChecks) {
            const results = await dependencies.runChecks(structuredClone(checks), signal);
            if (signal?.aborted)
                throw new Error("frozen checks cancelled; result is not acceptable");
            return results;
        }
        if (!attached || !isAbsolute(attached.project) || canonicalClaimPath(attached.project) !== attached.project)
            throw new Error("frozen checks unavailable: no canonical project binding");
        const results = [];
        const started = Date.now();
        for (const check of checks) {
            if (signal?.aborted)
                throw new Error("frozen checks cancelled; result is not acceptable");
            checkState(before);
            const remaining = MAX_TOTAL_CHECK_MS - (Date.now() - started);
            if (remaining <= 0)
                throw new Error("frozen check total time budget exhausted");
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), remaining);
            const onAbort = () => controller.abort();
            signal?.addEventListener("abort", onAbort, { once: true });
            timer.unref?.();
            try {
                const result = await runCheck(check, attached.project, controller.signal);
                if (signal?.aborted || controller.signal.aborted)
                    throw new Error("frozen check total time budget exhausted or cancelled; result is not acceptable");
                results.push({ pass: result.ok, evidence: result.detail });
            }
            finally {
                signal?.removeEventListener("abort", onAbort);
                clearTimeout(timer);
            }
            if (signal?.aborted)
                throw new Error("frozen checks cancelled; result is not acceptable");
            checkState(before);
        }
        return results;
    };
    // Handoff/close are only safe for quiescent objects: in-flight attempts,
    // unstopped writers, unknown work and pending completion checks must block.
    // The execution layer close ignores goal settlement checks so a pending
    // upper-layer goal check can never block the lower-layer close it depends on.
    const quiescenceIssue = (s, ignoreGoalPending = false) => {
        if (!ignoreGoalPending && s.goal?.completionRequested)
            return "goal completion checks are still pending";
        for (const task of s.swarm?.tasks ?? []) {
            if (["reserved", "running", "unknown", "blocked"].includes(task.state))
                return `task ${task.id} is ${task.state}`;
            for (const attempt of task.attempts ?? []) {
                if (["reserved", "running", "unknown", "blocked"].includes(attempt.status))
                    return `attempt ${attempt.callId} is ${attempt.status}`;
                if (attached) {
                    let row;
                    try {
                        row = attached.ledger.getAttempt(attempt.callId);
                    }
                    catch {
                        return `attempt ${attempt.callId} is missing from the ledger`;
                    }
                    if (row.run_id !== attached.runId || row.current_generation !== attached.generation)
                        return `attempt ${attempt.callId} is fenced by another controller`;
                    if (row.stopped !== 1)
                        return `writer ${attempt.callId} has not confirmed stopped`;
                    if (["reserved", "running", "unknown", "blocked"].includes(String(row.state)))
                        return `attempt ${attempt.callId} is ${String(row.state)}`;
                }
            }
        }
        if (attached) {
            const rows = attached.ledger.attemptsForRun(attached.runId);
            for (const row of rows) {
                const taskId = String(row.task_id ?? "");
                if (!taskId.startsWith("[" + JSON.stringify(s.object).slice(1, -1) + ","))
                    continue;
                if (row.stopped !== 1)
                    return `writer ${String(row.dispatch_id)} has not confirmed stopped`;
                if (["reserved", "running", "unknown", "blocked"].includes(String(row.state)))
                    return `attempt ${String(row.dispatch_id)} is ${String(row.state)}`;
            }
        }
        return undefined;
    };
    const persist = (before, after) => {
        if (attached) {
            if (before.session !== attached.session || after.session !== attached.session || before.object !== after.object)
                throw new Error("attachment binding mismatch");
            attached.ledger.workflowReplace(attached.runId, attached.generation, before.session, before.object, JSON.stringify(before), JSON.stringify(after));
        }
        else {
            const existing = states.get(key(before.session, before.object));
            if (!existing || JSON.stringify(existing) !== JSON.stringify(before))
                throw new Error("stale or missing workflow state");
            states.set(key(after.session, after.object), snapshot(after));
        }
    };
    const key = (session, object) => JSON.stringify([session, object]);
    const get = (session, object) => {
        const state = attached ? attached.ledger.workflowSnapshot(attached.runId, attached.generation, session).map(text => JSON.parse(text)).find(s => s.object === object) : states.get(key(session, object));
        if (!state || (attached && session !== attached.session))
            throw new Error("workflow not bound to session");
        return structuredClone(state);
    };
    const snapshot = (state) => structuredClone(state);
    const digest = (state) => approvalDigest(state);
    const now = () => (dependencies.now ?? Date.now)();
    const list = (session) => attached ? (session === attached.session ? attached.ledger.workflowSnapshot(attached.runId, attached.generation, session).map(text => JSON.parse(text)) : []) : [...states.values()].filter(s => s.session === session).map(snapshot);
    const activeMinutes = (g) => {
        if (g.activeSince === undefined)
            return 0;
        const current = now();
        if (!Number.isFinite(current) || !Number.isFinite(g.activeSince))
            return Number.NaN;
        return Math.max(0, current - g.activeSince) / 60000;
    };
    const reason = (s) => {
        const g = s.goal;
        if (!goalAuthorized(g))
            return "unauthorized";
        if (g.completed)
            return "completed";
        if (!Number.isFinite(g.maxMinutes) || g.maxMinutes <= 0 || !Number.isFinite(g.elapsedMinutes) || g.elapsedMinutes < 0 || !Number.isSafeInteger(g.maxTurns) || g.maxTurns <= 0 || !Number.isSafeInteger(g.turnsUsed) || g.turnsUsed < 0 || !Number.isSafeInteger(g.noProgress) || g.noProgress < 0)
            return "invalid-budget";
        if (s.stopped)
            return "stopped";
        if (s.paused)
            return "paused";
        if (g.supervisionPaused)
            return "paused";
        if (g.completionRequested)
            return "completion-pending";
        if (!goalPlanReady(s))
            return "plan-not-approved";
        const active = activeMinutes(g);
        if (!Number.isFinite(active))
            return "invalid-budget";
        if (g.elapsedMinutes + active >= g.maxMinutes)
            return "budget-time";
        if (g.turnsUsed >= g.maxTurns)
            return "budget-turns";
        if (g.noProgress >= 2)
            return "no-progress";
        return undefined;
    };
    const queue = (session) => list(session).filter(s => s.goal).sort((a, b) => {
        const aa = Number.isFinite(a.goal.startedAt) ? a.goal.startedAt : Infinity;
        const bb = Number.isFinite(b.goal.startedAt) ? b.goal.startedAt : Infinity;
        return aa - bb || a.object.localeCompare(b.object);
    });
    const pendingCompletion = (s) => Boolean(s.goal?.completionRequested && !s.goal.completed && !s.paused && !s.stopped && !s.goal.supervisionPaused);
    const select = (session) => {
        const goals = queue(session);
        if (goals.some(pendingCompletion))
            return undefined;
        return goals.find(s => !reason(s))?.object;
    };
    const reconcile = (session) => {
        const goals = queue(session);
        const head = select(session);
        const timestamp = now();
        for (const before of goals) {
            const g = before.goal;
            const active = before.object === head;
            if ((g.activeSince !== undefined) === active)
                continue;
            if (active && (!Number.isFinite(timestamp) || timestamp < 0))
                continue;
            const next = snapshot(before), goal = next.goal;
            if (active)
                goal.activeSince = timestamp;
            else {
                if (g.activeSince !== undefined && Number.isFinite(timestamp) && Number.isFinite(g.activeSince)) {
                    goal.elapsedMinutes += Math.max(0, timestamp - g.activeSince) / 60000;
                    if (!Number.isFinite(goal.elapsedMinutes) || goal.elapsedMinutes < 0)
                        goal.elapsedMinutes = 0;
                }
                delete goal.activeSince;
            }
            next.generation++;
            persist(before, next);
        }
        return head;
    };
    const account = (session, event, id, _progress = false, aborted = false) => {
        const pending = queue(session).find(pendingCompletion);
        const head = pending?.object ?? select(session);
        for (const before of list(session)) {
            if (!before.goal || before.object !== head || (!pending && reason(before)))
                continue;
            const s = snapshot(before), g = s.goal;
            if (event === "turn") {
                if (!id || g.lastTurnId === id)
                    continue;
                g.lastTurnId = id;
                g.turnsUsed++;
            }
            else {
                if (aborted) {
                    g.supervisionPaused = true;
                    delete g.completionRequested;
                }
                else {
                    g.noProgress = g.progressSinceSettlement ? 0 : g.noProgress + 1;
                    g.progressSinceSettlement = false;
                }
            }
            s.generation++;
            persist(before, s);
        }
        reconcile(session);
    };
    // Progress is attributed only through workflow-owned event IDs; an ordinary
    // main-model write or poll is not progress for the Goal.
    pi.on("turn_end", (event, ctx) => account(ctx.sessionManager.getSessionId(), "turn", event.messageEntryId, false));
    pi.on("agent_settled", (event, ctx) => account(ctx.sessionManager.getSessionId(), "settled", undefined, false, event.aborted));
    pi.on("tool_call", async (event, ctx) => {
        const session = ctx.sessionManager.getSessionId();
        const blocked = evaluatePlanTool(readMode(session), { toolName: event.toolName, input: event.input });
        return blocked ? { block: true, reason: blocked } : undefined;
    });
    return {
        attach(ledger, runId, generation, sessionId) {
            ledger.workflowSnapshot(runId, generation, sessionId);
            const scope = ledger.workflowScope(runId, generation, sessionId);
            attached = { ledger, runId, generation, session: sessionId, project: scope.project };
            // Restore only this session's explicit row; a missing row is normal, never inferred from drafts.
            readMode(sessionId);
        },
        getMode(session) { return readMode(session); },
        setMode(session, mode, selectedObject, expectedEpoch) {
            if (mode !== "normal" && mode !== "plan")
                throw new Error("invalid session mode");
            if (selectedObject !== undefined && (typeof selectedObject !== "string" || !selectedObject.trim()))
                throw new Error("invalid selected object");
            const current = readMode(session);
            if (expectedEpoch !== undefined && current.epoch !== expectedEpoch)
                throw new Error("session mode changed during confirmation");
            if (attached) {
                if (session !== attached.session)
                    throw new Error("session mode belongs to another session");
                attached.ledger.setSessionMode(attached.runId, attached.generation, mode, mode === "plan" ? selectedObject : undefined);
            }
            else {
                modes.set(session, { mode, epoch: current.epoch + 1, ...(mode === "plan" && selectedObject ? { selectedObject } : {}) });
            }
            return readMode(session);
        },
        executionAuthorized(session, object) { return executionAuthorized(get(session, object)); },
        version(session, object) { return workflowVersion(get(session, object)); },
        replace(state, expectedGeneration) {
            const previous = get(state.session, state.object);
            if (previous.generation !== expectedGeneration || state.generation !== expectedGeneration)
                throw new Error("stale workflow object generation");
            const next = snapshot(state);
            if ((previous.paused || previous.stopped || next.paused || next.stopped || previous.goal?.supervisionPaused || next.goal?.supervisionPaused) && next.goal)
                delete next.goal.completionRequested;
            next.generation++;
            persist(previous, next);
            reconcile(state.session);
            return get(state.session, state.object);
        },
        bind(state) {
            if (!state.session || !state.object || (!attached && states.has(key(state.session, state.object))))
                throw new Error("invalid or existing binding");
            if ((state.plan && parsePlan(state.plan).status !== "draft") || state.swarm || state.goal?.authorization || state.consumed.length || state.generation !== 0) {
                if (!dependencies.verifySnapshot?.(snapshot(state)))
                    throw new Error("trusted recovery snapshot required");
            }
            if (state.plan && parsePlan(state.plan).status === "approved" && state.approvedDigest !== undefined && state.approvedDigest !== approvalDigest(state))
                throw new Error("unverified approved plan");
            if (attached) {
                if (state.session !== attached.session)
                    throw new Error("attachment binding mismatch");
                attached.ledger.workflowBind(attached.runId, attached.generation, state.session, state.object, JSON.stringify(state));
            }
            else
                states.set(key(state.session, state.object), snapshot(state));
            reconcile(state.session);
        },
        getState(session, object) { return snapshot(get(session, object)); },
        snapshot(session) {
            if (attached) {
                if (session !== attached.session)
                    return [];
                return attached.ledger.workflowSnapshot(attached.runId, attached.generation, session).map(text => JSON.parse(text));
            }
            return [...states.values()].filter(s => s.session === session).map(snapshot);
        },
        goalDecision(session) {
            const object = select(session);
            const candidates = queue(session).map(s => ({ object: s.object, reason: reason(s) }));
            return { action: object ? "continue" : "stop", object, reason: object ? undefined : candidates[0]?.reason ?? "no-goal", queue: candidates };
        },
        decisionDigest(session, object) { return digest(get(session, object)); },
        handoff(session, object, targetSession) {
            const s = get(session, object), before = snapshot(s);
            if (!targetSession || targetSession === session)
                throw new Error("invalid handoff target");
            const blocked = quiescenceIssue(s);
            if (blocked)
                throw new Error(`handoff refused: object is not quiescent (${blocked}); stop writers and reconcile first`);
            if (!attached && states.has(key(targetSession, object)))
                throw new Error("invalid handoff target");
            s.session = targetSession;
            s.generation++;
            delete s.executionAuthorization;
            if (attached) {
                attached.ledger.handoffWorkflow(attached.runId, attached.generation, session, object, JSON.stringify(before), targetSession, JSON.stringify(s));
            }
            else {
                states.delete(key(session, object));
                states.set(key(targetSession, object), snapshot(s));
            }
            reconcile(targetSession);
            return snapshot(s);
        },
        decide(decision) {
            const s = get(decision.session, decision.object);
            const before = snapshot(s);
            if (readMode(decision.session).mode === "corrupt")
                throw new Error("explicit session mode record is corrupt; only read-only operations are allowed until the trusted user explicitly chooses a mode");
            if (!decision.id || s.consumed.includes(decision.id) || decision.generation !== s.generation || decision.digest !== digest(s))
                throw new Error("stale or mismatched decision");
            const displayedVersion = decision.shownVersion ?? workflowVersion(s);
            if (displayedVersion !== workflowVersion(s))
                throw new Error("stale or mismatched decision version");
            if (decision.expiresAt !== undefined && (!Number.isSafeInteger(decision.expiresAt) || decision.expiresAt <= now()))
                throw new Error("trusted decision expired");
            if (decision.action === "handoff" && (!decision.targetSession || decision.targetSession === decision.session || (!attached && states.has(key(decision.targetSession, s.object)))))
                throw new Error("invalid handoff target");
            if (decision.action === "handoff" || decision.action === "reopen") {
                const blocked = quiescenceIssue(s);
                if (blocked)
                    throw new Error(`${decision.action} refused: object is not quiescent (${blocked})`);
            }
            if (["approve", "approve_run", "reopen"].includes(decision.action) && !s.plan)
                throw new Error("no plan");
            if (decision.action === "run") {
                if (s.stopped)
                    throw new Error("execution is stopped; explicit approval of a new revision is required");
                if (s.plan && (parsePlan(s.plan).status !== "approved" || s.approvedDigest !== digest(s)))
                    throw new Error("approved matching plan version required");
                if (readMode(decision.session).mode === "plan")
                    throw new Error("Exit Plan Mode before explicit run");
            }
            if (decision.action === "approve_run" && s.stopped)
                throw new Error("execution is stopped; reopen or discard before approving");
            if (decision.action === "approve" || decision.action === "approve_run") {
                const status = parsePlan(s.plan).status;
                if (status !== "draft" && status !== "approved")
                    throw new Error(`plan status ${status} cannot be approved`);
            }
            if (!dependencies.verifyDecision?.(decision))
                throw new Error("trusted decision unavailable");
            if (attached) {
                const identity = attached.ledger.workflowIdentity(attached.runId, s.session, s.object);
                if (!identity?.workflow_id)
                    throw new Error("workflow identity unavailable for decision");
                attached.ledger.recordDecision(attached.runId, attached.generation, {
                    decisionId: decision.id, workflowId: identity.workflow_id, action: decision.action,
                    scope: decision.scope ?? decision.object, digest: decision.digest, shownVersion: displayedVersion,
                    session: decision.session, source: decision.source ?? "trusted-ui",
                    ...(decision.expiresAt !== undefined ? { expiresAt: decision.expiresAt } : {}),
                });
                if (!attached.ledger.consumeDecision(attached.runId, attached.generation, decision.id, {
                    workflowId: identity.workflow_id, action: decision.action, digest: decision.digest,
                    shownVersion: displayedVersion, session: decision.session,
                }))
                    throw new Error("trusted decision could not be consumed or expired");
            }
            const stamp = new Date(now()).toISOString();
            const approveCurrent = () => {
                const doc = parsePlan(s.plan);
                if (doc.status === "draft")
                    s.plan = transitionStatus(s.plan, "approved", stamp);
                else if (doc.status !== "approved")
                    throw new Error(`plan status ${doc.status} cannot be approved`);
                s.approvedDigest = digest(s);
                s.revision = (s.revision ?? 0) + 1;
                delete s.planCompletion;
            };
            const authorize = () => {
                const d = digest(s), v = formatPlanVersion(d);
                s.executionAuthorization = { decisionId: decision.id, digest: d, version: v, session: decision.session, ...(decision.scope ? { scope: decision.scope } : {}), authorizedAt: now() };
            };
            if (decision.action === "approve") {
                approveCurrent();
                delete s.executionAuthorization;
            }
            if (decision.action === "approve_run") {
                approveCurrent();
                authorize();
                if (s.goal)
                    noteGoalContinuation(s, `run:${s.object}:${decision.id}`);
            }
            if (decision.action === "run") {
                authorize();
                if (s.goal)
                    noteGoalContinuation(s, `run:${s.object}:${decision.id}`);
            }
            if (decision.action === "reopen") {
                if (parsePlan(s.plan).status === "done") {
                    s.plan = transitionStatus(appendReopenSection(s.plan, stamp, decision.scope), "approved", stamp);
                }
                else if (parsePlan(s.plan).status === "draft") {
                    s.plan = transitionStatus(s.plan, "approved", stamp);
                }
                else if (parsePlan(s.plan).status !== "approved")
                    throw new Error("plan cannot be reopened");
                delete s.approvedDigest;
                delete s.planCompletion;
                delete s.executionAuthorization;
                s.revision = (s.revision ?? 0) + 1;
            }
            if (decision.action === "pause")
                s.paused = true;
            if (decision.action === "resume") {
                s.paused = false;
                if (s.goal)
                    noteGoalContinuation(s, `resume:${s.object}:${s.generation + 1}`);
            }
            if (decision.action === "stop") {
                s.stopped = true;
                delete s.executionAuthorization;
                if (s.swarm)
                    s.swarm.state = "stopped";
            }
            if (decision.action === "discard") {
                s.stopped = true;
                delete s.executionAuthorization;
                delete s.approvedDigest;
                if (s.swarm)
                    s.swarm.state = "stopped";
                if (s.plan) {
                    const status = parsePlan(s.plan).status;
                    if (status === "draft" || status === "approved")
                        s.plan = transitionStatus(s.plan, "abandoned", stamp);
                }
            }
            if ((before.paused || before.stopped || s.paused || s.stopped || before.goal?.supervisionPaused || s.goal?.supervisionPaused) && s.goal)
                delete s.goal.completionRequested;
            s.consumed.push(decision.id);
            s.generation++;
            if (decision.action === "handoff") {
                const targetSession = decision.targetSession;
                s.session = targetSession;
                delete s.executionAuthorization;
                if (attached)
                    attached.ledger.handoffWorkflow(attached.runId, attached.generation, decision.session, decision.object, JSON.stringify(before), targetSession, JSON.stringify(s));
                else {
                    states.delete(key(decision.session, decision.object));
                    states.set(key(targetSession, decision.object), snapshot(s));
                }
                reconcile(decision.session);
                reconcile(targetSession);
                return snapshot(s);
            }
            persist(before, s);
            reconcile(decision.session);
            return get(decision.session, decision.object);
        },
        tick(session, object, task) {
            const s = get(session, object);
            if (!s.plan || s.paused || s.stopped || s.approvedDigest !== digest(s) || parsePlan(s.plan).status !== "approved")
                throw new Error("plan not approved or changed");
            const before = snapshot(s);
            s.plan = tickTask(s.plan, task, new Date(now()).toISOString());
            if (s.goal)
                noteGoalProgress(s, `plan:${object}:${task}:${s.revision ?? 0}:${s.generation}`, false);
            s.generation++;
            persist(before, s);
            return snapshot(s);
        },
        closeExecution(session, object, mode) {
            const s = get(session, object), ledger = s.swarm;
            if (s.mode !== mode || !ledger || ledger.state === "closed" || ledger.tasks.some(t => t.state !== "accepted") || ledger.ownedChildren.length)
                throw new Error("Execution has unfinished tasks or unconfirmed children");
            const blocked = quiescenceIssue(s, true);
            if (blocked)
                throw new Error(`Execution close refused: object is not quiescent (${blocked})`);
            const before = snapshot(s);
            s.swarm.state = "closed";
            s.generation++;
            persist(before, s);
            return get(session, object);
        },
        recordProgress(session, object, eventId, options = {}) {
            const before = get(session, object);
            if (!before.goal)
                return false;
            const next = snapshot(before);
            if (!noteGoalProgress(next, eventId, options.continuation === true))
                return false;
            next.generation++;
            persist(before, next);
            reconcile(session);
            return true;
        },
        noteContinuation(session, object, eventId) {
            const before = get(session, object);
            if (!before.goal)
                return false;
            const next = snapshot(before);
            if (!noteGoalContinuation(next, eventId))
                return false;
            next.generation++;
            persist(before, next);
            reconcile(session);
            return true;
        },
        goalContinuations(session, object) {
            const goal = get(session, object).goal;
            if (!goal || !goalAuthorized(goal) || goal.completed)
                return [];
            return [...(goal.continuationEvents ?? [])];
        },
        async accept(session, object, evidence, signal) {
            const s = get(session, object);
            if (!s.plan || s.paused || s.stopped || s.approvedDigest !== digest(s) || parsePlan(s.plan).status !== "approved" || !executionAuthorized(s))
                throw new Error("plan not approved or execution not authorized");
            const before = snapshot(s);
            const doc = parsePlan(s.plan);
            const failures = closeCheckFailures(doc, evidence);
            for (const item of evidence)
                if (item.pass && !item.evidence.trim())
                    failures.push(`missing evidence: ${item.criterion}`);
            if (s.swarm) {
                if (s.swarm.state !== "closed")
                    failures.push("Execution layer is not closed");
                if (s.swarm.tasks.some(t => t.state !== "accepted"))
                    failures.push("Execution tasks are not all accepted");
                if (s.swarm.ownedChildren.length)
                    failures.push("Execution has unconfirmed children");
            }
            if (failures.length)
                return { failures, state: snapshot(s) };
            if (signal?.aborted)
                throw new Error("workflow acceptance cancelled");
            let results = [];
            if (doc.checks.length) {
                results = await checkPlan(before, doc.checks, signal);
                if (signal?.aborted)
                    throw new Error("workflow acceptance cancelled");
                if (results.length !== doc.checks.length || results.some(r => !r.pass || !r.evidence?.trim()))
                    failures.push("frozen checks failed or missing evidence");
            }
            checkState(before);
            if (!failures.length) {
                s.plan = transitionStatus(s.plan, "done", new Date().toISOString());
                s.approvedDigest = undefined;
                delete s.executionAuthorization;
                s.planCompletion = { digest: digestPlan(s.plan), evidence: structuredClone(evidence), checks: results };
                if (s.goal)
                    noteGoalProgress(s, `check:plan:${object}:${digestPlan(s.plan)}`, false);
                s.generation++;
                persist(before, s);
            }
            return { failures, state: snapshot(s) };
        },
        requestGoalCompletion(session, object) {
            const s = get(session, object), before = snapshot(s);
            if (!s.goal || !goalAuthorized(s.goal) || s.goal.completed || s.paused || s.stopped || s.goal.supervisionPaused || select(session) !== object)
                throw new Error("active authorized queue head required");
            const current = get(session, object);
            if (current.generation !== before.generation)
                throw new Error("workflow changed; retry completion request");
            s.goal.completionRequested = true;
            delete s.goal.completionFailures;
            s.generation++;
            persist(before, s);
            reconcile(session);
            return get(session, object);
        },
        failGoalCompletion(session, object, error) {
            const s = get(session, object), before = snapshot(s);
            if (!s.goal?.completionRequested)
                return;
            delete s.goal.completionRequested;
            s.goal.completionFailures = [error];
            s.paused = true;
            s.generation++;
            persist(before, s);
            reconcile(session);
        },
        async completeGoal(session, object, signal) {
            const s = get(session, object), before = snapshot(s);
            if (!s.goal || s.goal.completed || s.paused || s.stopped || s.goal.supervisionPaused)
                throw new Error("active goal required");
            if (goalAuthorized(s.goal)) {
                if (s.plan && !verifiedPlanCompletion(s))
                    throw new Error("verified plan completion evidence required");
                if (s.swarm && (s.swarm.state !== "closed" || s.swarm.tasks.some(t => t.state !== "accepted") || s.swarm.ownedChildren.length))
                    throw new Error("execution not verified complete");
                if (s.plan && parsePlan(s.plan).status !== "done")
                    throw new Error("plan not complete");
                if (signal?.aborted)
                    throw new Error("goal completion cancelled");
                const checks = s.goal.checks;
                const results = await checkPlan(before, checks, signal);
                if (signal?.aborted)
                    throw new Error("goal completion cancelled");
                checkState(before);
                if (results.length !== checks.length || results.some(r => !r.pass || !r.evidence?.trim())) {
                    if (s.goal.completionRequested) {
                        delete s.goal.completionRequested;
                        s.goal.completionFailures = ["frozen checks failed or missing evidence"];
                        s.paused = true;
                        s.generation++;
                        persist(before, s);
                        reconcile(session);
                    }
                    return { failures: ["frozen checks failed or missing evidence"], state: snapshot(s) };
                }
                delete s.goal.completionRequested;
                s.goal.completed = true;
                s.goal.completionEvidence = results;
                s.generation++;
                persist(before, s);
                reconcile(session);
                return { failures: [], state: get(session, object) };
            }
            throw new Error("trusted goal approval required");
        },
        dispatch(session, object) {
            const s = get(session, object);
            if (s.paused || s.stopped || (s.plan && !executionAuthorized(s)))
                return [];
            if (s.goal) {
                if (reason(s))
                    return [];
                // Only the executable queue head may receive Goal-supervised work.
                // Resource-short tasks are skipped inside the head without promoting
                // another Goal ahead of it.
                if (select(session) !== object)
                    return [];
            }
            if (!s.swarm)
                return [];
            const ledger = snapshot(s).swarm;
            if (s.mode === "solo")
                ledger.seats = 1;
            if (s.mode === "crew") {
                const pending = ledger.tasks.filter(t => t.state !== "accepted");
                if (!pending.length || !s.wave || pending.some(t => !Number.isInteger(s.wave[t.id])))
                    return [];
                const wave = Math.min(...pending.map(t => s.wave[t.id]));
                for (const t of ledger.tasks)
                    if (t.state === "ready" && s.wave[t.id] !== wave)
                        t.state = "failed";
            }
            // A report frees a seat, but does not prove the writer stopped. Without
            // an authoritative stop receipt, conservatively retain its claims.
            const quarantined = ledger.tasks.filter(t => t.state === "reported" || t.state === "failed");
            return selectSwarmReady(ledger).filter(t => !quarantined.some(q => q.claims.some(a => t.claims.some(b => swarmClaimsConflict(a, b)))));
        },
    };
}
