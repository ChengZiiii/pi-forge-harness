/**
 * /agent — native slash discovery, selection, preview, confirmation and
 * single background dispatch for trusted role copies.
 *
 * Discovery/selection/preview/cancel never mutate role files, write to role
 * configuration, dispatch agents, or call the model. Dispatch reuses the
 * ordinary Agent single-background path and AgentManager.spawn admission.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { currentTrust } from "../current-trust.js";
import type { AgentManager } from "../agent-manager.js";
import { reloadCustomAgents } from "../agent-registry.js";
import { getDefaultMaxTurns, normalizeMaxTurns } from "../agent-runner.js";
import { loadAgentSourceCopies, loadAgentSourceCopiesSync, type AgentSourceCopies } from "../custom-agents.js";
import { resolveAgentInvocationConfig, resolveEffectiveModelSelection } from "../invocation-config.js";
import { isFullYolo, permissionEpoch, resolvePermission } from "../forge/permission-mode.js";
import { resolveModel } from "../model-resolver.js";
import { loadSettings } from "../settings.js";
import { createOutputFilePath, streamToOutputFile, writeInitialEntry } from "../output-file.js";
import {
  buildRoleTargetSnapshot,
  findRoleSourceCopy,
  formatRoleTargetPreview,
  roleTargetSelectorOptions,
  roleTargetsForCompletion,
  type RoleTarget,
  type RoleTargetContext,
  type RoleTargetSnapshot,
} from "../role-targets.js";
import { createActivityTracker } from "../tool-result-helpers.js";
import { buildSpawnOptions, setupSessionCallbacks } from "../tools/agent.js";
import type { AgentActivity } from "../ui/agent-ui-types.js";
import type { AgentRecord, SubagentType } from "../types.js";
import type { AgentSourceCopy } from "../custom-agents.js";
import { randomUUID } from "node:crypto";

export interface AgentCommandDeps {
  pi: ExtensionAPI;
  manager: AgentManager;
  liveWidgets?: { ensureTimer: () => void; debouncedUpdate: () => void; setUICtx?: (ui: any) => void };
  agentActivity?: Map<string, AgentActivity>;
  // Kept for parity with the ordinary dispatch context; slash dispatch never batches.
  batchOrchestrator?: { addToBatch: (...args: any[]) => void };
  scheduler?: unknown;
  loadCopies?: (cwd: string, options: { projectTrusted: boolean }) => Promise<AgentSourceCopies>;
  loadCopiesSync?: (cwd: string, options: { projectTrusted: boolean }) => AgentSourceCopies;
  reloadRoles?: (cwd: string, options: { projectTrusted: boolean }) => Promise<void>;
  getSessionMode?: (sessionId: string) => "normal" | "plan" | "corrupt";
  resolveModelFn?: typeof resolveModel;
  newSubmissionKey?: () => string;
  getDefaultMaxTurnsFn?: () => number | undefined;
}

interface SessionBinding {
  ctx: unknown;
  key: string;
  nonce: string;
  sessionId: string;
  cwd: string;
  projectTrusted: boolean;
}

interface CommandIdentity {
  sessionId: string;
  cwd: string;
  projectTrusted: boolean;
}

export interface AgentCompletionItem {
  value: string;
  label: string;
  description?: string;
}

export interface AgentCommandController {
  bindSession(ctx: unknown): void;
  invalidate(reason?: string): void;
  getArgumentCompletions(prefix: string): Promise<AgentCompletionItem[]>;
  handler(args: string, ctx: any): Promise<void>;
}

const CONFIRM_DISPATCH = "Confirm background dispatch";
const CONFIRM_CANCEL = "Cancel";

function deriveIdentity(ctx: any): CommandIdentity | undefined {
  try {
    const sessionId = ctx?.sessionManager?.getSessionId?.();
    const cwd = ctx?.cwd;
    const trustFn = ctx?.isProjectTrusted;
    if (typeof sessionId !== "string" || !sessionId || typeof cwd !== "string" || !cwd) return undefined;
    if (typeof trustFn !== "function") return undefined;
    return { sessionId, cwd, projectTrusted: currentTrust(ctx) };
  } catch {
    return undefined;
  }
}

function bindingKey(identity: CommandIdentity): string {
  return JSON.stringify([identity.sessionId, identity.cwd, identity.projectTrusted]);
}

function hostModelLabel(model: any): string | undefined {
  if (!model) return undefined;
  const provider = typeof model.provider === "string" ? model.provider : undefined;
  const id = typeof model.id === "string" ? model.id : undefined;
  if (provider && id) return `${provider}/${id}`;
  return id ?? provider;
}

function describeSlashTask(task: string): string {
  const single = task.replace(/\s+/g, " ").trim();
  return `Slash /agent: ${single.length > 40 ? `${single.slice(0, 39)}…` : single}`;
}

export function createAgentCommand(deps: AgentCommandDeps): AgentCommandController {
  const loader = deps.loadCopies ?? ((cwd, options) => loadAgentSourceCopies(cwd, { projectTrusted: options.projectTrusted }));
  const syncLoader = deps.loadCopiesSync ?? ((cwd, options) => loadAgentSourceCopiesSync(cwd, { projectTrusted: options.projectTrusted }));
  const reloadRoles = deps.reloadRoles ?? ((cwd, options) => reloadCustomAgents(cwd, { projectTrusted: options.projectTrusted }));
  const resolveModelFn = deps.resolveModelFn ?? resolveModel;
  const getDefaultMaxTurnsFn = deps.getDefaultMaxTurnsFn ?? getDefaultMaxTurns;
  let binding: SessionBinding | undefined;
  let requestSeq = 0;

  function makeBinding(identity: CommandIdentity, ctx: unknown): SessionBinding {
    return {
      ctx,
      key: bindingKey(identity),
      nonce: randomUUID(),
      sessionId: identity.sessionId,
      cwd: identity.cwd,
      projectTrusted: identity.projectTrusted,
    };
  }

  function ensureHandlerBinding(identity: CommandIdentity, ctx: unknown): SessionBinding {
    const key = bindingKey(identity);
    if (!binding || binding.key !== key) {
      binding = makeBinding(identity, ctx);
      requestSeq++;
    }
    return binding;
  }

  function stillBound(ctx: any, expected: SessionBinding): boolean {
    if (binding !== expected) return false;
    const identity = deriveIdentity(ctx);
    return Boolean(identity && bindingKey(identity) === expected.key);
  }

  function roleTargetContext(ctx: any, expected: SessionBinding): RoleTargetContext {
    const cwd = typeof ctx?.cwd === "string" && ctx.cwd ? ctx.cwd : expected.cwd;
    const projectTrusted = expected.projectTrusted && currentTrust(ctx ?? expected.ctx);
    let hostModelOverride: string | undefined;
    try {
      hostModelOverride = loadSettings(cwd, { projectTrusted }).subagentModel;
    } catch {
      hostModelOverride = undefined;
    }
    let parentThinking: string | undefined;
    try {
      parentThinking = (typeof ctx?.thinkingLevel === "string" ? ctx.thinkingLevel : undefined)
        ?? deps.pi?.getThinkingLevel?.();
    } catch {
      parentThinking = undefined;
    }
    return {
      parentModel: ctx?.model,
      parentThinking,
      hostModelOverride,
      registry: ctx?.modelRegistry,
    };
  }

  async function freshSnapshot(ctx: any, expected: SessionBinding): Promise<RoleTargetSnapshot> {
    const copies = await loader(expected.cwd, { projectTrusted: expected.projectTrusted });
    return buildRoleTargetSnapshot(copies, expected.nonce, roleTargetContext(ctx, expected));
  }

  async function loadSnapshotForOperation(ctx: any, expected: SessionBinding): Promise<RoleTargetSnapshot | undefined> {
    try {
      return await freshSnapshot(ctx, expected);
    } catch (error) {
      ctx?.ui?.notify?.(`Cannot load agent roles: ${error instanceof Error ? error.message : String(error)}`, "error");
      return undefined;
    }
  }

  function modeBlocked(ctx: any, expected: SessionBinding): boolean {
    let mode: string = "normal";
    try {
      mode = deps.getSessionMode?.(expected.sessionId) ?? "normal";
    } catch {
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

  function effectiveSelectionForCopy(ctx: any, target: RoleTarget, copy: AgentSourceCopy):
    | { ok: true; resolvedConfig: ReturnType<typeof resolveAgentInvocationConfig>; selection: Extract<ReturnType<typeof resolveEffectiveModelSelection>, { ok: true }> }
    | { ok: false; reason: string } {
    let resolvedConfig: ReturnType<typeof resolveAgentInvocationConfig>;
    try {
      resolvedConfig = resolveAgentInvocationConfig(copy.config, {});
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) };
    }
    const expected = binding ?? { ctx, key: "", nonce: "", sessionId: "", cwd: typeof ctx?.cwd === "string" ? ctx.cwd : "", projectTrusted: currentTrust(ctx) };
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
    if (!selection.ok) return { ok: false, reason: selection.reason };
    return { ok: true, resolvedConfig, selection };
  }

  function validateTargetForDispatch(ctx: any, target: RoleTarget, snapshot: RoleTargetSnapshot): { ok: true; roleName: string; copy: AgentSourceCopy; selection: Extract<ReturnType<typeof resolveEffectiveModelSelection>, { ok: true }> } | { ok: false; reason: string } {
    if (target.status !== "effective" || !target.selectable) {
      return { ok: false, reason: `role "${target.name}" is ${target.status}${target.reason ? `: ${target.reason}` : ""}` };
    }
    const copy = findRoleSourceCopy(snapshot, target);
    if (!copy) return { ok: false, reason: `role "${target.name}" is unavailable` };
    if (copy.config.enabled === false) return { ok: false, reason: `role "${target.name}" is disabled` };
    const effective = effectiveSelectionForCopy(ctx, target, copy);
    if (!effective.ok) return { ok: false, reason: effective.reason };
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

  function spawnSingleBackground(ctx: any, target: RoleTarget, roleName: string, task: string, submissionKey: string, copy: AgentSourceCopy, preStartCheck: () => string | void): {
    ok: true; id: string; queued: boolean; description: string;
  } | { ok: false; error: string } {
    const effective = effectiveSelectionForCopy(ctx, target, copy);
    if (!effective.ok) return { ok: false, error: effective.reason };
    const { resolvedConfig, selection } = effective;
    // Only explicit/pinned selections are forwarded as task input. Inherited
    // host/parent selections are resolved by the manager/runner from live state.
    const explicitModelInput = resolvedConfig.modelInput;
    const model = explicitModelInput && selection.modelMode !== "inherit" ? (selection.model as any) : undefined;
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
    if (!target.configDigest) return { ok: false, error: "selected role identity is unavailable" };
    const spawnOptions: any = {
      expectedRoleIdentity: { source: target.source, configDigest: target.configDigest },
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
      origin: "agent" as const,
      preStartCheck,
      ...activityCallbacks,
    };
    deps.liveWidgets?.setUICtx?.(ctx.ui);
    let id: string;
    try {
      id = deps.manager.spawn(deps.pi, ctx, roleName as SubagentType, task, spawnOptions);
    } catch (error) {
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
    const record: AgentRecord | undefined = deps.manager.getRecord?.(id);
    if (record) {
      record.joinMode = "async";
      record.toolCallId = `slash-agent:${submissionKey}`;
      try {
        const outputFile = createOutputFilePath(ctx.cwd, id, ctx.sessionManager?.getSessionId?.() ?? "session");
        record.outputFile = outputFile;
        writeInitialEntry(outputFile, id, task, ctx.cwd);
      } catch {
        // Output streaming is best-effort and must not fail an admitted dispatch.
      }
    }
    deps.agentActivity?.set(id, activityState);
    deps.liveWidgets?.ensureTimer();
    deps.liveWidgets?.debouncedUpdate();
    deps.pi.events?.emit?.("subagents:created", { id, type: roleName, description, isBackground: true });
    return { ok: true, id, queued: record?.status === "queued", description };
  }

  async function revalidateAfterConfirmation(
    ctx: any,
    expected: SessionBinding,
    selectedId: string,
    expectedDigest: string | undefined,
  ): Promise<{ ok: true; target: RoleTarget; snapshot: RoleTargetSnapshot; copy: AgentSourceCopy } | { ok: false; reason: string }> {
    try {
      await reloadRoles(expected.cwd, { projectTrusted: expected.projectTrusted });
    } catch (error) {
      return { ok: false, reason: `cannot reload roles: ${error instanceof Error ? error.message : String(error)}` };
    }
    if (!stillBound(ctx, expected)) return { ok: false, reason: "session, workspace or trust changed during confirmation" };
    const snapshot = await loadSnapshotForOperation(ctx, expected);
    if (!snapshot) return { ok: false, reason: "roles could not be re-read" };
    if (!stillBound(ctx, expected)) return { ok: false, reason: "session, workspace or trust changed during confirmation" };
    const current = snapshot.byId.get(selectedId);
    if (!current) return { ok: false, reason: "selected role changed or was removed; selection is stale" };
    if (!current.selectable) return { ok: false, reason: `selected role is now ${current.status}${current.reason ? `: ${current.reason}` : ""}` };
    if (expectedDigest && current.digest !== expectedDigest) {
      return { ok: false, reason: "role snapshot changed after preview; confirmation is stale" };
    }
    if (modeBlocked(ctx, expected)) return { ok: false, reason: "session mode changed" };
    const validation = validateTargetForDispatch(ctx, current, snapshot);
    if (!validation.ok) return { ok: false, reason: validation.reason };
    return { ok: true, target: current, snapshot, copy: validation.copy };
  }

  const controller: AgentCommandController = {
    bindSession(ctx: unknown): void {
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
        binding = makeBinding(identity, ctx);
        requestSeq++;
      }
    },

    invalidate(_reason?: string): void {
      binding = undefined;
      requestSeq++;
    },

    async getArgumentCompletions(prefix: string): Promise<AgentCompletionItem[]> {
      const expected = binding;
      if (!expected || !stillBound(expected.ctx, expected)) return [];
      const seq = ++requestSeq;
      try {
        const copies = await loader(expected.cwd, { projectTrusted: expected.projectTrusted });
        if (seq !== requestSeq || !stillBound(expected.ctx, expected)) return [];
        const snapshot = buildRoleTargetSnapshot(copies, expected.nonce, roleTargetContext(undefined, expected));
        return roleTargetsForCompletion(snapshot, prefix);
      } catch {
        return [];
      }
    },

    async handler(args: string, ctx: any): Promise<void> {
      const ui = ctx?.ui;
      if (!ctx || ctx.hasUI !== true || !ui || typeof ui.select !== "function" || typeof ui.input !== "function" || typeof ui.notify !== "function") {
        try { ui?.notify?.("Interactive UI is required for /agent; no agent was dispatched.", "error"); } catch { /* headless */ }
        return;
      }
      const identity = deriveIdentity(ctx);
      if (!identity) {
        ui.notify("Cannot prove the trusted session and workspace for /agent; no agent was dispatched.", "error");
        return;
      }
      const expected = ensureHandlerBinding(identity, ctx);
      const selectionEpoch = permissionEpoch(expected.sessionId, expected.cwd, expected.projectTrusted);
      if (modeBlocked(ctx, expected)) return;

      try {
        await reloadRoles(expected.cwd, { projectTrusted: expected.projectTrusted });
      } catch (error) {
        ui.notify(`Cannot load agent roles: ${error instanceof Error ? error.message : String(error)}`, "error");
        return;
      }
      if (!stillBound(ctx, expected)) {
        ui.notify("Session, workspace or trust changed; run /agent again.", "warning");
        return;
      }
      const snapshot = await loadSnapshotForOperation(ctx, expected);
      if (!snapshot) return;
      if (!stillBound(ctx, expected)) {
        ui.notify("Session, workspace or trust changed; run /agent again.", "warning");
        return;
      }

      const trimmedArgs = typeof args === "string" ? args.trim() : "";
      let selected: RoleTarget | undefined;

      if (!trimmedArgs) {
        const rows = roleTargetSelectorOptions(snapshot);
        if (rows.length === 0) {
          ui.notify("No agent roles are available in this session.", "warning");
          return;
        }
        const choice = await ui.select("/agent — choose an agent role", rows.map(row => row.label));
        if (permissionEpoch(expected.sessionId, expected.cwd) !== selectionEpoch) {
          ui.notify("Permission changed while selecting; run /agent again.", "warning");
          return;
        }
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
      } else {
        const exact = snapshot.byId.get(trimmedArgs);
        if (!exact) {
          const looksLikeId = /^(project|global|builtin):[^@]+@[0-9a-f]{12}$/.test(trimmedArgs);
          if (looksLikeId) {
            ui.notify("Agent selection is stale or unknown; run /agent again and choose from the current list.", "warning");
          } else {
            const matches = snapshot.targets.filter(target => target.selectable && target.name.toLowerCase().startsWith(trimmedArgs.toLowerCase())).map(target => target.displayLabel);
            ui.notify(
              `Manual role names are not dispatched. Run /agent and choose from the list or completion${matches.length ? ` (matches: ${matches.join(", ")})` : ""}.`,
              "warning",
            );
          }
          return;
        }
        if (!exact.selectable) {
          ui.notify(`Cannot dispatch ${exact.name}: ${exact.status}${exact.reason ? ` — ${exact.reason}` : ""}.`, "warning");
          return;
        }
        selected = exact;
      }

      if (permissionEpoch(expected.sessionId, expected.cwd) !== selectionEpoch) {
        ui.notify("Permission changed during selection; run /agent again.", "warning");
        return;
      }
      const taskRaw = await ui.input(`Task for ${selected.name} (${selected.displayLabel.split(" · ")[0]})`, "Describe the task for the background agent");
      if (permissionEpoch(expected.sessionId, expected.cwd) !== selectionEpoch) {
        ui.notify("Permission changed while entering the task; run /agent again.", "warning");
        return;
      }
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
      } catch (error) {
        ui.notify(`Cannot reload agent roles: ${error instanceof Error ? error.message : String(error)}`, "error");
        return;
      }
      if (!stillBound(ctx, expected)) {
        ui.notify("Session, workspace or trust changed; run /agent again.", "warning");
        return;
      }
      if (modeBlocked(ctx, expected)) return;
      const previewSnapshot = await loadSnapshotForOperation(ctx, expected);
      if (!previewSnapshot) return;
      if (!stillBound(ctx, expected)) {
        ui.notify("Session, workspace or trust changed; run /agent again.", "warning");
        return;
      }
      const previewTarget = previewSnapshot.byId.get(selected.id);
      if (!previewTarget || !previewTarget.selectable || (selected.digest && previewTarget.digest !== selected.digest)) {
        ui.notify(
          `Agent role changed or became unavailable after selection${previewTarget?.reason ? `: ${previewTarget.reason}` : ""}; run /agent again.`,
          "warning",
        );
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

      // New-scope full YOLO removes only the redundant dispatch approval
      // prompt. Explicit role selection, task entry, preview and every
      // post-selection/post-confirm revalidation and authorization check stay
      // unchanged; legacy narrow values and non-YOLO modes still ask.
      const permission = resolvePermission({
        sessionId: expected.sessionId,
        project: expected.cwd,
        projectTrusted: expected.projectTrusted,
      });
      const approvedEpoch = selectionEpoch;
      if (!isFullYolo(permission)) {
        const decision = await ui.select(
          `Dispatch ${previewTarget.name} (${previewTarget.displayLabel.split(" · ")[0]}) in background? Default is Cancel.`,
          [CONFIRM_CANCEL, CONFIRM_DISPATCH],
        );
        if (!stillBound(ctx, expected)) {
          ui.notify("Session, workspace or trust changed during confirmation; dispatch blocked.", "warning");
          return;
        }
        if (decision !== CONFIRM_DISPATCH) {
          ui.notify("Dispatch cancelled; no agent was dispatched.", "info");
          return;
        }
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
      const preStartCheck = (): string | void => {
        if (binding !== expected) return "session binding changed before dispatch; run /agent again";
        const currentIdentity = deriveIdentity(ctx);
        if (!currentIdentity || bindingKey(currentIdentity) !== expected.key) {
          return "session, workspace or trust changed before dispatch; run /agent again";
        }
        let currentMode: string = "normal";
        try { currentMode = deps.getSessionMode?.(expected.sessionId) ?? "normal"; }
        catch { currentMode = "corrupt"; }
        if (currentMode !== "normal") return `session mode changed to ${currentMode} before dispatch`;
        if (permissionEpoch(expected.sessionId, expected.cwd) !== approvedEpoch) {
          return "permission authorization changed after selection; run /agent again";
        }
        const livePermission = resolvePermission({
          sessionId: currentIdentity.sessionId,
          project: currentIdentity.cwd,
          projectTrusted: currentIdentity.projectTrusted,
        });
        if (livePermission.mode !== permission.mode || livePermission.source !== permission.source ||
            livePermission.legacy !== permission.legacy) {
          return "permission mode or trust changed before dispatch; run /agent again";
        }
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
          if (!currentValidation.ok) return currentValidation.reason;
        } catch {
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
      ui.notify(
        `Dispatched ${revalidated.target.name} in background (ID: ${result.id}, status: ${result.queued ? "queued" : "running"}).\n` +
        `Use send_subagent_message or get_subagent_result with this ID.`,
        "info",
      );
    },
  };
  return controller;
}

export function registerAgentCommand(pi: ExtensionAPI, deps: AgentCommandDeps): AgentCommandController {
  const controller = createAgentCommand(deps);
  pi.registerCommand("agent", {
    description: "Discover, preview, confirm and dispatch one trusted role as a background agent",
    getArgumentCompletions: (prefix: string) => controller.getArgumentCompletions(prefix),
    handler: (args: string, ctx: any) => controller.handler(args, ctx),
  });
  pi.on("session_start", (_event: unknown, ctx: any) => { controller.bindSession(ctx); });
  pi.on("session_before_switch", () => { controller.invalidate("session switch"); });
  pi.on("session_before_fork", () => { controller.invalidate("session fork"); });
  pi.on("session_tree", () => { controller.invalidate("session tree navigation"); });
  pi.on("session_shutdown", () => { controller.invalidate("session shutdown"); });
  return controller;
}
