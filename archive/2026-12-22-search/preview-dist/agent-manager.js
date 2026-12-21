import { logger } from "./logger.js";
/**
 * agent-manager.ts — Tracks agents, background execution, resume support.
 *
 * Background agents are subject to a configurable concurrency limit (default: 3).
 * Excess agents are queued and auto-started as running agents complete.
 * Foreground agents bypass the queue (they block the parent anyway).
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
export const activeAgentStorage = new AsyncLocalStorage();
import { AgentRunnerError, resumeAgent, runAgent } from "./agent-runner.js";
import { searchPrompt } from "./forge/permission-policy.js";
import { getAllTypes, getAgentConfig, getConfig, isValidType } from "./agent-types.js";
import { revalidateRoleSnapshot, resolveRole, RoleResolutionError, } from "./forge/role-resolution.js";
import { canonicalClaimPath } from "./forge/ledger.js";
import { prepareScopedFiles } from "./forge/scoped-files.js";
import { outcomeFromRunnerErrorCode, totalTokens } from "./spend.js";
import { addUsage } from "./usage.js";
import { cleanupWorktree, createWorktree, pruneWorktrees, } from "./worktree.js";
import { desktopServerDisabled } from "./forge/desktop/index.js";
import { isComputerUseEnabled } from "./agent-registry.js";
import { loadSettings } from "./settings.js";
import { findAvailableExact, modelRefOf } from "./model-resolver.js";
import { selectWorkerDesktopTools } from "./forge/desktop/worker-policy.js";
/**
 * Fired-threshold keys per limit family (matching the keys used by
 * `checkBudgetWarning`). When a limit changes, its family's keys are cleared
 * so a later crossing warns again (R3 re-arm).
 */
const AGENT_THRESHOLD_KEYS = ["agents_80", "agents_90"];
const TURN_THRESHOLD_KEYS = ["turns_80", "turns_90"];
/**
 * Prefix of the structured error the session turn-budget gate records on the
 * record before aborting through the parent signal. The completion handler
 * re-labels that abort as a budget cut with this message (R4) — the runner
 * only sees a plain external stop.
 */
const SESSION_TURN_LIMIT_PREFIX = "Session turn limit reached";
function generateCorrelationId() {
    return randomUUID().replace(/-/g, "").slice(0, 8);
}
/** Default max concurrent background agents. */
/** Fresh-install default: keep typical fan-out in the 1–3 agent range. */
const DEFAULT_MAX_CONCURRENT = 3;
export class AgentManager {
    agents = new Map();
    dispatchEnabled = true;
    persistenceRequired = false;
    dispatchGuard;
    spawnPolicy;
    onPersistenceFailure;
    /** Whether the current runtime gate currently permits new dispatch or intervention. */
    isDispatchAllowed() { return this.dispatchDeniedReason() === undefined; }
    /** Whether an agent record belongs to the given session/host context. */
    ownsAgent(id, ctx) {
        const owner = this.agentOwners.get(id);
        if (!owner)
            return false;
        const key = this.ownerKey(ctx);
        return Boolean(key && key === owner);
    }
    /** Fence new work before aborting or tearing down the current runtime. */
    stopDispatch() { this.dispatchEnabled = false; }
    enableDispatch() { this.dispatchEnabled = true; this.drainQueue(); }
    /** Forge mode requires a durable ledger before any spawn/start/resume. */
    setPersistenceRequired(required) { this.persistenceRequired = required; }
    setDispatchGuard(guard) { this.dispatchGuard = guard; }
    setSpawnPolicy(policy) { this.spawnPolicy = policy; }
    setPersistenceFailureHandler(handler) { this.onPersistenceFailure = handler; }
    dispatchDeniedReason() {
        if (!this.dispatchEnabled)
            return "Dispatch is disabled";
        if (this.persistenceRequired && !this.persistence)
            return "durable ledger is unavailable";
        if (this.dispatchGuard) {
            const result = this.dispatchGuard();
            if (result === false)
                return "runtime gate rejected dispatch";
            if (typeof result === "string") {
                if (result)
                    return result;
            }
            else if (result && typeof result === "object" && !result.ok)
                return result.reason ?? "runtime gate rejected dispatch";
        }
        return undefined;
    }
    assertDispatchAllowed() {
        const reason = this.dispatchDeniedReason();
        if (reason)
            throw new Error(`Forge runtime not ready: ${reason}`);
    }
    reportPersistenceFailure(error) {
        try {
            this.onPersistenceFailure?.(error);
        }
        catch { /* degrade callback must not throw */ }
    }
    persistence;
    deliveries = new Map();
    /** Shared background capacity seats held by approved background commands. */
    backgroundCommandSeats = new Map();
    backgroundSeatSeq = 0;
    /**
     * Active durable attempt claims tracked for conflict admission. Entries are
     * pruned when the attempt is confirmed stopped; unresolved observations keep
     * their protection.
     */
    activeAttemptClaims = new Map();
    ownerStopListeners = new Set();
    unconfirmedShellProbe;
    /** Per-record attempt tokens; a resumed/replaced worker ID gets a new token. */
    attemptTokens = new WeakMap();
    attemptTokenSeq = 0;
    /** Retained attempt identity even after completed records are cleaned up. */
    attemptHistory = new Map();
    /** Last observed role authorization state and its monotonic generation. */
    roleAuthObservations = new Map();
    roleAuthEpochs = new Map();
    delivery(toolCallId, toolName, receiptId) {
        const p = this.persistence;
        if (!p || p.ledger.pendingReceipt(p.runId, receiptId) === undefined)
            return undefined;
        const token = crypto.randomUUID();
        this.deliveries.set(toolCallId, { runId: p.runId, receiptId, toolName, token });
        return { forgeReceipt: { token } };
    }
    observeDelivery(message) {
        if (message.role !== "toolResult" || message.isError || !message.toolCallId)
            return;
        const delivery = this.deliveries.get(message.toolCallId);
        const p = this.persistence;
        if (!delivery || !p || p.runId !== delivery.runId || message.toolName !== delivery.toolName || message.details?.forgeReceipt?.token !== delivery.token)
            return;
        p.ledger.ack(delivery.receiptId, delivery.runId);
        this.deliveries.delete(message.toolCallId);
    }
    durable = new Map();
    trackDurableTool(id, activity) {
        const d = this.durable.get(id);
        if (!d)
            return;
        const safe = ["read", "grep", "find", "ls", "write", "edit"].includes(activity.toolName);
        if (!safe)
            d.uncertainty ??= `Unbounded or external tool observed: ${activity.toolName}`;
        if (!activity.toolCallId) {
            d.uncertainty ??= `Tool event lacks call identity: ${activity.toolName}`;
            return;
        }
        if (activity.type === "start") {
            if (d.active.has(activity.toolCallId))
                d.uncertainty ??= "Duplicate tool start event";
            d.active.set(activity.toolCallId, activity.toolName);
        }
        else {
            if (d.active.get(activity.toolCallId) !== activity.toolName)
                d.uncertainty ??= "Unmatched tool end event";
            else
                d.active.delete(activity.toolCallId);
        }
    }
    setPersistence(ledger, runId, generation) {
        this.persistence = { ledger, runId, generation };
    }
    clearPersistence() { this.persistence = undefined; this.deliveries.clear(); }
    /** Inject the foreground shell uncertainty probe (owned by forge/shell/execution). */
    setUnconfirmedShellProbe(probe) {
        this.unconfirmedShellProbe = probe;
    }
    /** Observe explicit/owner cancellation so dependent background commands can stop. */
    onOwnerStopped(listener) {
        this.ownerStopListeners.add(listener);
        return () => this.ownerStopListeners.delete(listener);
    }
    notifyOwnerStopped(ownerId, reason) {
        for (const listener of [...this.ownerStopListeners]) {
            try {
                listener(ownerId, reason);
            }
            catch { /* listeners must not break cancellation */ }
        }
    }
    backgroundOccupancy() {
        return this.runningBackground + this.startingBackground + this.backgroundCommandSeats.size;
    }
    /** Shared live background accounting (agents + approved background commands). */
    getBackgroundCapacity() {
        return {
            active: this.backgroundOccupancy(),
            max: this.maxConcurrent,
            running: this.runningBackground,
            starting: this.startingBackground,
            commands: this.backgroundCommandSeats.size,
        };
    }
    static pathsOverlap(a, b) {
        return a === b
            || a.startsWith(b.endsWith("/") ? b : `${b}/`)
            || b.startsWith(a.endsWith("/") ? a : `${a}/`);
    }
    static pathInside(child, root) {
        return child === root || child.startsWith(root.endsWith("/") ? root : `${root}/`);
    }
    /** Normalize declared claim paths for overlap checks; an invalid path must never bypass protection. */
    static claimPathForOverlap(input) {
        try {
            return canonicalClaimPath(input);
        }
        catch {
            return input.replace(/\\/g, "/").replace(/\/$/, "") || "/";
        }
    }
    newAttemptToken() {
        this.attemptTokenSeq++;
        return `attempt-${this.attemptTokenSeq}-${randomUUID().slice(0, 8)}`;
    }
    assignAttemptToken(record, statusOverride) {
        const prior = this.attemptHistory.get(record.id);
        const token = this.newAttemptToken();
        this.attemptTokens.set(record, token);
        const owner = this.agentOwners.get(record.id);
        this.attemptHistory.set(record.id, {
            token,
            attemptNumber: (prior?.attemptNumber ?? 0) + 1,
            status: statusOverride ?? record.status,
            type: record.type,
            ...(owner ? { ownerKey: owner } : {}),
            ...(record.parentId ? { parentId: record.parentId } : {}),
            ...(record.roleSnapshot?.digest ? { snapshotDigest: record.roleSnapshot.digest } : {}),
            updatedAt: Date.now(),
        });
        return token;
    }
    attemptTokenFor(record) {
        return this.attemptTokens.get(record) ?? this.assignAttemptToken(record);
    }
    rotateAttemptToken(record, statusOverride) {
        return this.assignAttemptToken(record, statusOverride);
    }
    /** Current parent-ID chain for a worker attempt (record or retained history). */
    currentAncestorIds(workerId) {
        const record = this.agents.get(workerId);
        const history = this.attemptHistory.get(workerId);
        let cursor = record?.parentId ?? history?.parentId;
        const result = [];
        const seen = new Set([workerId]);
        while (cursor && !seen.has(cursor)) {
            seen.add(cursor);
            result.push(cursor);
            const parent = this.agents.get(cursor);
            const parentHistory = this.attemptHistory.get(cursor);
            cursor = parent?.parentId ?? parentHistory?.parentId;
        }
        return result;
    }
    syncAttemptHistory(record, statusOverride) {
        const token = this.attemptTokens.get(record);
        if (!token) {
            this.assignAttemptToken(record, statusOverride);
            return;
        }
        const prior = this.attemptHistory.get(record.id);
        // A stale record must never overwrite a newer attempt that reused its ID.
        if (prior && prior.token !== token)
            return;
        const owner = this.agentOwners.get(record.id);
        const preservedStatus = prior && prior.token === token && prior.status === "superseded"
            ? "superseded"
            : undefined;
        this.attemptHistory.set(record.id, {
            token,
            attemptNumber: prior?.attemptNumber ?? 1,
            status: statusOverride ?? preservedStatus ?? record.status,
            type: record.type,
            ...(owner ? { ownerKey: owner } : {}),
            ...(record.parentId ? { parentId: record.parentId } : {}),
            ...(record.roleSnapshot?.digest ? { snapshotDigest: record.roleSnapshot.digest } : {}),
            updatedAt: Date.now(),
        });
    }
    backgroundRoleState(type) {
        try {
            const cfg = getAgentConfig(type);
            if (!cfg)
                return { ok: false, bashAllowed: false, reason: `role "${type}" is unavailable` };
            if (cfg.enabled === false)
                return { ok: false, bashAllowed: false, reason: `role "${type}" is disabled`, configRef: cfg };
            if (this.roleRegistryReady() && !this.roleAvailable(type)) {
                return { ok: false, bashAllowed: false, reason: `role "${type}" is unavailable or disabled`, configRef: cfg };
            }
            const base = getConfig(type);
            const rawTools = cfg.builtinToolNames ?? base.builtinToolNames ?? [];
            const disallowed = new Set(cfg.disallowedTools ?? []);
            const tools = [...new Set(rawTools.filter(name => !disallowed.has(name)))].sort();
            const payload = {
                name: cfg.name,
                enabled: cfg.enabled ?? true,
                tools,
                extensions: cfg.extensions ?? null,
                skills: cfg.skills ?? null,
                model: cfg.model ?? null,
                thinking: cfg.thinking ?? null,
                maxTurns: cfg.maxTurns ?? null,
                isolation: cfg.isolation ?? null,
                promptMode: cfg.promptMode,
                systemPrompt: cfg.systemPrompt ?? "",
            };
            return {
                ok: true,
                fingerprint: createHash("sha256").update(JSON.stringify(payload)).digest("hex"),
                bashAllowed: tools.includes("bash"),
                configRef: cfg,
            };
        }
        catch (error) {
            return { ok: false, bashAllowed: false, reason: `role "${type}" could not be verified: ${error instanceof Error ? error.message : String(error)}` };
        }
    }
    /**
     * Observe role authorization state and advance its generation on any
     * revocation or reconfiguration. Once revoked, restoring the old role
     * configuration does not revive earlier approvals.
     */
    observeRoleAuthorization(type) {
        const current = this.backgroundRoleState(type);
        const prev = this.roleAuthObservations.get(type);
        let epoch = this.roleAuthEpochs.get(type) ?? 0;
        if (prev) {
            const changed = prev.configRef !== current.configRef
                || prev.ok !== current.ok
                || prev.fingerprint !== current.fingerprint
                || prev.bashAllowed !== current.bashAllowed;
            if (changed)
                epoch++;
        }
        this.roleAuthEpochs.set(type, epoch);
        this.roleAuthObservations.set(type, current);
        return { ...current, epoch };
    }
    backgroundAuthDigest(parts) {
        return createHash("sha256").update(JSON.stringify({
            project: parts.project,
            sessionId: parts.sessionId,
            worker: parts.worker ?? null,
            workerType: parts.workerType ?? null,
            workerAttempt: parts.workerAttempt ?? null,
            ancestors: parts.ancestors,
            ancestorAttempts: parts.ancestorAttempts,
            roleFingerprint: parts.roleFingerprint ?? null,
            roleEpoch: parts.roleEpoch ?? null,
            snapshotDigest: parts.snapshotDigest ?? null,
            generation: this.persistence?.generation ?? null,
        })).digest("hex");
    }
    /** Revalidate requester identity, role and Bash permission without reserving anything. */
    inspectBackgroundRequester(ctx, worker) {
        try {
            const denied = this.dispatchDeniedReason();
            if (denied)
                return { ok: false, code: "dispatch", reason: `Forge runtime not ready: ${denied}` };
            const sessionId = ctx?.sessionManager?.getSessionId?.();
            if (typeof sessionId !== "string" || !sessionId.trim()) {
                return { ok: false, code: "identity", reason: "session identity unavailable" };
            }
            if (!ctx || typeof ctx.cwd !== "string" || !ctx.cwd.trim()) {
                return { ok: false, code: "identity", reason: "project directory unavailable" };
            }
            const project = canonicalClaimPath(ctx.cwd);
            let workerType;
            let workerAttempt;
            let ancestors = [];
            let ancestorAttempts = [];
            let roleFingerprint;
            let roleEpoch;
            let snapshotDigest;
            if (worker !== undefined && worker !== null && worker !== "") {
                const record = this.agents.get(worker);
                if (!record)
                    return { ok: false, code: "identity", reason: "worker attempt is unavailable" };
                if (record.status !== "running")
                    return { ok: false, code: "identity", reason: `worker is not running (${record.status})` };
                const owner = this.agentOwners.get(worker);
                const expectedOwner = this.ownerKey(ctx);
                if (!expectedOwner || !owner || owner !== expectedOwner) {
                    return { ok: false, code: "identity", reason: "worker ownership changed" };
                }
                const role = this.observeRoleAuthorization(record.type);
                if (!role.ok)
                    return { ok: false, code: "role", reason: role.reason ?? `role "${record.type}" is unavailable` };
                if (!role.bashAllowed)
                    return { ok: false, code: "permission", reason: `role "${record.type}" is not allowed to run Bash` };
                const snapshot = record.roleSnapshot;
                if (snapshot) {
                    if (snapshot.enabled === false)
                        return { ok: false, code: "role", reason: `role "${record.type}" is disabled in its captured snapshot` };
                    if (snapshot.tools && snapshot.tools.length > 0 && !snapshot.tools.includes("bash")) {
                        return { ok: false, code: "permission", reason: `role "${record.type}" snapshot does not allow Bash` };
                    }
                    if (snapshot.deniedTools?.includes("bash")) {
                        return { ok: false, code: "permission", reason: `role "${record.type}" snapshot denies Bash` };
                    }
                    snapshotDigest = snapshot.digest;
                }
                workerType = record.type;
                workerAttempt = this.attemptTokenFor(record);
                roleFingerprint = role.fingerprint;
                roleEpoch = role.epoch;
                let cursor = record.parentId;
                const seen = new Set([record.id]);
                while (cursor && !seen.has(cursor)) {
                    seen.add(cursor);
                    const parentRecord = this.agents.get(cursor);
                    const parentHistory = this.attemptHistory.get(cursor);
                    const parentToken = parentRecord ? this.attemptTokenFor(parentRecord) : parentHistory?.token;
                    if (!parentToken) {
                        return { ok: false, code: "identity", reason: `parent attempt identity unavailable (${cursor})` };
                    }
                    ancestors.push(cursor);
                    ancestorAttempts.push(parentToken);
                    cursor = parentRecord?.parentId ?? parentHistory?.parentId;
                }
            }
            const authDigest = this.backgroundAuthDigest({
                project,
                sessionId,
                worker,
                workerType,
                workerAttempt,
                ancestors,
                ancestorAttempts,
                roleFingerprint,
                roleEpoch,
                snapshotDigest,
            });
            return {
                ok: true,
                value: {
                    sessionId,
                    project,
                    ...(worker ? { worker } : {}),
                    ...(workerType ? { workerType } : {}),
                    ...(workerAttempt ? { workerAttempt } : {}),
                    ...(ancestorAttempts.length ? { ancestorAttempts } : {}),
                    ...(roleEpoch !== undefined ? { roleEpoch } : {}),
                    ancestors,
                    ...(roleFingerprint ? { roleFingerprint } : {}),
                    authDigest,
                },
            };
        }
        catch (error) {
            return { ok: false, code: "identity", reason: `requester identity could not be verified: ${error instanceof Error ? error.message : String(error)}` };
        }
    }
    backgroundConflict(cwdCanonical, requesterWorker) {
        for (const [dispatchId, entry] of [...this.activeAttemptClaims]) {
            // The requesting attempt's own claims are the scope it already owns; it
            // may start a build there. Conflicts with any other active attempt stay.
            if (requesterWorker && dispatchId === requesterWorker)
                continue;
            let stopped = 0;
            try {
                stopped = Number(entry.ledger.getAttempt(dispatchId).stopped ?? 0);
            }
            catch {
                stopped = 0;
            }
            if (stopped === 1) {
                this.activeAttemptClaims.delete(dispatchId);
                continue;
            }
            const otherWrites = entry.claims.filter(c => c.mode !== "read");
            if (otherWrites.some(c => AgentManager.pathsOverlap(cwdCanonical, AgentManager.claimPathForOverlap(c.path)))) {
                return `resource conflict with active attempt ${dispatchId}`;
            }
            // Unknown-write automatic tasks protect their whole workspace root;
            // overlap (parent/child), not string equality, decides the conflict.
            if (entry.unknownWrite && entry.autoTask && entry.scopeRoot && AgentManager.pathsOverlap(cwdCanonical, entry.scopeRoot)) {
                return `resource conflict with active automatic task ${dispatchId}`;
            }
        }
        return undefined;
    }
    /** Reverse admission: later protected/automatic claims must see running background commands. */
    backgroundConflictForReservation(claims, scopeRoot, unknownWrite, autoTask) {
        const newWrites = claims.filter(c => c.mode !== "read");
        if (newWrites.length === 0 && !(unknownWrite && autoTask))
            return undefined;
        const scopeCanonical = scopeRoot ? AgentManager.claimPathForOverlap(scopeRoot) : undefined;
        for (const [seatId, seat] of [...this.backgroundCommandSeats]) {
            if (!seat.cwd)
                continue;
            if (newWrites.some(c => AgentManager.pathsOverlap(AgentManager.claimPathForOverlap(c.path), seat.cwd))) {
                return `resource conflict with background command ${seatId}`;
            }
            // Unknown-write automatic tasks must not overlap an approved background
            // command's workspace (parent/child), not just an exact match.
            if (unknownWrite && autoTask && scopeCanonical && AgentManager.pathsOverlap(scopeCanonical, seat.cwd)) {
                return `resource conflict with background command ${seatId}`;
            }
        }
        return undefined;
    }
    /**
     * Atomically revalidate requester, capacity, foreground uncertainty and
     * existing claims, then reserve one shared background command seat.
     */
    admitBackgroundCommand(input) {
        const inspect = this.inspectBackgroundRequester(input.ctx, input.worker);
        if (!inspect.ok)
            return inspect;
        const requester = inspect.value;
        let cwdCanonical;
        try {
            cwdCanonical = canonicalClaimPath(input.cwd);
        }
        catch (error) {
            return { ok: false, code: "identity", reason: `background cwd is invalid: ${error instanceof Error ? error.message : String(error)}` };
        }
        // Protected marks placed under this project must match the requester's
        // project; an isolated worker may also build inside its own worktree.
        let cwdAllowed = AgentManager.pathInside(cwdCanonical, requester.project);
        if (!cwdAllowed && input.worker) {
            const worktree = this.agents.get(input.worker)?.worktree?.path;
            if (worktree) {
                try {
                    const worktreeCanonical = canonicalClaimPath(worktree);
                    cwdAllowed = AgentManager.pathInside(cwdCanonical, worktreeCanonical);
                }
                catch { /* invalid worktree path cannot authorize a cwd */ }
            }
        }
        if (!cwdAllowed) {
            return { ok: false, code: "identity", reason: "background cwd is outside the owning project" };
        }
        if (this.backgroundOccupancy() >= this.maxConcurrent) {
            return {
                ok: false,
                code: "capacity",
                reason: `capacity limit reached (${this.backgroundOccupancy()}/${this.maxConcurrent} active)`,
            };
        }
        try {
            if (this.unconfirmedShellProbe?.(input.cwd)) {
                return { ok: false, code: "unconfirmed", reason: "an unconfirmed foreground shell may still be writing in this workspace" };
            }
        }
        catch {
            return { ok: false, code: "unconfirmed", reason: "foreground shell state could not be verified" };
        }
        const conflict = this.backgroundConflict(cwdCanonical, input.worker);
        if (conflict)
            return { ok: false, code: "conflict", reason: conflict };
        const seatId = `bg-seat-${++this.backgroundSeatSeq}`;
        this.backgroundCommandSeats.set(seatId, {
            requestId: input.requestId,
            ...(input.worker ? { worker: input.worker } : {}),
            cwd: cwdCanonical,
        });
        let released = false;
        const release = () => {
            if (released)
                return false;
            released = true;
            const removed = this.backgroundCommandSeats.delete(seatId);
            if (removed)
                this.drainQueue();
            return removed;
        };
        return { ok: true, seatId, requester, release };
    }
    /** Revalidate a background command's owner/role/attempt authorization after approval. */
    validateBackgroundAuthorization(input) {
        try {
            const denied = this.dispatchDeniedReason();
            if (denied)
                return { ok: false, code: "dispatch", reason: `Forge runtime not ready: ${denied}` };
            const sessionId = input.ctx?.sessionManager?.getSessionId?.();
            if (typeof sessionId !== "string" || sessionId !== input.sessionId) {
                return { ok: false, code: "identity", reason: "owning session changed or is unavailable" };
            }
            if (typeof input.ctx?.cwd !== "string" || !input.ctx.cwd.trim()) {
                return { ok: false, code: "identity", reason: "project directory is unavailable" };
            }
            const project = canonicalClaimPath(input.ctx.cwd);
            if (project !== input.project) {
                return { ok: false, code: "identity", reason: "project directory changed" };
            }
            if (input.worker) {
                const record = this.agents.get(input.worker);
                const history = this.attemptHistory.get(input.worker);
                if (!record && !history) {
                    return { ok: false, code: "revoked", reason: "worker attempt is no longer available" };
                }
                const currentToken = record ? this.attemptTokenFor(record) : history.token;
                const currentHistory = this.attemptHistory.get(input.worker) ?? history;
                const attemptNumber = currentHistory?.token === currentToken
                    ? currentHistory.attemptNumber
                    : (currentHistory?.attemptNumber ?? 1);
                const status = (currentHistory?.token === currentToken ? currentHistory.status : undefined)
                    ?? record?.status
                    ?? history?.status
                    ?? "unknown";
                if (input.workerAttempt !== undefined) {
                    if (input.workerAttempt !== currentToken) {
                        return { ok: false, code: "revoked", reason: "worker attempt changed after approval" };
                    }
                }
                else if (attemptNumber > 1) {
                    return { ok: false, code: "revoked", reason: "worker attempt identity is missing after the worker was resumed or replaced" };
                }
                if (["stopped", "aborted", "error", "superseded"].includes(status)) {
                    return { ok: false, code: "revoked", reason: `worker is ${status}` };
                }
                if (input.requireActive && status !== "running") {
                    return { ok: false, code: "revoked", reason: `worker attempt is no longer running (${status})` };
                }
                const expectedOwner = this.ownerKey(input.ctx);
                if (record) {
                    const owner = this.agentOwners.get(input.worker);
                    if (owner && expectedOwner && owner !== expectedOwner) {
                        return { ok: false, code: "revoked", reason: "worker ownership changed" };
                    }
                }
                else if (history?.ownerKey && expectedOwner && history.ownerKey !== expectedOwner) {
                    return { ok: false, code: "revoked", reason: "worker ownership changed" };
                }
                const effectiveType = input.workerType ?? record?.type ?? history?.type;
                let liveRole;
                if (effectiveType) {
                    liveRole = this.observeRoleAuthorization(effectiveType);
                    if (!liveRole.ok) {
                        return { ok: false, code: "revoked", reason: liveRole.reason ?? `role "${effectiveType}" is unavailable or disabled` };
                    }
                    if (!liveRole.bashAllowed) {
                        return { ok: false, code: "revoked", reason: `role "${effectiveType}" is no longer allowed to run Bash` };
                    }
                    if (input.roleFingerprint && liveRole.fingerprint !== input.roleFingerprint) {
                        return { ok: false, code: "revoked", reason: `role "${effectiveType}" changed after approval` };
                    }
                    if (input.roleEpoch !== undefined) {
                        if (input.roleEpoch !== liveRole.epoch) {
                            return { ok: false, code: "revoked", reason: "authorization generation changed after approval" };
                        }
                    }
                    else if (liveRole.epoch > 0) {
                        return { ok: false, code: "revoked", reason: "authorization was revoked or changed after approval" };
                    }
                }
                const ancestors = input.ancestors ?? [];
                const expectedAncestors = this.currentAncestorIds(input.worker);
                if (expectedAncestors.length !== ancestors.length
                    || expectedAncestors.some((id, index) => id !== ancestors[index])) {
                    return { ok: false, code: "revoked", reason: "worker ancestry changed after approval" };
                }
                const ancestorTokens = [];
                for (let i = 0; i < ancestors.length; i++) {
                    const ancestorId = ancestors[i];
                    const parent = this.agents.get(ancestorId);
                    const parentHistory = this.attemptHistory.get(ancestorId);
                    const capturedToken = input.ancestorAttempts?.[i];
                    if (!parent && !parentHistory) {
                        return { ok: false, code: "revoked", reason: `parent attempt ${ancestorId} is no longer available` };
                    }
                    const parentToken = parent ? this.attemptTokenFor(parent) : parentHistory.token;
                    const currentParentHistory = this.attemptHistory.get(ancestorId) ?? parentHistory;
                    const parentAttemptNumber = currentParentHistory?.token === parentToken
                        ? currentParentHistory.attemptNumber
                        : (currentParentHistory?.attemptNumber ?? 1);
                    if (capturedToken !== undefined) {
                        if (capturedToken !== parentToken) {
                            return { ok: false, code: "revoked", reason: `parent attempt ${ancestorId} changed after approval` };
                        }
                    }
                    else if (parentAttemptNumber > 1) {
                        return { ok: false, code: "revoked", reason: `parent attempt ${ancestorId} identity is missing after reuse` };
                    }
                    const parentStatus = parent?.status ?? parentHistory?.status ?? "unknown";
                    if (["stopped", "aborted", "error", "superseded"].includes(parentStatus)) {
                        return { ok: false, code: "revoked", reason: `parent attempt ${ancestorId} is ${parentStatus}` };
                    }
                    ancestorTokens.push(parentToken);
                }
                if (input.authDigest) {
                    const digest = this.backgroundAuthDigest({
                        project,
                        sessionId,
                        worker: input.worker,
                        workerType: effectiveType,
                        workerAttempt: currentToken,
                        ancestors,
                        ancestorAttempts: ancestorTokens,
                        roleFingerprint: liveRole?.fingerprint,
                        roleEpoch: liveRole?.epoch,
                        snapshotDigest: record?.roleSnapshot?.digest ?? history?.snapshotDigest,
                    });
                    if (digest !== input.authDigest) {
                        return { ok: false, code: "revoked", reason: "approval binding changed after approval" };
                    }
                }
            }
            else if (input.authDigest) {
                const digest = this.backgroundAuthDigest({
                    project,
                    sessionId,
                    ancestors: [],
                    ancestorAttempts: [],
                });
                if (digest !== input.authDigest) {
                    return { ok: false, code: "revoked", reason: "approval binding changed after approval" };
                }
            }
            return { ok: true };
        }
        catch (error) {
            return { ok: false, code: "identity", reason: `authorization could not be verified: ${error instanceof Error ? error.message : String(error)}` };
        }
    }
    recoveredResult(id) {
        return this.persistence?.ledger.pendingReceipt(this.persistence.runId, id);
    }
    acknowledgeRecovered(id) {
        if (this.persistence)
            this.persistence.ledger.ack(id, this.persistence.runId);
    }
    acknowledgeResult(id) {
        const d = this.durable.get(id);
        if (d)
            d.ledger.ack(id, d.runId);
    }
    finishDurable(record) {
        const d = this.durable.get(record.id);
        if (!d)
            return;
        try {
            if (!d.started) {
                const state = d.ledger.getAttempt(record.id).state;
                if (state === "not-started")
                    return;
                d.ledger.notStarted(record.id, d.generation);
                return;
            }
            d.ledger.recordResult(record.id, d.generation, d.childId, record.id, JSON.stringify({ id: record.id, type: record.type, description: record.description, status: record.status, result: record.result, error: record.error, outcome: record.outcome, outcomeReason: record.outcomeReason, background: d.background }));
            // A worker cannot be declared cleanly stopped while a foreground shell
            // in its workspace still has an unverified stop (spec: 未知停写保留保护).
            let shellUnconfirmed = false;
            const workspace = record.worktree?.path ?? this.agentContexts.get(record.id)?.ctx?.cwd;
            if (workspace) {
                try {
                    shellUnconfirmed = this.unconfirmedShellProbe?.(workspace) === true;
                }
                catch {
                    shellUnconfirmed = true;
                }
            }
            const reason = !d.resolved
                ? "Runner did not resolve normally"
                : record.abortController?.signal.aborted || record.status === "aborted" || record.status === "stopped"
                    ? "Worker was cancelled or interrupted"
                    : shellUnconfirmed
                        ? "Foreground shell stop could not be confirmed in the worker workspace"
                        : d.uncertainty ?? (d.active.size ? `Tool calls still active: ${[...d.active.keys()].join(", ")}` : undefined);
            if (reason)
                d.ledger.retainForObservation(record.id, reason);
            else {
                d.ledger.confirmStopped(record.id, "Runner resolved without cancellation; all observed ordinary file tool calls ended and no external tool was observed");
                this.activeAttemptClaims.delete(record.id);
            }
        }
        catch (error) {
            // Persistence failure must never look like a normal completion. Retain
            // the durable attempt for reconciliation and degrade the runtime.
            this.reportPersistenceFailure(error);
            throw error;
        }
    }
    cleanupInterval;
    onComplete;
    onStart;
    onCompact;
    maxConcurrent;
    sessionLimits = {};
    sessionUsage = { spawnedAgents: 0, totalTurns: 0 };
    lastTurnCounts = new Map();
    /**
     * Once-per-threshold guards so budget warnings fire a single time each.
     * Cleared per threshold family when its limit changes (R3 re-arm) and in
     * full by `resetSessionUsage`.
     */
    firedBudgetThresholds = new Set();
    /** Per-agent token cap for spend warnings (0 = off). */
    perAgentTokenLimit = 0;
    sessionMaxSpawns = 0;
    sessionMaxTurns = 0;
    hooks;
    onBudgetWarning;
    /** Queue of background agents waiting to start. */
    queue = [];
    /** Number of currently running background agents. */
    runningBackground = 0;
    /** Background starts that have reserved capacity but haven't reached running yet. */
    startingBackground = 0;
    /** Queued request intents that exist before any attempt/reservation is made. */
    queuedRequests = new Map();
    /** Host context needed to resume a durable attempt after its original spawn returned. */
    agentContexts = new Map();
    agentOwners = new Map();
    messaging;
    desktopController;
    desktopGetSessionMode;
    activeDesktopRuns = new Map();
    desktopConfirmQueues = new Map();
    /** Attach the shared desktop controller and optional host mode lookup. */
    setDesktopController(controller, options = {}) {
        this.desktopController = controller;
        this.desktopGetSessionMode = options.getSessionMode;
    }
    /** Release a worker's desktop driver session without touching siblings or main. */
    releaseWorkerDesktop(id) {
        const run = this.activeDesktopRuns.get(id);
        if (!run)
            return;
        this.activeDesktopRuns.delete(id);
        run.released = true;
        try {
            this.desktopController?.releaseDriverSession(run.driverSessionId);
        }
        catch { /* best-effort */ }
    }
    mainContextFor(record, fallback) {
        let current = record;
        const visited = new Set();
        while (current?.parentId && !visited.has(current.id)) {
            visited.add(current.id);
            const parentCtx = this.agentContexts.get(current.parentId)?.ctx;
            if (parentCtx)
                return parentCtx;
            current = this.agents.get(current.parentId);
        }
        return fallback;
    }
    workerDesktopEligibility(record, run, fallback) {
        try {
            if (!this.desktopController)
                return { ok: false, reason: "desktop controller unavailable" };
            if (!run || run.released || this.activeDesktopRuns.get(record.id) !== run)
                return { ok: false, reason: "Worker desktop run is no longer active" };
            if (this.agents.get(record.id) !== record)
                return { ok: false, reason: "Worker is no longer tracked" };
            if (record.status !== "running")
                return { ok: false, reason: "Worker is not running" };
            if (this.agentOwners.get(record.id) !== run.ownerKey)
                return { ok: false, reason: "Worker ownership changed" };
            const stored = this.agentContexts.get(record.id);
            if (!stored || stored.ctx !== run.spawnCtx)
                return { ok: false, reason: "Worker host context is unavailable" };
            const denied = this.dispatchDeniedReason();
            if (denied)
                return { ok: false, reason: `Forge runtime not ready: ${denied}` };
            if (!isComputerUseEnabled())
                return { ok: false, reason: "computer use is disabled in settings; enable it in /agents -> Settings -> Computer use" };
            const main = run.mainCtx;
            if (!main)
                return { ok: false, reason: "owning main session is unavailable" };
            let mainSessionId = "";
            try {
                mainSessionId = main.sessionManager.getSessionId();
            }
            catch { /* fail closed */ }
            if (!run.mainSessionId || mainSessionId !== run.mainSessionId)
                return { ok: false, reason: "owning main session changed" };
            if (this.ownerKey(main) !== run.mainOwnerKey)
                return { ok: false, reason: "owning main session ownership changed" };
            const mode = this.desktopGetSessionMode?.(mainSessionId);
            if (mode === "plan" || mode === "corrupt")
                return { ok: false, reason: `desktop is not allowed while the session mode is ${mode}` };
            const freshConfig = typeof getAgentConfig === "function" ? getAgentConfig(record.type) : undefined;
            if (!freshConfig || freshConfig.enabled === false)
                return { ok: false, reason: `role "${record.type}" is unavailable` };
            if (record.roleSnapshot?.computerUse === false)
                return { ok: false, reason: `role "${record.type}" disables desktop tools` };
            const parent = record.parentId ? this.agents.get(record.parentId) : undefined;
            const parentConfig = parent && typeof getAgentConfig === "function" ? getAgentConfig(parent.type) : undefined;
            if (parentConfig?.enabled === false || parentConfig?.computerUse === false)
                return { ok: false, reason: "parent role forbids desktop tools" };
            const disallowed = [
                ...(freshConfig.disallowedTools ?? []),
                ...(parentConfig?.disallowedTools ?? []),
            ];
            const tools = selectWorkerDesktopTools({
                computerUse: freshConfig.computerUse !== false,
                toolNames: fallback.toolNames,
                toolsSpecified: fallback.toolsSpecified,
                disallowedTools: disallowed,
                isReadOnly: fallback.isReadOnly,
                scopedFiles: fallback.scopedFiles,
            }).filter((name) => (!desktopServerDisabled() && isComputerUseEnabled()) || name === "computer_status");
            if (!tools.includes("computer"))
                return { ok: false, reason: `role "${record.type}" or its tool restrictions do not allow computer use` };
            return { ok: true, tools };
        }
        catch {
            return { ok: false, reason: "Worker desktop eligibility could not be verified" };
        }
    }
    createWorkerDesktopTools(id, record, ctx, input) {
        const controller = this.desktopController;
        if (!controller || input.agentId !== id)
            return undefined;
        if (this.agents.get(id) !== record || record.status !== "running")
            return undefined;
        const freshConfig = typeof getAgentConfig === "function" ? getAgentConfig(input.type) : undefined;
        if (!freshConfig || freshConfig.enabled === false)
            return undefined;
        if (input.agentConfig?.computerUse === false || freshConfig.computerUse === false || record.roleSnapshot?.computerUse === false)
            return undefined;
        const parent = record.parentId ? this.agents.get(record.parentId) : undefined;
        const parentConfig = parent && typeof getAgentConfig === "function" ? getAgentConfig(parent.type) : undefined;
        if (parentConfig?.enabled === false || parentConfig?.computerUse === false)
            return undefined;
        const disallowed = [
            ...(input.agentConfig?.disallowedTools ?? []),
            ...(freshConfig.disallowedTools ?? []),
            ...(parentConfig?.disallowedTools ?? []),
        ];
        const selected = selectWorkerDesktopTools({
            computerUse: true,
            toolNames: input.toolNames,
            toolsSpecified: input.toolsSpecified,
            disallowedTools: disallowed,
            isReadOnly: input.isReadOnly,
            scopedFiles: input.scopedFiles,
        }).filter((name) => (!desktopServerDisabled() && isComputerUseEnabled()) || name === "computer_status");
        if (selected.length === 0)
            return undefined;
        const mainCtx = this.mainContextFor(record, ctx);
        const mode = this.desktopGetSessionMode?.(mainCtx.sessionManager?.getSessionId?.() ?? "");
        if (mode === "plan" || mode === "corrupt")
            return undefined;
        let mainSessionId = "";
        try {
            mainSessionId = mainCtx.sessionManager.getSessionId();
        }
        catch {
            return undefined;
        }
        if (!mainSessionId)
            return undefined;
        const ownerKey = this.ownerKey(ctx);
        if (!ownerKey)
            return undefined;
        const mainOwnerKey = this.ownerKey(mainCtx);
        if (!mainOwnerKey)
            return undefined;
        const token = randomUUID().slice(0, 8);
        const driverSessionId = `worker:${mainSessionId}:${id}:${token}`;
        const run = {
            token,
            driverSessionId,
            mainSessionId,
            spawnCtx: ctx,
            mainCtx,
            ownerKey,
            mainOwnerKey,
            label: `worker ${input.type} #${id.slice(0, 8)}`,
            toolInput: {
                agentId: id,
                type: input.type,
                toolNames: [...input.toolNames],
                isReadOnly: input.isReadOnly,
                toolsSpecified: input.toolsSpecified,
                scopedFiles: input.scopedFiles,
            },
            released: false,
        };
        const binding = {
            kind: "worker",
            mainSessionId,
            driverSessionId,
            root: typeof mainCtx.cwd === "string" ? mainCtx.cwd : undefined,
            label: run.label,
            checkEligible: () => {
                const result = this.workerDesktopEligibility(record, run, run.toolInput);
                return result.ok ? { ok: true } : { ok: false, reason: result.reason };
            },
            confirm: (request) => this.confirmWorkerDesktop(record, run, request),
        };
        let toolSet;
        try {
            toolSet = controller.createToolsForBinding(binding);
        }
        catch {
            return undefined;
        }
        this.activeDesktopRuns.set(id, run);
        const result = [];
        if (selected.includes("computer"))
            result.push({ name: "computer", tool: toolSet.computer });
        if (selected.includes("computer_status"))
            result.push({ name: "computer_status", tool: toolSet.computer_status });
        return result.length > 0 ? result : undefined;
    }
    serializeDesktopConfirm(ownerKey, task) {
        const previous = this.desktopConfirmQueues.get(ownerKey) ?? Promise.resolve();
        let release;
        const gate = new Promise((resolveGate) => { release = resolveGate; });
        const queued = previous.catch(() => { }).then(() => gate);
        this.desktopConfirmQueues.set(ownerKey, queued);
        return (async () => {
            await previous.catch(() => { });
            try {
                return await task();
            }
            finally {
                release();
                if (this.desktopConfirmQueues.get(ownerKey) === queued)
                    this.desktopConfirmQueues.delete(ownerKey);
            }
        })();
    }
    async confirmWorkerDesktop(record, run, request) {
        const main = run.mainCtx;
        const initial = this.workerDesktopEligibility(record, run, run.toolInput);
        if (!initial.ok)
            return false;
        const deadline = Date.now() + Math.max(1, request.timeoutMs);
        const cancellation = new AbortController();
        const forwardAbort = (source) => {
            if (!source)
                return () => { };
            if (source.aborted) {
                cancellation.abort();
                return () => { };
            }
            const onAbort = () => cancellation.abort();
            source.addEventListener("abort", onAbort, { once: true });
            return () => source.removeEventListener("abort", onAbort);
        };
        const detachRequest = forwardAbort(request.signal);
        const detachRecord = forwardAbort(record.abortController?.signal);
        const signal = cancellation.signal;
        const race = (promise, fallback) => new Promise((resolveRace) => {
            if (signal.aborted || Date.now() >= deadline) {
                resolveRace(fallback);
                return;
            }
            let settled = false;
            const done = (value) => { if (settled)
                return; settled = true; clearTimeout(timer); signal.removeEventListener("abort", onAbort); resolveRace(value); };
            const onAbort = () => done(fallback);
            const timer = setTimeout(() => done(fallback), Math.max(1, deadline - Date.now()));
            timer.unref?.();
            signal.addEventListener("abort", onAbort, { once: true });
            promise.then((value) => done(value), () => done(fallback));
        });
        const task = async () => {
            if (signal.aborted || Date.now() >= deadline)
                return false;
            const eligible = this.workerDesktopEligibility(record, run, run.toolInput);
            if (!eligible.ok)
                return false;
            try {
                if (main.hasUI !== true || typeof main.ui?.confirm !== "function")
                    return false;
                const remaining = Math.max(1, deadline - Date.now());
                const pending = main.ui.confirm(request.title, request.detail, { timeout: remaining, signal });
                const approved = await race(Promise.resolve(pending), false);
                if (!approved || signal.aborted || Date.now() > deadline)
                    return false;
                return this.workerDesktopEligibility(record, run, run.toolInput).ok;
            }
            catch {
                return false;
            }
        };
        try {
            return await race(this.serializeDesktopConfirm(run.mainOwnerKey, task), false);
        }
        finally {
            detachRequest();
            detachRecord();
        }
    }
    /** Attach or detach the session-scoped coordinator messaging router. */
    setMessaging(messaging) { this.messaging = messaging; }
    /** Stable owner identity: canonical project + host session id when present. Missing owners deny. */
    ownerKey(ctx) {
        if (!ctx || typeof ctx.cwd !== "string")
            return undefined;
        let project;
        try {
            project = canonicalClaimPath(ctx.cwd);
        }
        catch {
            return undefined;
        }
        const sid = ctx.sessionManager?.getSessionId?.();
        return `${project}|${typeof sid === "string" ? sid : ""}`;
    }
    /**
     * Spawn-time completion gates. Every record gets one promise before `spawn()`
     * returns; start/abort/startup-failure paths settle it exactly once.
     */
    completionGates = new Map();
    /** Cleanup TTL: completed agents older than this are pruned periodically. */
    cleanupTtlMs;
    constructor(onComplete, maxConcurrent = DEFAULT_MAX_CONCURRENT, onStart, onCompact, 
    /**
     * Cleanup TTL in milliseconds: completed/stopped/errored agents older than
     * this are pruned from memory during periodic cleanup cycles.
     * Default: 60 seconds (down from 120s to reduce memory pressure during long sessions).
     */
    cleanupTtlMs = 60_000) {
        this.onComplete = onComplete;
        this.onStart = onStart;
        this.onCompact = onCompact;
        this.maxConcurrent = maxConcurrent;
        this.cleanupTtlMs = cleanupTtlMs;
        const CLEANUP_INTERVAL_MS = 30_000;
        this.cleanupInterval = setInterval(() => this.cleanup(), CLEANUP_INTERVAL_MS);
        this.cleanupInterval.unref();
    }
    /**
     * Set a new cleanup TTL. Completed/stopped/errored agents older than this
     * value will be pruned on the next periodic cleanup cycle.
     */
    setCleanupTtl(ms) {
        this.cleanupTtlMs = Math.max(10_000, ms);
    }
    /** Get the current cleanup TTL in milliseconds. */
    getCleanupTtl() {
        return this.cleanupTtlMs;
    }
    /** Update the max concurrent background agents limit. */
    setMaxConcurrent(n) {
        this.maxConcurrent = Math.max(1, n);
        // Start queued agents if the new limit allows
        this.drainQueue();
    }
    getMaxConcurrent() {
        return this.maxConcurrent;
    }
    setSessionLimits(limits) {
        const agents = limits.maxAgentsPerSession;
        const turns = limits.maxTotalTurnsPerSession;
        this.setSessionMaxSpawns(agents !== undefined && Number.isInteger(agents) && agents > 0 ? agents : 0);
        this.setSessionMaxTurns(turns !== undefined && Number.isInteger(turns) && turns > 0 ? turns : 0);
    }
    getSessionLimits() {
        return { ...this.sessionLimits };
    }
    setSessionMaxSpawns(n) {
        const normalized = Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0;
        if (normalized !== this.sessionMaxSpawns) {
            // R3 re-arm: a changed agent limit re-arms the agent-budget thresholds
            // so a later crossing warns again. Only the agent keys are cleared —
            // the turn threshold stays fired unless the turn limit changes too.
            this.reArmBudgetThresholds(AGENT_THRESHOLD_KEYS);
        }
        this.sessionMaxSpawns = normalized;
        this.sessionLimits.maxAgentsPerSession = normalized > 0 ? normalized : undefined;
    }
    getSessionMaxSpawns() {
        return this.sessionMaxSpawns;
    }
    setSessionMaxTurns(n) {
        const normalized = Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0;
        if (normalized !== this.sessionMaxTurns) {
            // R3 re-arm: mirror of setSessionMaxSpawns for the turn thresholds.
            this.reArmBudgetThresholds(TURN_THRESHOLD_KEYS);
        }
        this.sessionMaxTurns = normalized;
        this.sessionLimits.maxTotalTurnsPerSession = normalized > 0 ? normalized : undefined;
    }
    getSessionMaxTurns() {
        return this.sessionMaxTurns;
    }
    /**
     * Clear the fired state for the given threshold keys so crossing that
     * percentage again warns again (R3). Clearing only fires later — when a
     * check observes a crossing — so a raise never warns by itself.
     */
    reArmBudgetThresholds(keys) {
        for (const key of keys)
            this.firedBudgetThresholds.delete(key);
    }
    getSessionUsage() {
        return { ...this.sessionUsage };
    }
    resetSessionUsage() {
        this.sessionUsage = { spawnedAgents: 0, totalTurns: 0 };
        this.lastTurnCounts.clear();
        this.firedBudgetThresholds.clear();
    }
    setBudgetWarningHandler(handler) {
        this.onBudgetWarning = handler;
    }
    /** Set the per-agent token cap that arms spend warnings (0 = off). */
    setPerAgentTokenLimit(tokens) {
        this.perAgentTokenLimit = Math.max(0, Math.floor(tokens));
    }
    getPerAgentTokenLimit() {
        return this.perAgentTokenLimit;
    }
    /** Get the ID of the agent executing in this async context. */
    getActiveAgentId() {
        return activeAgentStorage.getStore();
    }
    createCompletionGate(id) {
        const gate = {
            promise: undefined,
            resolve: () => { },
            reject: () => { },
            settled: false,
        };
        gate.promise = new Promise((resolve, reject) => {
            gate.resolve = (value) => {
                if (gate.settled)
                    return;
                gate.settled = true;
                this.completionGates.delete(id);
                resolve(value);
            };
            gate.reject = (reason) => {
                if (gate.settled)
                    return;
                gate.settled = true;
                this.completionGates.delete(id);
                reject(reason);
            };
        });
        // Callers may spawn-and-forget (or only inspect listAgents). Attach a
        // rejection handler so startup failures do not become unhandledRejections
        // while still rejecting for any later awaiter of record.promise.
        void gate.promise.catch(() => { });
        this.completionGates.set(id, gate);
        return gate.promise;
    }
    resolveCompletion(id, value) {
        this.completionGates.get(id)?.resolve(value);
    }
    rejectCompletion(id, reason) {
        this.completionGates.get(id)?.reject(reason);
    }
    /**
     * Spawn an agent and return its ID immediately (for background use).
     * If the concurrency limit is reached, the agent is queued.
     * Every returned record exposes a stable completion promise immediately.
     */
    /** Whether the trusted role registry has been initialized (empty in isolated unit harnesses). */
    roleRegistryReady() {
        try {
            return typeof getAllTypes === "function" && getAllTypes().length > 0;
        }
        catch {
            return false;
        }
    }
    /** Validate role availability without breaking legacy harnesses that stub the registry. */
    roleAvailable(type) {
        try {
            if (typeof isValidType === "function")
                return isValidType(type);
            return true;
        }
        catch {
            return true;
        }
    }
    /** Build the trusted role source buckets from the live trusted registry. */
    trustedRoleSources() {
        const builtin = [];
        const global = [];
        const project = [];
        try {
            if (typeof getAllTypes !== "function" || typeof getAgentConfig !== "function")
                return { builtin, global, project };
            for (const name of getAllTypes()) {
                const config = getAgentConfig(name);
                if (!config)
                    continue;
                const source = config.source;
                if (source === "project")
                    project.push(config);
                else if (source === "global")
                    global.push(config);
                else
                    builtin.push(config);
            }
        }
        catch {
            return { builtin: [], global: [], project: [] };
        }
        return { builtin, global, project };
    }
    /** Resolve the effective role snapshot under trusted precedence and parent restrictions. */
    roleSnapshotFor(type, options, parentRecord, runtime) {
        if (!this.roleRegistryReady())
            return undefined;
        let parent;
        if (parentRecord) {
            let pconfig;
            try {
                pconfig = typeof getAgentConfig === "function" ? getAgentConfig(parentRecord.type) : undefined;
            }
            catch {
                pconfig = undefined;
            }
            const deniedTools = [...(pconfig?.disallowedTools ?? [])];
            parent = {
                ...(pconfig ? { allowedTools: pconfig.builtinToolNames } : {}),
                ...(deniedTools.length ? { deniedTools } : {}),
                ...(pconfig?.extensions !== undefined ? { extensions: pconfig.extensions } : {}),
                ...(pconfig?.skills !== undefined ? { skills: pconfig.skills } : {}),
                ...(pconfig?.maxTurns !== undefined ? { maxTurns: pconfig.maxTurns } : {}),
            };
        }
        const ctx = runtime?.ctx;
        const pi = runtime?.pi;
        const parentModel = ctx?.model ? modelRefOf(ctx.model) : undefined;
        let parentThinking;
        try {
            parentThinking = ctx?.thinkingLevel
                ?? (typeof pi?.getThinkingLevel === "function" ? pi.getThinkingLevel() : undefined)
                ?? (typeof ctx?.getThinkingLevel === "function" ? ctx.getThinkingLevel() : undefined);
        }
        catch {
            parentThinking = undefined;
        }
        parent = {
            ...(parent ?? {}),
            ...(parentModel ? { model: parentModel } : {}),
            ...(parentThinking ? { reasoning: parentThinking } : {}),
        };
        const parentOut = Object.keys(parent).length ? parent : undefined;
        let hostModelOverride;
        try {
            const cwd = typeof ctx?.cwd === "string" && ctx.cwd ? ctx.cwd : undefined;
            if (cwd) {
                const projectTrusted = typeof ctx?.isProjectTrusted === "function" ? ctx.isProjectTrusted() === true : false;
                hostModelOverride = loadSettings(cwd, { projectTrusted }).subagentModel;
            }
        }
        catch {
            hostModelOverride = undefined;
        }
        const registry = ctx?.modelRegistry;
        const availableModels = registry
            ? (model) => findAvailableExact(model, registry).ok
            : undefined;
        const host = hostModelOverride !== undefined || availableModels
            ? {
                ...(hostModelOverride !== undefined ? { modelOverride: hostModelOverride } : {}),
                ...(availableModels ? { availableModels } : {}),
            }
            : undefined;
        const explicitModel = options.modelInput
            ?? (typeof options.model === "string" ? options.model : options.model ? modelRefOf(options.model) : undefined);
        const task = {
            ...(explicitModel ? { model: explicitModel } : {}),
            ...(options.thinkingLevel ? { reasoning: options.thinkingLevel } : {}),
            ...(options.maxTurns !== undefined ? { maxTurns: options.maxTurns } : {}),
        };
        try {
            return resolveRole({
                role: type,
                sources: { ...this.trustedRoleSources(), projectTrusted: true },
                ...(parentOut ? { parent: parentOut } : {}),
                ...(host ? { host } : {}),
                ...(Object.keys(task).length ? { task } : {}),
            });
        }
        catch (error) {
            if (error instanceof RoleResolutionError)
                throw new Error(error.message);
            throw error;
        }
    }
    /** Prove effective read-only capability from final role/config, never from role names or caller claims. */
    verifiedReadOnlyCapability(type, options, roleSnapshot) {
        if (options.isolation === "worktree" || options.resumeSessionFile || options.schedule !== undefined)
            return false;
        try {
            const config = getConfig(type);
            const denied = new Set(getAgentConfig(type)?.disallowedTools ?? []);
            const effective = config.builtinToolNames.filter(t => !denied.has(t));
            const readOnly = new Set(["read", "grep", "find", "ls"]);
            if (config.extensions !== false || effective.length === 0 || !effective.every(t => readOnly.has(t)))
                return false;
            if (roleSnapshot) {
                if (roleSnapshot.extensions !== false)
                    return false;
                if (!Array.isArray(roleSnapshot.tools) || roleSnapshot.tools.length === 0)
                    return false;
                if (!roleSnapshot.tools.every(t => readOnly.has(t)))
                    return false;
                if (roleSnapshot.deniedTools.length && effective.some(t => !roleSnapshot.tools.includes(t) && !roleSnapshot.deniedTools.includes(t)))
                    return false;
            }
            return true;
        }
        catch {
            return false;
        }
    }
    assertSpawnPolicy(info) {
        if (!this.spawnPolicy)
            return;
        const result = this.spawnPolicy(info);
        if (result === false)
            throw new Error("Spawn blocked by session policy");
        if (typeof result === "string") {
            if (result)
                throw new Error(result);
        }
        else if (result && typeof result === "object" && !result.ok)
            throw new Error(result.reason ?? "Spawn blocked by session policy");
    }
    spawn(pi, ctx, type, prompt, options) {
        this.assertDispatchAllowed();
        const maxAgents = this.sessionLimits.maxAgentsPerSession;
        if (maxAgents !== undefined && this.sessionUsage.spawnedAgents >= maxAgents) {
            throw new Error(`Session agent limit reached (${this.sessionUsage.spawnedAgents}/${maxAgents})`);
        }
        // --- Budget / depth enforcement & inheritance ---
        const parentId = this.getActiveAgentId() || undefined;
        const parentRecord = parentId ? this.agents.get(parentId) : undefined;
        if (parentRecord) {
            const taskBudget = parentRecord.invocation?.taskBudget;
            if (taskBudget != null && parentRecord.totalSpawned >= taskBudget) {
                throw new Error(`Task budget exhausted (${parentRecord.totalSpawned}/${taskBudget})`);
            }
            const levelLimit = parentRecord.invocation?.levelLimit ?? 5;
            const childLevel = (parentRecord.currentLevel ?? 0) + 1;
            if (childLevel > levelLimit) {
                throw new Error(`Max agent depth reached (${childLevel}/${levelLimit})`);
            }
            parentRecord.totalSpawned++;
        }
        const childLevel = parentRecord
            ? (parentRecord.currentLevel ?? 0) + 1
            : (options.currentLevel ?? 0);
        // Inherit taskBudget/levelLimit from parent unless explicitly overridden
        const childInvocation = structuredClone(options.invocation ?? {});
        if (parentRecord?.invocation) {
            if (childInvocation.taskBudget === undefined) {
                childInvocation.taskBudget = parentRecord.invocation.taskBudget;
            }
            if (childInvocation.levelLimit === undefined) {
                childInvocation.levelLimit = parentRecord.invocation.levelLimit;
            }
        }
        const id = options.dispatchId ?? randomUUID().slice(0, 17);
        if (this.agents.has(id))
            throw new Error("Duplicate dispatch identity");
        if (this.roleRegistryReady() && !this.roleAvailable(type))
            throw new Error(`role "${type}" is unavailable or disabled`);
        const roleSnapshot = this.roleSnapshotFor(type, options, parentRecord, { pi, ctx });
        this.assertSpawnPolicy({
            ctx, type, options, ...(roleSnapshot ? { roleSnapshot } : {}),
            ...(parentRecord ? { parentRecord } : {}),
            verifiedReadOnly: this.verifiedReadOnlyCapability(type, options, roleSnapshot),
        });
        const willQueue = options.isBackground === true && (this.backgroundOccupancy() >= this.maxConcurrent);
        if (willQueue) {
            this.persistQueueIntent(id, type, prompt, options, `capacity limit reached (${this.backgroundOccupancy()}/${this.maxConcurrent} active)`);
        }
        // Honor a caller-supplied correlation id (used by tests and by
        // any future code path that wants a deterministic id) but always
        // fall back to a fresh one so the record is never missing one.
        const correlationId = options.correlationId ?? generateCorrelationId();
        const abortController = new AbortController();
        const completionPromise = this.createCompletionGate(id);
        const record = {
            id,
            type,
            description: options.description,
            status: options.isBackground ? "queued" : "running",
            toolUses: 0,
            spawnedAt: Date.now(),
            startedAt: Date.now(),
            abortController,
            promise: completionPromise,
            lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 },
            compactionCount: 0,
            invocation: Object.keys(childInvocation).length > 0 ? childInvocation : undefined,
            activePartition: childInvocation.partitions?.[0],
            currentLevel: childLevel,
            totalSpawned: 0,
            parentId,
            contextInputs: { inheritContext: options.inheritContext ?? false },
            correlationId,
            ...(roleSnapshot ? { roleSnapshot } : {}),
        };
        this.agents.set(id, record);
        this.agentContexts.set(id, { pi, ctx, constraints: {
                description: options.description, isolated: options.isolated, isolation: options.isolation,
                claims: options.claims?.map(claim => ({ ...claim })), invocation: record.invocation,
                model: options.model, modelInput: options.modelInput, thinkingLevel: options.thinkingLevel,
                maxTurns: options.maxTurns, maxSpendTokens: options.maxSpendTokens,
            } });
        const owner = this.ownerKey(ctx);
        if (owner)
            this.agentOwners.set(id, owner);
        this.assignAttemptToken(record);
        this.messaging?.registerSpawn(record, options, prompt);
        this.sessionUsage.spawnedAgents++;
        // Dispatch subagent:spawn hook (non-blocking, fire-and-forget)
        this.hooks
            ?.dispatch("subagent:spawn", id, {
            type,
            description: options.description,
            isBackground: options.isBackground ?? false,
        })
            .catch((err) => {
            logger.warn(`Hook dispatch failed:`, { error: err instanceof Error ? err.message : String(err) });
        });
        const args = { pi, ctx, type, prompt, options };
        if (willQueue) {
            record.status = "queued";
            record.waitReason = `capacity limit reached (${this.backgroundOccupancy()}/${this.maxConcurrent} active)`;
            this.queue.push({ id, args });
            return id;
        }
        // Reserve a capacity seat synchronously before any async worktree setup so
        // concurrent spawns can never over-admit past maxConcurrent.
        const slot = { held: options.isBackground === true };
        if (slot.held)
            this.startingBackground++;
        // startAgent is async (worktree creation is non-blocking) — catch
        // late startup failures and clean up the record.
        this.startAgent(id, record, args, slot).catch((err) => {
            if (slot.held) {
                slot.held = false;
                this.startingBackground = Math.max(0, this.startingBackground - 1);
            }
            // Clean up orphaned record on startup failure (e.g. worktree creation).
            this.sessionUsage.spawnedAgents--;
            record.status = "error";
            record.error = err instanceof Error ? err.message : String(err);
            record.completedAt = Date.now();
            this.releaseQueuedRequest(id, "rejected", record.error);
            try {
                this.finishDurable(record);
            }
            catch { /* retain unresolved reservation for reconciliation */ }
            try {
                this.onComplete?.(record);
            }
            catch { /* preserve startup failure */ }
            this.rejectCompletion(id, err instanceof Error ? err : new Error(String(err)));
            this.removeRecord(id, record);
            this.drainQueue();
        });
        return id;
    }
    requestDigest(type, prompt, options) {
        return createHash("sha256").update(JSON.stringify({
            type, prompt, description: options.description, claims: options.claims ?? [],
            attempt: options.attempt ?? 1, taskId: options.taskId ?? null, isolation: options.isolation ?? null,
        })).digest("hex");
    }
    persistQueueIntent(id, type, prompt, options, reason) {
        const d = this.persistence;
        if (!d)
            return;
        const taskId = options.taskId ?? id;
        const digest = this.requestDigest(type, prompt, options);
        d.ledger.queueRequest(d.runId, d.generation, { requestId: id, digest, taskId, reason });
        this.queuedRequests.set(id, { ledger: d.ledger, runId: d.runId, generation: d.generation, requestId: id });
    }
    releaseQueuedRequest(id, state, reason) {
        const q = this.queuedRequests.get(id);
        if (!q)
            return;
        this.queuedRequests.delete(id);
        try {
            q.ledger.transitionRequest(q.runId, q.generation, q.requestId, state, reason);
        }
        catch { /* attempt state remains authoritative */ }
    }
    /** Reserve the attempt/claims only after capacity is held and the queue is revalidated. */
    reserveDurable(id, type, prompt, options, effectiveCwd, runtime) {
        const record = this.agents.get(id);
        const parentRecord = record?.parentId ? this.agents.get(record.parentId) : undefined;
        const freshRole = this.roleSnapshotFor(type, options, parentRecord, runtime);
        if (record?.roleSnapshot && freshRole) {
            const revalidated = revalidateRoleSnapshot(record.roleSnapshot, freshRole);
            if (!revalidated.ok)
                throw new Error(revalidated.reason ?? "role snapshot changed after queueing");
            record.roleSnapshot = revalidated.snapshot ?? freshRole;
        }
        else if (record && freshRole) {
            record.roleSnapshot = freshRole;
        }
        const roleSnapshot = record?.roleSnapshot;
        const d = this.persistence;
        if (!d)
            return {};
        const config = getConfig(type);
        const disallowed = new Set(getAgentConfig(type)?.disallowedTools ?? []);
        const effectiveTools = new Set(config.builtinToolNames.filter(t => !disallowed.has(t)));
        const rawClaims = options.claims ?? [];
        if (!Array.isArray(rawClaims))
            throw new Error("invalid claims");
        const declared = rawClaims.map(c => {
            if (!c || !["read", "write", "exclusive"].includes(c.mode))
                throw new Error("invalid claim mode");
            return { path: isAbsolute(c.path) ? c.path : resolve(effectiveCwd, c.path), mode: c.mode };
        });
        const claimsReadOnly = declared.length > 0 && declared.every(c => c.mode === "read");
        const readOnlyTools = new Set(["read", "grep", "find", "ls"]);
        const readOnly = claimsReadOnly || (config.extensions === false && [...effectiveTools].every(t => readOnlyTools.has(t)));
        const safeFileTools = new Set([...readOnlyTools, "write", "edit"]);
        const externalTools = [...effectiveTools].filter(t => !safeFileTools.has(t));
        // Explicit claims with strict file-only tools use the narrow file wrapper.
        // Any directory or missing read target is blocked explicitly; a missing
        // write target is a valid new-file creation claim.
        let scopedFiles;
        if (declared.length > 0 && externalTools.length === 0 && options.isolation !== "worktree") {
            scopedFiles = prepareScopedFiles(effectiveCwd, declared);
        }
        else {
            for (const claim of declared) {
                const target = claim.path;
                if (!existsSync(target)) {
                    if (claim.mode === "read")
                        throw new Error(`Read claim target does not exist: ${target}`);
                    continue;
                }
                const stat = lstatSync(target);
                if (stat.isSymbolicLink())
                    throw new Error(`Claim target cannot be a symlink: ${target}`);
                if (stat.isDirectory())
                    throw new Error(`Directory claims are not supported by strict file limits: ${target}`);
            }
        }
        const unknownWrite = !readOnly && (externalTools.length > 0 || declared.length === 0);
        const autoTask = Boolean(options.taskId);
        const ledgerClaims = scopedFiles
            ? scopedFiles.claims.map(({ path: p, mode }) => ({ path: p, mode }))
            : declared;
        // Protected and automatic tasks must also see already-approved background
        // commands; fail the admission before any ledger write when they overlap.
        const reverseConflict = this.backgroundConflictForReservation(ledgerClaims, effectiveCwd, unknownWrite, autoTask);
        if (reverseConflict)
            throw new Error(reverseConflict);
        const taskId = options.taskId ?? id;
        d.ledger.defineTask(d.runId, d.generation, taskId, JSON.stringify({
            type, prompt, description: options.description, claims: ledgerClaims,
            ...(roleSnapshot ? {
                role: {
                    roleName: roleSnapshot.roleName, source: roleSnapshot.source, model: roleSnapshot.model ?? null,
                    modelMode: roleSnapshot.modelMode, provider: roleSnapshot.provider ?? null,
                    modelId: roleSnapshot.modelId ?? null, reasoning: roleSnapshot.reasoning ?? null,
                    tools: roleSnapshot.tools, skills: roleSnapshot.skills, extensions: roleSnapshot.extensions,
                    digest: roleSnapshot.digest,
                },
            } : {}),
        }));
        d.ledger.reserve({ runId: d.runId, taskId, attempt: options.attempt ?? 1, dispatchId: id, generation: d.generation, requestId: id, requestDigest: this.requestDigest(type, prompt, options) }, ledgerClaims, { workspaceRoot: effectiveCwd, unknownWrite, autoTask });
        this.queuedRequests.delete(id);
        d.ledger.checkpoint(d.runId, d.generation, taskId, `reserved:${id}`, JSON.stringify({ dispatchId: id, attempt: options.attempt ?? 1 }));
        this.durable.set(id, { ...d, started: false, readOnly, background: options.isBackground === true, active: new Map(), resolved: false, uncertainty: undefined, ...(roleSnapshot ? { roleSnapshot: roleSnapshot } : {}) });
        // Track live claims for background-command admission (spec: bound-shell —
        // 冲突准入双向复核). The entry is removed when the attempt is confirmed
        // stopped; unresolved observations keep their protection.
        this.activeAttemptClaims.set(id, { ledger: d.ledger, claims: ledgerClaims, ...(effectiveCwd ? { scopeRoot: (() => { try {
                    return canonicalClaimPath(effectiveCwd);
                }
                catch {
                    return undefined;
                } })() } : {}), unknownWrite, autoTask });
        return { scopedFiles };
    }
    /** Actually start an agent (called immediately or from queue drain). */
    async startAgent(id, record, { pi, ctx, type, prompt, options }, slot) {
        // Re-check the runtime gate at the actual start boundary: queued or
        // worktree-deferred agents must not slip past a degrade/control loss.
        this.assertDispatchAllowed();
        // Release a pre-reserved capacity seat if startup abandons before running.
        const releaseSlot = () => {
            if (slot?.held) {
                slot.held = false;
                this.startingBackground = Math.max(0, this.startingBackground - 1);
            }
        };
        // Caller-supplied final admission check at the real start boundary.
        if (options.preStartCheck) {
            let blocked;
            try {
                blocked = options.preStartCheck();
            }
            catch (error) {
                blocked = error instanceof Error ? error.message : String(error);
            }
            if (blocked) {
                releaseSlot();
                throw new Error(blocked);
            }
        }
        // Wire parent abort before any await so Esc during worktree setup is observed.
        let detachParentSignal;
        if (options.signal) {
            const onParentAbort = () => this.abort(id);
            if (options.signal.aborted) {
                onParentAbort();
            }
            else {
                options.signal.addEventListener("abort", onParentAbort, { once: true });
                detachParentSignal = () => options.signal.removeEventListener("abort", onParentAbort);
            }
        }
        const detach = () => {
            detachParentSignal?.();
            detachParentSignal = undefined;
        };
        const abandonStartup = async (result = "") => {
            detach();
            if (record.worktree) {
                try {
                    await cleanupWorktree(ctx.cwd, record.worktree, options.description);
                }
                catch {
                    /* ignore cleanup errors */
                }
            }
            this.finishDurable(record);
            this.resolveCompletion(id, result);
        };
        // Worktree isolation: try to create a temporary git worktree. Strict —
        // fail loud if not possible (no silent fallback to main tree). Done
        // BEFORE state mutation so a throw doesn't leave the record half-running.
        // Now async to avoid blocking the spawn pipeline during `git worktree add`.
        let worktreeCwd;
        if (options.isolation === "worktree") {
            let wt;
            try {
                wt = await createWorktree(ctx.cwd, id);
            }
            catch (error) {
                detach();
                releaseSlot();
                throw error instanceof Error ? error : new Error(String(error));
            }
            if (!wt) {
                detach();
                releaseSlot();
                throw new Error('Cannot run with isolation: "worktree" — not a git repo, no commits yet, or `git worktree add` failed. ' +
                    'Initialize git and commit at least once, or omit `isolation`.');
            }
            record.worktree = wt;
            worktreeCwd = wt.path;
        }
        // Abort may have won during worktree setup (status stopped / signal aborted).
        if (record.status === "stopped" || options.signal?.aborted || record.abortController?.signal.aborted) {
            if (record.status !== "stopped") {
                record.status = "stopped";
                record.completedAt ??= Date.now();
            }
            await abandonStartup();
            releaseSlot();
            this.drainQueue();
            return;
        }
        // Scope/admission is acquired only now, after capacity and isolation are
        // established. Queued items never hold files; role/claims are revalidated here.
        let prepared;
        try {
            prepared = this.reserveDurable(id, type, prompt, options, worktreeCwd ?? ctx.cwd, { pi, ctx });
        }
        catch (error) {
            detach();
            releaseSlot();
            this.releaseQueuedRequest(id, "rejected", error instanceof Error ? error.message : String(error));
            throw error;
        }
        const scopedFiles = prepared.scopedFiles;
        record.status = "running";
        record.waitReason = undefined;
        record.startedAt = Date.now();
        this.syncAttemptHistory(record);
        if (options.isBackground) {
            if (slot?.held) {
                slot.held = false;
                this.startingBackground = Math.max(0, this.startingBackground - 1);
            }
            this.runningBackground++;
        }
        this.onStart?.(record);
        // The parent is captured when spawn() is called. Queued agents may start
        // after their caller has finished, so consulting ambient state here would
        // lose or misattribute the relationship.
        const parentRecord = record.parentId ? this.agents.get(record.parentId) : undefined;
        const parentConfig = parentRecord ? getConfig(parentRecord.type) : undefined;
        // Resolve partitions from child record for partitioned state
        const childPartitions = record.invocation?.partitions;
        let finalizing = false;
        const promise = activeAgentStorage.run(id, () => {
            return runAgent(ctx, type, prompt, {
                pi,
                agentId: id,
                model: options.model,
                modelInput: options.modelInput,
                roleSnapshot: record.roleSnapshot,
                maxTurns: options.maxTurns,
                quotas: options.maxSpendTokens ? { maxTokens: options.maxSpendTokens } : undefined,
                isolated: options.isolated,
                scopedFiles,
                desktopToolsFor: (input) => this.createWorkerDesktopTools(id, record, ctx, input),
                searchApproval: async (resources, signal, purpose) => {
                    if (!ctx?.hasUI || typeof ctx.ui?.confirm !== "function" || signal?.aborted)
                        return false;
                    try {
                        // Pass the abort signal through so the dialog is withdrawn as soon
                        // as the call is cancelled or times out (Pi ExtensionUIDialogOptions).
                        return await ctx.ui.confirm("Allow external search?", searchPrompt(resources, purpose), { signal });
                    }
                    catch {
                        return false;
                    }
                },
                inheritContext: options.inheritContext,
                thinkingLevel: options.thinkingLevel,
                currentLevel: record.currentLevel,
                levelLimit: record.invocation?.levelLimit,
                parentConfig,
                partitions: childPartitions ? [...childPartitions] : undefined,
                correlationId: record.correlationId,
                resumeSessionFile: options.resumeSessionFile,
                isolation: options.isolation ?? (options.resumeSessionFile ? "resume" : undefined),
                cwd: worktreeCwd,
                signal: record.abortController.signal,
                hooks: this.hooks,
                spawnedAt: record.spawnedAt,
                onContextBuilt: (timestamp) => {
                    record.contextBuiltAt = timestamp;
                },
                onToolActivity: (activity) => {
                    this.trackDurableTool(id, activity);
                    if (activity.type === "end")
                        record.toolUses++;
                    options.onToolActivity?.(activity);
                },
                onTurnEnd: (turnCount) => {
                    const previous = this.lastTurnCounts.get(id) ?? 0;
                    const delta = Math.max(0, turnCount - previous);
                    this.lastTurnCounts.set(id, turnCount);
                    if (delta > 0) {
                        this.sessionUsage.totalTurns += delta;
                    }
                    const maxTurns = this.sessionLimits.maxTotalTurnsPerSession;
                    if (maxTurns !== undefined && this.sessionUsage.totalTurns >= maxTurns) {
                        record.abortController?.abort();
                        record.error = `${SESSION_TURN_LIMIT_PREFIX} (${this.sessionUsage.totalTurns}/${maxTurns})`;
                    }
                    // Budget warning at 80% of limits
                    this.checkBudgetWarning();
                    options.onTurnEnd?.(turnCount);
                },
                onTextDelta: options.onTextDelta,
                onAssistantUsage: (usage) => {
                    addUsage(record.lifetimeUsage, usage);
                    this.checkAgentSpend(record);
                    options.onAssistantUsage?.(usage);
                },
                onCompaction: (info) => {
                    record.lastCompaction = info;
                    if (!info.aborted) {
                        record.compactionCount++;
                        if (info.usage)
                            addUsage(record.lifetimeUsage, info.usage);
                    }
                    this.onCompact?.(record, info);
                    options.onCompaction?.(info);
                },
                onBeforePrompt: async (session) => {
                    this.assertDispatchAllowed();
                    const d = this.durable.get(id);
                    if (d) {
                        const childId = session.sessionId;
                        if (!childId)
                            throw new Error("child session identity unavailable");
                        d.ledger.bind(id, d.generation, childId);
                        d.childId = childId;
                        d.ledger.start(id, d.generation);
                        d.started = true;
                    }
                    await this.messaging?.onBeforePrompt(id, session);
                },
                onSessionCreated: (session) => {
                    record.session = session;
                    this.messaging?.onSessionCreated(id, session);
                    options.onSessionCreated?.(session);
                },
                messaging: this.messaging ? { createReplyTool: (input) => this.messaging.createReplyTool(input) } : undefined,
            });
        })
            .then(async ({ responseText, session, aborted, timedOut, steered, validationResults, validated, error, outcome, outcomeReason }) => {
            const durable = this.durable.get(id);
            if (durable) {
                durable.resolved = true;
                if (aborted || timedOut || error)
                    durable.uncertainty ??= `Runner interrupted or failed: ${error ?? (timedOut ? "timeout" : "aborted")}`;
            }
            record.result = responseText;
            record.session = session;
            // A surfaced model/provider error (no thrown exception) is still a
            // failure: record it as an error status so dashboards and automation
            // do not treat a model-less run as completed.
            const status = error ? "error" : aborted ? "aborted" : steered ? "steered" : "completed";
            // Surface a quota-timeout cause so the UI/dashboard can show *why* the
            // agent was aborted, instead of a bare "aborted" with no explanation.
            if (timedOut) {
                record.error = "Duration quota exceeded";
            }
            // Explicit outcome contract (R4): record the runner-derived outcome on
            // the result payload so get_subagent_result and the task notifications
            // present budget cuts as blocked_budget and silent runs as
            // not_executed — an empty result is never a successful completion.
            if (outcome) {
                record.outcome = outcome;
                record.outcomeReason = outcomeReason;
            }
            // The session turn-limit gate aborts through the parent signal, which
            // the runner can only classify as an external stop. Re-label it as a
            // budget cut using the structured limit message recorded by onTurnEnd.
            if (aborted && record.error?.startsWith(SESSION_TURN_LIMIT_PREFIX)) {
                if (outcome === "executed") {
                    record.outcome = "executed";
                    record.outcomeReason = `${record.error} — agent executed work before the cut; output may be incomplete.`;
                }
                else {
                    record.outcome = "blocked_budget";
                    record.outcomeReason = record.error;
                }
            }
            // Store validation results on the record
            if (validationResults) {
                record.validationResults = validationResults;
                record.validated = validated;
                // Append validation feedback when validators fail
                if (!validated) {
                    let failedFeedback = "";
                    for (const r of validationResults) {
                        if (r.passed)
                            continue;
                        let details = "";
                        for (const c of r.criteria) {
                            if (!c.passed) {
                                details += `\n  - ${c.criterion}: ${c.feedback}`;
                            }
                        }
                        if (failedFeedback)
                            failedFeedback += "\n\n";
                        failedFeedback += `[${r.agentId}] ${r.summary}${details}`;
                    }
                    record.result = (record.result ?? "") +
                        `\n\n---\n## Validation Feedback (FAILED)\n${failedFeedback}`;
                }
            }
            finalizing = true;
            await this.finalizeAgent(record, ctx, options.description, !!options.isBackground, detach, status, error);
            return responseText;
        })
            .catch(async (err) => {
            if (finalizing)
                throw err;
            const errorMsg = err instanceof Error ? err.message : String(err);
            // Map the runner's error-code vocabulary to the outcome contract (R4)
            // so a run that never executed (depth/model failures, hook gates) is
            // still classified instead of left outcome-less.
            if (err instanceof AgentRunnerError) {
                const derived = outcomeFromRunnerErrorCode(err.code, errorMsg, err.context);
                if (derived) {
                    record.outcome = derived.outcome;
                    record.outcomeReason = derived.reason;
                }
            }
            await this.finalizeAgent(record, ctx, options.description, !!options.isBackground, detach, "error", errorMsg);
            return "";
        });
        void promise.then((text) => this.resolveCompletion(id, text), (err) => this.rejectCompletion(id, err));
    }
    /**
     * Shared cleanup for agent completion (success or error).
     * Handles status/error assignment, output flush, worktree cleanup,
     * and background queue drain. Called from both .then() and .catch() after
     * result-specific logic.
     */
    async finalizeAgent(record, ctx, description, isBackground, detach, status, error) {
        this.releaseWorkerDesktop(record.id);
        // Don't overwrite status if externally stopped via abort()
        if (record.status !== "stopped" && status) {
            record.status = status;
        }
        record.completedAt ??= Date.now();
        this.syncAttemptHistory(record);
        if (record.status === "stopped" || record.status === "aborted" || record.status === "error") {
            // Abnormal termination of the owning attempt cancels dependent
            // background commands even when the runner ended without abort().
            this.notifyOwnerStopped(record.id, `agent ${record.id} ${record.status}`);
        }
        if (error)
            record.error = error;
        detach();
        // Final flush of streaming output file
        if (record.outputCleanup) {
            try {
                record.outputCleanup();
            }
            catch { /* ignore */ }
            record.outputCleanup = undefined;
        }
        // Clean up worktree if used
        if (record.worktree) {
            try {
                const wtResult = await cleanupWorktree(ctx.cwd, record.worktree, description);
                record.worktreeResult = wtResult;
                if (wtResult.hasChanges) {
                    record.result = (record.result ?? "") +
                        `\n\n---\nWorktree changes preserved at \`${wtResult.path ?? record.worktree.path}\` for explicit review; no automatic commit, branch, or merge was performed.` +
                        (wtResult.error ? ` (\${wtResult.error})` : "");
                }
            }
            catch { /* ignore cleanup errors */ }
        }
        // A durable receipt must commit before any completion observer is notified.
        // If it cannot commit, the attempt remains unresolved and the runtime is
        // degraded; the record is surfaced as an error, never as a success.
        try {
            this.finishDurable(record);
        }
        catch (error) {
            record.status = "error";
            record.error = `durable persistence failed: ${error instanceof Error ? error.message : String(error)}`;
            record.completedAt = Date.now();
        }
        try {
            this.messaging?.onFinalized(record.id, record);
        }
        catch { /* messaging audit must not hide completion */ }
        // Background agent bookkeeping
        if (isBackground) {
            this.runningBackground--;
            try {
                this.onComplete?.(record);
            }
            catch { /* ignore completion side-effect errors */ }
            this.drainQueue();
        }
    }
    /** Start queued agents up to the concurrency limit, revalidating each at dequeue. */
    drainQueue() {
        if (this.dispatchDeniedReason())
            return;
        // Use head-index instead of .shift() to avoid O(N²) on large queues (P5).
        let head = 0;
        while (head < this.queue.length) {
            if (this.backgroundOccupancy() >= this.maxConcurrent)
                break;
            const next = this.queue[head];
            const record = this.agents.get(next.id);
            if (record?.status !== "queued") {
                head++;
                continue;
            }
            let dequeueError;
            if (this.roleRegistryReady() && !this.roleAvailable(next.args.type)) {
                dequeueError = `role "${next.args.type}" is unavailable or disabled at dequeue`;
            }
            else {
                try {
                    const fresh = this.roleSnapshotFor(next.args.type, next.args.options, record.parentId ? this.agents.get(record.parentId) : undefined, { pi: next.args.pi, ctx: next.args.ctx });
                    if (record.roleSnapshot && fresh) {
                        const revalidated = revalidateRoleSnapshot(record.roleSnapshot, fresh);
                        if (!revalidated.ok) {
                            dequeueError = `${revalidated.reason ?? "role snapshot changed after queueing"}; queued request will not start`;
                        }
                    }
                    else if (fresh) {
                        record.roleSnapshot = fresh;
                    }
                }
                catch (error) {
                    dequeueError = error instanceof Error ? error.message : String(error);
                }
            }
            if (dequeueError) {
                head++;
                record.status = "error";
                record.error = dequeueError;
                record.waitReason = undefined;
                record.completedAt = Date.now();
                this.releaseQueuedRequest(next.id, "rejected", dequeueError);
                this.sessionUsage.spawnedAgents--;
                try {
                    this.finishDurable(record);
                }
                catch { /* unresolved */ }
                try {
                    this.onComplete?.(record);
                }
                catch { /* ignore */ }
                this.rejectCompletion(next.id, new Error(dequeueError));
                continue;
            }
            head++;
            const slot = { held: true };
            this.startingBackground++;
            // startAgent is async — handle late failures via catch
            this.startAgent(next.id, record, next.args, slot).catch((err) => {
                if (slot.held) {
                    slot.held = false;
                    this.startingBackground = Math.max(0, this.startingBackground - 1);
                }
                // Late failure (e.g. strict worktree-isolation) — clean up counters,
                // surface on the record so the user/agent can see it via /agents, then keep draining.
                this.sessionUsage.spawnedAgents--;
                // runningBackground is only incremented after successful startup; do not
                // decrement it when startAgent throws before that point.
                if (record.status === "running") {
                    this.runningBackground--;
                }
                record.status = "error";
                record.error = err instanceof Error ? err.message : String(err);
                record.completedAt = Date.now();
                this.releaseQueuedRequest(next.id, "rejected", record.error);
                try {
                    this.finishDurable(record);
                }
                catch { /* leave unresolved for reconciliation */ }
                this.rejectCompletion(next.id, err instanceof Error ? err : new Error(String(err)));
                this.onComplete?.(record);
                this.drainQueue();
            });
        }
        if (head > 0)
            this.queue = this.queue.slice(head);
    }
    /**
     * Spawn an agent and wait for completion (foreground use).
     * Foreground agents bypass the concurrency queue.
     */
    async spawnAndWait(pi, ctx, type, prompt, options) {
        const id = this.spawn(pi, ctx, type, prompt, { ...options, isBackground: false });
        const record = this.agents.get(id);
        await record.promise;
        return record;
    }
    /**
     * Resume an existing agent session with a new prompt.
     */
    async resume(id, prompt, signal) {
        this.assertDispatchAllowed();
        const record = this.agents.get(id);
        if (!record?.session)
            return undefined;
        if (record.status === "running" || record.status === "queued") {
            throw new Error("Cannot safely resume: the previous attempt is still active");
        }
        const original = this.agentContexts.get(id);
        const parent = record.parentId ? this.agents.get(record.parentId) : undefined;
        if (record.parentId && !parent)
            throw new Error("Cannot safely resume: original parent is unavailable");
        if (record.roleSnapshot) {
            const fresh = original && this.roleSnapshotFor(record.type, original.constraints, parent, original);
            if (!fresh || !revalidateRoleSnapshot(record.roleSnapshot, fresh).ok) {
                throw new Error("Cannot safely resume: role permissions changed or are unavailable");
            }
        }
        const oldDurable = this.durable.get(id);
        if (oldDurable) {
            const oldRow = oldDurable.ledger.getAttempt(id);
            if (oldRow.stopped !== 1 || !["reported", "not-started", "accepted"].includes(String(oldRow.state))) {
                throw new Error(`Cannot safely resume: previous attempt is ${String(oldRow.state)} and its stop is not confirmed; reconcile or observe it first`);
            }
            const sessionFile = record.session.sessionFile;
            if (!sessionFile || !existsSync(sessionFile)) {
                throw new Error("Cannot safely resume: previous child transcript is unavailable (in-memory or missing session file)");
            }
            const host = this.agentContexts.get(id);
            if (!host)
                throw new Error("Cannot safely resume: original host context is unavailable");
            if (this.roleRegistryReady() && !this.roleAvailable(record.type))
                throw new Error(`Cannot safely resume: role "${record.type}" is unavailable or disabled`);
            if (!prompt.trim())
                throw new Error("Cannot safely resume: replacement prompt is required");
            const description = `Resume ${id}`;
            const newId = randomUUID().slice(0, 17);
            oldDurable.ledger.claimContinuation(oldDurable.runId, oldDurable.generation, id, newId, "agent-resume");
            try {
                const spawnedId = activeAgentStorage.run(record.parentId ?? "", () => this.spawn(host.pi, host.ctx, record.type, prompt, {
                    ...host.constraints,
                    description,
                    isBackground: false,
                    signal,
                    currentLevel: record.currentLevel,
                    resumeSessionFile: sessionFile,
                    resumeFromId: id,
                    origin: "agent",
                    dispatchId: newId,
                }));
                if (spawnedId !== newId)
                    throw new Error("continuation dispatch identity mismatch");
            }
            catch (error) {
                try {
                    oldDurable.ledger.releaseContinuationClaim(oldDurable.runId, oldDurable.generation, id, newId);
                }
                catch { /* ignore */ }
                throw error;
            }
            // A continuation is a new attempt: invalidate approvals/tasks bound to
            // the old attempt identity even though the old transcript is reused.
            this.rotateAttemptToken(record, "superseded");
            this.notifyOwnerStopped(id, "worker attempt superseded by resume");
            const fresh = this.agents.get(newId);
            await fresh.promise;
            return fresh;
        }
        record.status = "running";
        record.startedAt = Date.now();
        record.completedAt = undefined;
        record.result = undefined;
        record.error = undefined;
        // The outcome describes the run this record came from; a resume starts a
        // new outcome cycle (cleared here, re-derived below from the resume text).
        record.outcome = undefined;
        record.outcomeReason = undefined;
        // Same-record resume is a new attempt for authorization binding purposes.
        this.rotateAttemptToken(record);
        this.notifyOwnerStopped(id, "worker attempt resumed");
        try {
            const responseText = await resumeAgent(record.session, prompt, {
                agentId: id,
                hooks: this.hooks,
                onToolActivity: (activity) => {
                    if (activity.type === "end")
                        record.toolUses++;
                },
                onAssistantUsage: (usage) => {
                    addUsage(record.lifetimeUsage, usage);
                },
                onCompaction: (info) => {
                    record.lastCompaction = info;
                    if (!info.aborted) {
                        record.compactionCount++;
                        if (info.usage)
                            addUsage(record.lifetimeUsage, info.usage);
                    }
                    this.onCompact?.(record, info);
                },
                signal,
            });
            record.status = "completed";
            record.result = responseText;
            record.completedAt = Date.now();
            this.syncAttemptHistory(record);
            // R4 on the resume path: a resumed agent that returns empty output is
            // not_executed, never a silent successful completion.
            if (responseText.trim()) {
                record.outcome = "executed";
                record.outcomeReason = undefined;
            }
            else {
                record.outcome = "not_executed";
                record.outcomeReason = "Agent produced no output after resume.";
            }
        }
        catch (err) {
            record.status = "error";
            record.error = err instanceof Error ? err.message : String(err);
            record.completedAt = Date.now();
            this.syncAttemptHistory(record);
        }
        return record;
    }
    getRecord(id) {
        return this.agents.get(id);
    }
    listAgents() {
        return [...this.agents.values()].sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
    }
    /**
     * Get the correlation id of a previously-spawned agent. Returns
     * `undefined` if the id is unknown or the record was created before
     * the `correlationId` field was added. Safe to call from the UI, log
     * helpers, and the `/agents health` report.
     */
    getCorrelationId(id) {
        return this.agents.get(id)?.correlationId;
    }
    abort(id) {
        const record = this.agents.get(id);
        if (!record)
            return false;
        // Remove from queue if queued (including mid-startAgent worktree setup).
        if (record.status === "queued") {
            this.queue = this.queue.filter(q => q.id !== id);
            record.status = "stopped";
            record.waitReason = undefined;
            record.completedAt = Date.now();
            this.syncAttemptHistory(record);
            try {
                this.messaging?.onStopping(id, "cancelled while queued");
            }
            catch { /* ignore */ }
            this.releaseQueuedRequest(id, "cancelled", "cancelled while queued");
            // Queued agents never start, so finalizeAgent/onComplete would not run.
            this.finishDurable(record);
            try {
                this.messaging?.onFinalized(id, record);
            }
            catch { /* ignore */ }
            this.resolveCompletion(id, "");
            try {
                this.onComplete?.(record);
            }
            catch { /* ignore completion side-effect errors */ }
            return true;
        }
        if (record.status === "running") {
            try {
                this.messaging?.onStopping(id, "cancelled by coordinator");
            }
            catch { /* ignore */ }
            record.abortController?.abort();
            record.status = "stopped";
            record.completedAt = Date.now();
            this.syncAttemptHistory(record);
            this.releaseWorkerDesktop(id);
            this.notifyOwnerStopped(id, `agent ${id} stopped by coordinator`);
            // If runAgent has not been wired yet (worktree setup), the startAgent
            // abandon path settles the gate. Once the run promise exists, it settles.
            return true;
        }
        return false;
    }
    /** Callback invoked when a record is removed from the agent map (cleanup). */
    onRecordRemoved;
    /** Dispose a record's session and remove it from the map. */
    removeRecord(id, record) {
        this.syncAttemptHistory(record);
        this.releaseWorkerDesktop(id);
        record.session?.dispose?.();
        record.session = undefined;
        this.agents.delete(id);
        this.agentOwners.delete(id);
        this.agentContexts.delete(id);
        this.lastTurnCounts.delete(id);
        this.completionGates.delete(id);
        try {
            this.messaging?.onRemoved(id);
        }
        catch { /* ignore */ }
        // Notify external observers (e.g. index.ts) so they can purge agentActivity
        this.onRecordRemoved?.(id);
    }
    checkBudgetWarning() {
        const handler = this.onBudgetWarning;
        if (!handler)
            return;
        const { maxAgentsPerSession, maxTotalTurnsPerSession } = this.sessionLimits;
        // Once-per-threshold guards: each warning fires a single time per session,
        // instead of re-spamming on every turn_end while above the line.
        const fire = (key, type) => {
            if (this.firedBudgetThresholds.has(key))
                return;
            this.firedBudgetThresholds.add(key);
            handler(type, this.sessionUsage, { maxAgents: maxAgentsPerSession ?? 0, maxTurns: maxTotalTurnsPerSession ?? 0 });
        };
        if (maxAgentsPerSession !== undefined && maxAgentsPerSession > 0) {
            const pct = this.sessionUsage.spawnedAgents / maxAgentsPerSession;
            if (pct >= 0.9)
                fire("agents_90", "agents_at_90");
            else if (pct >= 0.8)
                fire("agents_80", "agents_at_80");
        }
        if (maxTotalTurnsPerSession !== undefined && maxTotalTurnsPerSession > 0) {
            const pct = this.sessionUsage.totalTurns / maxTotalTurnsPerSession;
            if (pct >= 0.9)
                fire("turns_90", "turns_at_90");
            else if (pct >= 0.8)
                fire("turns_80", "turns_at_80");
        }
    }
    /**
     * Per-subagent spend warnings: fire once at 50/80/100% of the per-agent
     * token cap based on lifetime usage accumulated so far.
     */
    checkAgentSpend(record) {
        const handler = this.onBudgetWarning;
        const limit = this.perAgentTokenLimit;
        if (!handler || limit <= 0)
            return;
        if (!record.spendFlags)
            record.spendFlags = new Set();
        const used = totalTokens(record.lifetimeUsage);
        const pct = used / limit;
        for (const [threshold, type] of [[0.5, "spend_50"], [0.8, "spend_80"], [1, "spend_100"]]) {
            const key = `${threshold * 100}`;
            if (pct >= threshold && !record.spendFlags.has(key)) {
                record.spendFlags.add(key);
                handler(type, this.sessionUsage, { maxAgents: 0, maxTurns: 0 });
            }
        }
    }
    cleanup() {
        // Aggressive cleanup: remove inactive records after cleanupTtlMs.
        // Default 60s keeps memory usage low during long sessions.
        const cutoff = Date.now() - this.cleanupTtlMs;
        let removed = 0;
        for (const [id, record] of this.agents) {
            if (record.status === "running" || record.status === "queued")
                continue;
            if ((record.completedAt ?? 0) >= cutoff)
                continue;
            this.removeRecord(id, record);
            removed++;
        }
        if (removed > 0) {
            logger.debug(`Cleanup: removed ${removed} stale agent records (TTL: ${this.cleanupTtlMs}ms)`);
        }
    }
    /**
     * Remove all completed/stopped/errored records immediately.
     * Called on session start/switch so tasks from a prior session don't persist.
     */
    clearCompleted() {
        for (const [id, record] of this.agents) {
            if (record.status === "running" || record.status === "queued")
                continue;
            this.removeRecord(id, record);
        }
    }
    /** Whether any agents are still running or queued. */
    hasRunning() {
        return [...this.agents.values()].some(r => r.status === "running" || r.status === "queued");
    }
    /** Snapshot in-flight completion gates before requesting cancellation. */
    pendingCompletions() {
        return [...this.agents.values()]
            .filter(record => record.status === "running" || record.status === "queued")
            .map(record => record.promise)
            .filter((promise) => !!promise);
    }
    /** Abort all running and queued agents immediately. */
    abortAll() {
        let count = 0;
        this.queue = [];
        // Settle every non-terminal record — including agents dequeued into
        // async startAgent() worktree setup (status still "queued", no longer
        // in this.queue). Those never reach finalizeAgent on their own.
        for (const record of this.agents.values()) {
            if (record.status === "queued") {
                record.status = "stopped";
                record.waitReason = undefined;
                record.completedAt = Date.now();
                this.syncAttemptHistory(record);
                try {
                    this.messaging?.onStopping(record.id, "aborted while queued");
                }
                catch { /* ignore */ }
                this.releaseQueuedRequest(record.id, "cancelled", "cancelled while queued");
                this.finishDurable(record);
                try {
                    this.messaging?.onFinalized(record.id, record);
                }
                catch { /* ignore */ }
                this.resolveCompletion(record.id, "");
                try {
                    this.onComplete?.(record);
                }
                catch { /* ignore completion side-effect errors */ }
                count++;
            }
            else if (record.status === "running") {
                // onComplete fires via finalizeAgent when the run settles
                try {
                    this.messaging?.onStopping(record.id, "aborted");
                }
                catch { /* ignore */ }
                record.abortController?.abort();
                record.status = "stopped";
                record.completedAt = Date.now();
                this.syncAttemptHistory(record);
                this.releaseWorkerDesktop(record.id);
                this.notifyOwnerStopped(record.id, `agent ${record.id} aborted with all agents`);
                count++;
            }
        }
        return count;
    }
    /** Wait for all running and queued agents to complete (including queued ones). */
    async waitForAll() {
        // Loop because drainQueue respects the concurrency limit — as running
        // agents finish they start queued ones, which need awaiting too.
        while (true) {
            this.drainQueue();
            const pending = [...this.agents.values()]
                .filter(r => r.status === "running" || r.status === "queued")
                .map(r => r.promise)
                .filter(Boolean);
            if (pending.length === 0)
                break;
            await Promise.allSettled(pending);
        }
    }
    dispose() {
        clearInterval(this.cleanupInterval);
        this.queue = [];
        this.ownerStopListeners.clear();
        this.activeAttemptClaims.clear();
        this.backgroundCommandSeats.clear();
        // Settle every non-terminal record — queue members, dequeued-but-still-
        // starting (status "queued"), and running. Clearing the gate map alone
        // would leave spawn-time promises pending for waitForAll()/get-result.
        for (const [id, record] of this.agents) {
            if (record.status === "queued" || record.status === "running") {
                if (record.status === "running") {
                    record.abortController?.abort();
                }
                record.status = "stopped";
                record.completedAt = Date.now();
                this.syncAttemptHistory(record);
                this.resolveCompletion(id, record.result ?? "");
            }
            else {
                this.syncAttemptHistory(record);
            }
            this.releaseWorkerDesktop(id);
            record.session?.dispose();
        }
        for (const id of [...this.activeDesktopRuns.keys()])
            this.releaseWorkerDesktop(id);
        this.agents.clear();
        this.lastTurnCounts.clear();
        this.completionGates.clear();
        // Prune any orphaned git worktrees (crash recovery)
        try {
            pruneWorktrees(process.cwd());
        }
        catch (err) {
            logger.warn("Failed to prune worktrees", { error: err instanceof Error ? err.message : String(err) });
        }
    }
}
