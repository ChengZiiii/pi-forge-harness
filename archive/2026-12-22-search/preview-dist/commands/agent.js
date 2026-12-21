/**
 * /agent — native slash discovery, selection, preview, confirmation and
 * single background dispatch for trusted role copies.
 *
 * Discovery/selection/preview/cancel never mutate role files, write to role
 * configuration, dispatch agents, or call the model. Dispatch reuses the
 * ordinary Agent single-background path and AgentManager.spawn admission.
 */
import { reloadCustomAgents } from "../agent-registry.js";
import { getDefaultMaxTurns, normalizeMaxTurns } from "../agent-runner.js";
import { loadAgentSourceCopies, loadAgentSourceCopiesSync } from "../custom-agents.js";
import { resolveAgentInvocationConfig, resolveEffectiveModelSelection } from "../invocation-config.js";
import { resolveModel } from "../model-resolver.js";
import { loadSettings } from "../settings.js";
import { createOutputFilePath, streamToOutputFile, writeInitialEntry } from "../output-file.js";
import { buildRoleTargetSnapshot, findRoleSourceCopy, formatRoleTargetPreview, roleTargetSelectorOptions, roleTargetsForCompletion, } from "../role-targets.js";
import { createActivityTracker } from "../tool-result-helpers.js";
import { buildSpawnOptions, setupSessionCallbacks } from "../tools/agent.js";
import { randomUUID } from "node:crypto";
const CONFIRM_DISPATCH = "Confirm background dispatch";
const CONFIRM_CANCEL = "Cancel";
function deriveIdentity(ctx) {
    try {
        const sessionId = ctx?.sessionManager?.getSessionId?.();
        const cwd = ctx?.cwd;
        const trustFn = ctx?.isProjectTrusted;
        if (typeof sessionId !== "string" || !sessionId || typeof cwd !== "string" || !cwd)
            return undefined;
        if (typeof trustFn !== "function")
            return undefined;
        return { sessionId, cwd, projectTrusted: trustFn() === true };
    }
    catch {
        return undefined;
    }
}
function bindingKey(identity) {
    return JSON.stringify([identity.sessionId, identity.cwd, identity.projectTrusted]);
}
function hostModelLabel(model) {
    if (!model)
        return undefined;
    const provider = typeof model.provider === "string" ? model.provider : undefined;
    const id = typeof model.id === "string" ? model.id : undefined;
    if (provider && id)
        return `${provider}/${id}`;
    return id ?? provider;
}
function describeSlashTask(task) {
    const single = task.replace(/\s+/g, " ").trim();
    return `Slash /agent: ${single.length > 40 ? `${single.slice(0, 39)}…` : single}`;
}
export function createAgentCommand(deps) {
    const loader = deps.loadCopies ?? ((cwd, options) => loadAgentSourceCopies(cwd, { projectTrusted: options.projectTrusted }));
    const syncLoader = deps.loadCopiesSync ?? ((cwd, options) => loadAgentSourceCopiesSync(cwd, { projectTrusted: options.projectTrusted }));
    const reloadRoles = deps.reloadRoles ?? ((cwd, options) => reloadCustomAgents(cwd, { projectTrusted: options.projectTrusted }));
    const resolveModelFn = deps.resolveModelFn ?? resolveModel;
    const getDefaultMaxTurnsFn = deps.getDefaultMaxTurnsFn ?? getDefaultMaxTurns;
    let binding;
    let requestSeq = 0;
    function makeBinding(identity) {
        return {
            key: bindingKey(identity),
            nonce: randomUUID(),
            sessionId: identity.sessionId,
            cwd: identity.cwd,
            projectTrusted: identity.projectTrusted,
        };
    }
    function ensureHandlerBinding(identity) {
        const key = bindingKey(identity);
        if (!binding || binding.key !== key) {
            binding = makeBinding(identity);
            requestSeq++;
        }
        return binding;
    }
    function stillBound(ctx, expected) {
        if (binding !== expected)
            return false;
        const identity = deriveIdentity(ctx);
        return Boolean(identity && bindingKey(identity) === expected.key);
    }
    function roleTargetContext(ctx, expected) {
        const cwd = typeof ctx?.cwd === "string" && ctx.cwd ? ctx.cwd : expected.cwd;
        let projectTrusted = expected.projectTrusted;
        try {
            if (ctx && typeof ctx.isProjectTrusted === "function") {
                projectTrusted = ctx.isProjectTrusted() === true;
            }
        }
        catch {
            projectTrusted = false;
        }
        let hostModelOverride;
        try {
            hostModelOverride = loadSettings(cwd, { projectTrusted }).subagentModel;
        }
        catch {
            hostModelOverride = undefined;
        }
        let parentThinking;
        try {
            parentThinking = (typeof ctx?.thinkingLevel === "string" ? ctx.thinkingLevel : undefined)
                ?? deps.pi?.getThinkingLevel?.();
        }
        catch {
            parentThinking = undefined;
        }
        return {
            parentModel: ctx?.model,
            parentThinking,
            hostModelOverride,
            registry: ctx?.modelRegistry,
        };
    }
    async function freshSnapshot(ctx, expected) {
        const copies = await loader(expected.cwd, { projectTrusted: expected.projectTrusted });
        return buildRoleTargetSnapshot(copies, expected.nonce, roleTargetContext(ctx, expected));
    }
    async function loadSnapshotForOperation(ctx, expected) {
        try {
            return await freshSnapshot(ctx, expected);
        }
        catch (error) {
            ctx?.ui?.notify?.(`Cannot load agent roles: ${error instanceof Error ? error.message : String(error)}`, "error");
            return undefined;
        }
    }
    function modeBlocked(ctx, expected) {
        let mode = "normal";
        try {
            mode = deps.getSessionMode?.(expected.sessionId) ?? "normal";
        }
        catch {
            mode = "corrupt";
        }
        if (mode === "plan") {
            ctx?.ui?.notify?.("Plan Mode blocks /agent dispatch. Exit Plan Mode first (/plan exit); no agent was dispatched.", "warning");
            return true;
        }
        if (mode !== "normal") {
            ctx?.ui?.notify?.("Session mode is corrupt or unreadable; /agent dispatch is blocked until the trusted user chooses a mode.", "error");
            return true;
        }
        return false;
    }
    function effectiveSelectionForCopy(ctx, target, copy) {
        let resolvedConfig;
        try {
            resolvedConfig = resolveAgentInvocationConfig(copy.config, {});
        }
        catch (error) {
            return { ok: false, reason: error instanceof Error ? error.message : String(error) };
        }
        const expected = binding ?? { key: "", nonce: "", sessionId: "", cwd: typeof ctx?.cwd === "string" ? ctx.cwd : "", projectTrusted: ctx?.isProjectTrusted?.() === true };
        const context = roleTargetContext(ctx, expected);
        const selection = resolveEffectiveModelSelection({
            roleName: target.name,
            agentModel: copy.config.model,
            agentThinking: copy.config.thinking,
            hostModelOverride: context.hostModelOverride,
            parentModel: context.parentModel,
            parentThinking: context.parentThinking,
            registry: context.registry,
        });
        if (!selection.ok)
            return { ok: false, reason: selection.reason };
        return { ok: true, resolvedConfig, selection };
    }
    function validateTargetForDispatch(ctx, target, snapshot) {
        if (target.status !== "effective" || !target.selectable) {
            return { ok: false, reason: `role "${target.name}" is ${target.status}${target.reason ? `: ${target.reason}` : ""}` };
        }
        const copy = findRoleSourceCopy(snapshot, target);
        if (!copy)
            return { ok: false, reason: `role "${target.name}" is unavailable` };
        if (copy.config.enabled === false)
            return { ok: false, reason: `role "${target.name}" is disabled` };
        const effective = effectiveSelectionForCopy(ctx, target, copy);
        if (!effective.ok)
            return { ok: false, reason: effective.reason };
        const selection = effective.selection;
        if (target.model && target.model !== selection.modelRef) {
            return { ok: false, reason: `role "${target.name}" model changed: preview ${target.model}, actual ${selection.modelRef}` };
        }
        if (target.modelMode && target.modelMode !== selection.modelMode) {
            return { ok: false, reason: `role "${target.name}" model source changed: preview ${target.modelMode}, actual ${selection.modelMode}` };
        }
        if ((target.reasoning ?? undefined) !== (selection.reasoning ?? undefined)) {
            return { ok: false, reason: `role "${target.name}" reasoning changed: preview ${target.reasoning ?? "inherit"}, actual ${selection.reasoning ?? "inherit"}` };
        }
        return { ok: true, roleName: target.name, copy, selection };
    }
    function spawnSingleBackground(ctx, target, roleName, task, submissionKey, copy, preStartCheck) {
        const effective = effectiveSelectionForCopy(ctx, target, copy);
        if (!effective.ok)
            return { ok: false, error: effective.reason };
        const { resolvedConfig, selection } = effective;
        // Only explicit/pinned selections are forwarded as task input. Inherited
        // host/parent selections are resolved by the manager/runner from live state.
        const explicitModelInput = resolvedConfig.modelInput;
        const model = explicitModelInput && selection.modelMode !== "inherit" ? selection.model : undefined;
        const thinking = resolvedConfig.thinking;
        const inheritContext = resolvedConfig.inheritContext;
        const isolated = resolvedConfig.isolated;
        const isolation = resolvedConfig.isolation;
        const effectiveMaxTurns = normalizeMaxTurns(resolvedConfig.maxTurns ?? getDefaultMaxTurnsFn());
        const parentModelId = ctx.model?.id;
        const effectiveModelId = selection.modelId;
        const modelName = explicitModelInput && effectiveModelId && effectiveModelId !== parentModelId
            ? (selection.model.name ?? effectiveModelId).replace(/^Claude\s+/i, "").toLowerCase()
            : undefined;
        const invocation = {
            modelName,
            thinking,
            maxTurns: normalizeMaxTurns(resolvedConfig.maxTurns),
            isolated,
            inheritContext,
            runInBackground: true,
            isolation,
        };
        const description = describeSlashTask(task);
        const { state: activityState, callbacks: activityCallbacks } = createActivityTracker(effectiveMaxTurns);
        const spawnOptions = {
            ...buildSpawnOptions({
                description,
                model,
                ...(explicitModelInput ? { modelInput: explicitModelInput } : {}),
                maxTurns: effectiveMaxTurns,
                isolated,
                inheritContext,
                thinking,
                isolation,
                invocation,
            }),
            isBackground: true,
            origin: "agent",
            preStartCheck,
            ...activityCallbacks,
        };
        deps.liveWidgets?.setUICtx?.(ctx.ui);
        let id;
        try {
            id = deps.manager.spawn(deps.pi, ctx, roleName, task, spawnOptions);
        }
        catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
        // Mirror the ordinary background path: stream session output once created.
        setupSessionCallbacks(spawnOptions, (session) => {
            const rec = deps.manager.getRecord?.(id);
            if (rec?.outputFile) {
                rec.outputCleanup = streamToOutputFile(session, rec.outputFile, id, ctx.cwd);
            }
        });
        // Single ordinary background agent: never join a batch/swarm/crew.
        const record = deps.manager.getRecord?.(id);
        if (record) {
            record.joinMode = "async";
            record.toolCallId = `slash-agent:${submissionKey}`;
            try {
                const outputFile = createOutputFilePath(ctx.cwd, id, ctx.sessionManager?.getSessionId?.() ?? "session");
                record.outputFile = outputFile;
                writeInitialEntry(outputFile, id, task, ctx.cwd);
            }
            catch {
                // Output streaming is best-effort and must not fail an admitted dispatch.
            }
        }
        deps.agentActivity?.set(id, activityState);
        deps.liveWidgets?.ensureTimer();
        deps.liveWidgets?.debouncedUpdate();
        deps.pi.events?.emit?.("subagents:created", { id, type: roleName, description, isBackground: true });
        return { ok: true, id, queued: record?.status === "queued", description };
    }
    async function revalidateAfterConfirmation(ctx, expected, selectedId, expectedDigest) {
        try {
            await reloadRoles(expected.cwd, { projectTrusted: expected.projectTrusted });
        }
        catch (error) {
            return { ok: false, reason: `cannot reload roles: ${error instanceof Error ? error.message : String(error)}` };
        }
        if (!stillBound(ctx, expected))
            return { ok: false, reason: "session, workspace or trust changed during confirmation" };
        const snapshot = await loadSnapshotForOperation(ctx, expected);
        if (!snapshot)
            return { ok: false, reason: "roles could not be re-read" };
        if (!stillBound(ctx, expected))
            return { ok: false, reason: "session, workspace or trust changed during confirmation" };
        const current = snapshot.byId.get(selectedId);
        if (!current)
            return { ok: false, reason: "selected role changed or was removed; selection is stale" };
        if (!current.selectable)
            return { ok: false, reason: `selected role is now ${current.status}${current.reason ? `: ${current.reason}` : ""}` };
        if (expectedDigest && current.digest !== expectedDigest) {
            return { ok: false, reason: "role snapshot changed after preview; confirmation is stale" };
        }
        if (modeBlocked(ctx, expected))
            return { ok: false, reason: "session mode changed" };
        const validation = validateTargetForDispatch(ctx, current, snapshot);
        if (!validation.ok)
            return { ok: false, reason: validation.reason };
        return { ok: true, target: current, snapshot, copy: validation.copy };
    }
    const controller = {
        bindSession(ctx) {
            const identity = deriveIdentity(ctx);
            if (!identity) {
                if (binding) {
                    binding = undefined;
                    requestSeq++;
                }
                return;
            }
            const key = bindingKey(identity);
            if (!binding || binding.key !== key) {
                binding = makeBinding(identity);
                requestSeq++;
            }
        },
        invalidate(_reason) {
            binding = undefined;
            requestSeq++;
        },
        async getArgumentCompletions(prefix) {
            const expected = binding;
            if (!expected)
                return [];
            const seq = ++requestSeq;
            try {
                const copies = await loader(expected.cwd, { projectTrusted: expected.projectTrusted });
                if (seq !== requestSeq || binding !== expected)
                    return [];
                const snapshot = buildRoleTargetSnapshot(copies, expected.nonce, roleTargetContext(undefined, expected));
                return roleTargetsForCompletion(snapshot, prefix);
            }
            catch {
                return [];
            }
        },
        async handler(args, ctx) {
            const ui = ctx?.ui;
            if (!ctx || ctx.hasUI !== true || !ui || typeof ui.select !== "function" || typeof ui.input !== "function" || typeof ui.notify !== "function") {
                try {
                    ui?.notify?.("Interactive UI is required for /agent; no agent was dispatched.", "error");
                }
                catch { /* headless */ }
                return;
            }
            const identity = deriveIdentity(ctx);
            if (!identity) {
                ui.notify("Cannot prove the trusted session and workspace for /agent; no agent was dispatched.", "error");
                return;
            }
            const expected = ensureHandlerBinding(identity);
            if (modeBlocked(ctx, expected))
                return;
            try {
                await reloadRoles(expected.cwd, { projectTrusted: expected.projectTrusted });
            }
            catch (error) {
                ui.notify(`Cannot load agent roles: ${error instanceof Error ? error.message : String(error)}`, "error");
                return;
            }
            if (!stillBound(ctx, expected)) {
                ui.notify("Session, workspace or trust changed; run /agent again.", "warning");
                return;
            }
            const snapshot = await loadSnapshotForOperation(ctx, expected);
            if (!snapshot)
                return;
            if (!stillBound(ctx, expected)) {
                ui.notify("Session, workspace or trust changed; run /agent again.", "warning");
                return;
            }
            const trimmedArgs = typeof args === "string" ? args.trim() : "";
            let selected;
            if (!trimmedArgs) {
                const rows = roleTargetSelectorOptions(snapshot);
                if (rows.length === 0) {
                    ui.notify("No agent roles are available in this session.", "warning");
                    return;
                }
                const choice = await ui.select("/agent — choose an agent role", rows.map(row => row.label));
                if (!stillBound(ctx, expected)) {
                    ui.notify("Session, workspace or trust changed; run /agent again.", "warning");
                    return;
                }
                if (choice === undefined || choice === null) {
                    ui.notify("Agent selection cancelled; no agent was dispatched.", "info");
                    return;
                }
                const row = rows.find(item => item.label === choice);
                if (!row) {
                    ui.notify("Unknown agent selection; run /agent again.", "warning");
                    return;
                }
                if (!row.target.selectable) {
                    ui.notify(`Cannot dispatch ${row.target.name}: ${row.target.status}${row.target.reason ? ` — ${row.target.reason}` : ""}.`, "warning");
                    return;
                }
                selected = row.target;
            }
            else {
                const exact = snapshot.byId.get(trimmedArgs);
                if (!exact) {
                    const looksLikeId = /^(project|global|builtin):[^@]+@[0-9a-f]{12}$/.test(trimmedArgs);
                    if (looksLikeId) {
                        ui.notify("Agent selection is stale or unknown; run /agent again and choose from the current list.", "warning");
                    }
                    else {
                        const matches = snapshot.targets.filter(target => target.selectable && target.name.toLowerCase().startsWith(trimmedArgs.toLowerCase())).map(target => target.displayLabel);
                        ui.notify(`Manual role names are not dispatched. Run /agent and choose from the list or completion${matches.length ? ` (matches: ${matches.join(", ")})` : ""}.`, "warning");
                    }
                    return;
                }
                if (!exact.selectable) {
                    ui.notify(`Cannot dispatch ${exact.name}: ${exact.status}${exact.reason ? ` — ${exact.reason}` : ""}.`, "warning");
                    return;
                }
                selected = exact;
            }
            const taskRaw = await ui.input(`Task for ${selected.name} (${selected.displayLabel.split(" · ")[0]})`, "Describe the task for the background agent");
            if (!stillBound(ctx, expected)) {
                ui.notify("Session, workspace or trust changed; run /agent again.", "warning");
                return;
            }
            if (taskRaw === undefined || taskRaw === null) {
                ui.notify("Dispatch cancelled; no agent was dispatched.", "info");
                return;
            }
            const task = typeof taskRaw === "string" ? taskRaw.trim() : "";
            if (!task) {
                ui.notify("Dispatch cancelled: task must not be empty.", "warning");
                return;
            }
            // Revalidate role content/permissions and model before showing the preview.
            try {
                await reloadRoles(expected.cwd, { projectTrusted: expected.projectTrusted });
            }
            catch (error) {
                ui.notify(`Cannot reload agent roles: ${error instanceof Error ? error.message : String(error)}`, "error");
                return;
            }
            if (!stillBound(ctx, expected)) {
                ui.notify("Session, workspace or trust changed; run /agent again.", "warning");
                return;
            }
            if (modeBlocked(ctx, expected))
                return;
            const previewSnapshot = await loadSnapshotForOperation(ctx, expected);
            if (!previewSnapshot)
                return;
            if (!stillBound(ctx, expected)) {
                ui.notify("Session, workspace or trust changed; run /agent again.", "warning");
                return;
            }
            const previewTarget = previewSnapshot.byId.get(selected.id);
            if (!previewTarget || !previewTarget.selectable || (selected.digest && previewTarget.digest !== selected.digest)) {
                ui.notify(`Agent role changed or became unavailable after selection${previewTarget?.reason ? `: ${previewTarget.reason}` : ""}; run /agent again.`, "warning");
                return;
            }
            const previewValidation = validateTargetForDispatch(ctx, previewTarget, previewSnapshot);
            if (!previewValidation.ok) {
                ui.notify(`Cannot dispatch ${previewTarget.name}: ${previewValidation.reason}.`, "error");
                return;
            }
            ui.notify(formatRoleTargetPreview(previewTarget, {
                task,
                sessionId: expected.sessionId,
                cwd: expected.cwd,
                hostModel: hostModelLabel(ctx.model),
            }), "info");
            const decision = await ui.select(`Dispatch ${previewTarget.name} (${previewTarget.displayLabel.split(" · ")[0]}) in background? Default is Cancel.`, [CONFIRM_CANCEL, CONFIRM_DISPATCH]);
            if (!stillBound(ctx, expected)) {
                ui.notify("Session, workspace or trust changed during confirmation; dispatch blocked.", "warning");
                return;
            }
            if (decision !== CONFIRM_DISPATCH) {
                ui.notify("Dispatch cancelled; no agent was dispatched.", "info");
                return;
            }
            // Strict post-confirm revalidation: version, permissions, session, trust, mode.
            const revalidated = await revalidateAfterConfirmation(ctx, expected, selected.id, previewTarget.digest);
            if (!revalidated.ok) {
                ui.notify(`Dispatch blocked: ${revalidated.reason}. Run /agent again to reselect.`, "warning");
                return;
            }
            if (!stillBound(ctx, expected)) {
                ui.notify("Session, workspace or trust changed before dispatch; dispatch blocked.", "warning");
                return;
            }
            const finalCopy = findRoleSourceCopy(revalidated.snapshot, revalidated.target) ?? revalidated.copy;
            const preStartCheck = () => {
                if (binding !== expected)
                    return "session binding changed before dispatch; run /agent again";
                const currentIdentity = deriveIdentity(ctx);
                if (!currentIdentity || bindingKey(currentIdentity) !== expected.key) {
                    return "session, workspace or trust changed before dispatch; run /agent again";
                }
                let currentMode = "normal";
                try {
                    currentMode = deps.getSessionMode?.(expected.sessionId) ?? "normal";
                }
                catch {
                    currentMode = "corrupt";
                }
                if (currentMode !== "normal")
                    return `session mode changed to ${currentMode} before dispatch`;
                try {
                    const copies = syncLoader(expected.cwd, { projectTrusted: expected.projectTrusted });
                    const currentSnapshot = buildRoleTargetSnapshot(copies, expected.nonce, roleTargetContext(ctx, expected));
                    const currentTarget = currentSnapshot.byId.get(revalidated.target.id);
                    if (!currentTarget || !currentTarget.selectable) {
                        return "role changed, became shadowed/disabled/invalid or unavailable before dispatch";
                    }
                    if (currentTarget.contentHash !== revalidated.target.contentHash
                        || (currentTarget.digest && revalidated.target.digest && currentTarget.digest !== revalidated.target.digest)) {
                        return "role snapshot changed before dispatch";
                    }
                    const currentValidation = validateTargetForDispatch(ctx, currentTarget, currentSnapshot);
                    if (!currentValidation.ok)
                        return currentValidation.reason;
                }
                catch {
                    return "role revalidation failed before dispatch";
                }
                return undefined;
            };
            const immediateBlock = preStartCheck();
            if (immediateBlock) {
                ui.notify(`Dispatch blocked: ${immediateBlock}.`, "warning");
                return;
            }
            const submissionKey = deps.newSubmissionKey?.() ?? randomUUID();
            const result = spawnSingleBackground(ctx, revalidated.target, revalidated.target.name, task, submissionKey, finalCopy, preStartCheck);
            if (!result.ok) {
                ui.notify(`Dispatch blocked: ${result.error}`, "error");
                return;
            }
            ui.notify(`Dispatched ${revalidated.target.name} in background (ID: ${result.id}, status: ${result.queued ? "queued" : "running"}).\n` +
                `Use send_subagent_message or get_subagent_result with this ID.`, "info");
        },
    };
    return controller;
}
export function registerAgentCommand(pi, deps) {
    const controller = createAgentCommand(deps);
    pi.registerCommand("agent", {
        description: "Discover, preview, confirm and dispatch one trusted role as a background agent",
        getArgumentCompletions: (prefix) => controller.getArgumentCompletions(prefix),
        handler: (args, ctx) => controller.handler(args, ctx),
    });
    pi.on("session_start", (_event, ctx) => { controller.bindSession(ctx); });
    pi.on("session_before_switch", () => { controller.invalidate("session switch"); });
    pi.on("session_before_fork", () => { controller.invalidate("session fork"); });
    pi.on("session_tree", () => { controller.invalidate("session tree navigation"); });
    pi.on("session_shutdown", () => { controller.invalidate("session shutdown"); });
    return controller;
}
