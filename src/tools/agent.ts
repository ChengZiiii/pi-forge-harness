import type { Model, TextContent } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type AgentToolResult, defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { waitForPromiseOrAbort } from "../abort-wait.js";
import type { AgentManager } from "../agent-manager.js";
import { getDefaultJoinMode, getOrchestrationMode, isSchedulingBlocked, isSchedulingEnabled } from "../agent-registry.js";
import { resolveDispatchRole } from "../effective-roles.js";
import { isFullYolo, permissionEpoch, resolvePermission } from "../forge/permission-mode.js";
import { currentTrust } from "../current-trust.js";
import { t } from "../i18n.js";
import { getDefaultMaxTurns, normalizeMaxTurns } from "../agent-runner.js";
import { getAgentConfig } from "../agent-types.js";
import type { BatchOrchestrator } from "../batch-orchestrator.js";
import { recordDispatchDecision } from "../dispatch-history.js";
import { buildAgentEstimate } from "../estimate.js";
import { resolveAgentInvocationConfig, resolveJoinMode } from "../invocation-config.js";
import { logger } from "../logger.js";
import { checkDispatchAssociation, dispatchAssociation } from "../forge/workflows/work-context.js";
import { loadSettings } from "../settings.js";
import { modelRefOf, resolveModel } from "../model-resolver.js";
import { formatMidFanoutFailureReport, type OrchestrationDecision, resolveOrchestrationMode } from "../orchestration-dispatch.js";
import { createOutputFilePath, streamToOutputFile, writeInitialEntry } from "../output-file.js";
import {
  buildDetails, createActivityTracker, formatLifetimeTokens,
  getStatusNote, textResult,
} from "../tool-result-helpers.js";
import type { AgentInvocation, AgentRecord, IsolationMode, SubagentType, ThinkingLevel } from "../types.js";
import { buildInvocationTags, describeActivity, formatMs, formatTurns, getDisplayName, getPromptModeLabel } from "../ui/agent-format.js";
import type { AgentDetails, UICtx } from "../ui/agent-ui-types.js";
import { getSpinnerFrame } from "../ui/animation.js";
import type { Theme } from "../ui/theme.js";
import { Text } from "../ui/tui-shim.js";
import type { ToolContext } from "./context.js";

// ---- Extracted helpers (testable independently) ----

type AgentResultLike = Pick<AgentToolResult<unknown>, "content"> & { details?: unknown };

type CommonSpawnOptions = {
  description: string;
  model: Model<any> | undefined;
  modelInput?: string;
  maxTurns: number | undefined;
  maxSpendTokens?: number;
  isolated: boolean;
  inheritContext: boolean;
  thinking: ThinkingLevel | undefined;
  isolation: IsolationMode | undefined;
  invocation: AgentInvocation;
};

/**
 * Extracts the text from the first `text` content item in a tool result.
 *
 * @param result - Object containing a `content` array of content entries
 * @returns The `.text` of the first content item with `type === 'text'`, or an empty string if none is found
 */
function getFirstTextContent(result: Pick<AgentResultLike, "content">): string {
  const firstText = result.content.find((item): item is TextContent => item.type === "text");
  return firstText?.text ?? "";
}

/**
 * Format an agent tool result into a TUI Text block showing status, stats, and optional expanded output.
 *
 * @param result - The agent result containing `content` and optional `details` that drive the rendered output.
 * @param opts - Rendering options: `expanded` shows full (truncated) output lines, `isPartial` treats the result as streaming/partial.
 * @param theme - Theme used to style status, stats, and message lines.
 * @returns A `Text` instance containing the composed, styled representation of the agent result for TUI display.
 */
export function renderAgentResult(
  result: AgentResultLike,
  opts: { expanded: boolean; isPartial: boolean },
  theme: Theme,
): Text {
  const details = result.details as AgentDetails | undefined;
  if (!details) {
    return new Text(getFirstTextContent(result), 0, 0);
  }

  // Build "haiku · thinking: high · ⟳5≤30 · 3 tool uses · 33.8k tokens" stats string
  const stats = (d: AgentDetails) => {
    const parts: string[] = [];
    if (d.modelName) parts.push(d.modelName);
    if (d.tags) parts.push(...d.tags);
    if (d.turnCount != null && d.turnCount > 0) {
      parts.push(formatTurns(d.turnCount, d.maxTurns));
    }
    if (d.toolUses > 0) parts.push(`${d.toolUses} tool use${d.toolUses === 1 ? "" : "s"}`);
    if (d.tokens) parts.push(d.tokens);
    return parts.map(p => theme.fg("dim", p)).join(` ${theme.fg("dim", "·")} `);
  };

  // ---- While running (streaming) ----
  if (opts.isPartial || details.status === "running") {
    const frame = getSpinnerFrame(details.spinnerFrame ?? 0);
    const s = stats(details);
    let line = theme.fg("accent", frame) + (s ? ` ${s}` : "");
    line += `\n${theme.fg("dim", `  ⎿  ${details.activity ?? "thinking…"}`)}`;
    return new Text(line, 0, 0);
  }

  // ---- Background agent launched ----
  if (details.status === "background") {
    return new Text(theme.fg("dim", `  ⎿  Running in background (ID: ${details.agentId})`), 0, 0);
  }

  // ---- Completed / Steered ----
  if (details.status === "completed" || details.status === "steered") {
    const duration = formatMs(details.durationMs);
    const isSteered = details.status === "steered";
    const icon = isSteered ? theme.fg("warning", "✓") : theme.fg("success", "✓");
    const s = stats(details);
    let line = icon + (s ? ` ${s}` : "");
    line += ` ${theme.fg("dim", "·")} ${theme.fg("dim", duration)}`;

    // Validation badge
    if (details.validated !== undefined) {
      line += details.validated
        ? ` ${theme.fg("success", "✅")}`
        : ` ${theme.fg("error", "❌")}`;
    }

    if (opts.expanded) {
      const resultText = getFirstTextContent(result);
      if (resultText) {
        const lines = resultText.split("\n").slice(0, 50);
        const expandedParts: string[] = [];
        for (const l of lines) {
          expandedParts.push(`\n${theme.fg("dim", `  ${l}`)}`);
        }
        line += expandedParts.join("");
        if (resultText.split("\n").length > 50) {
          line += `\n${theme.fg("muted", "  ... (use get_subagent_result with verbose for full output)")}`;
        }
      }
    } else {
      const doneText = isSteered ? "Wrapped up (turn limit)" : "Done";
      line += `\n${theme.fg("dim", `  ⎿  ${doneText}`)}`;
    }
    return new Text(line, 0, 0);
  }

  // ---- Stopped (user-initiated abort) ----
  if (details.status === "stopped") {
    const s = stats(details);
    let line = theme.fg("dim", "■") + (s ? ` ${s}` : "");
    line += `\n${theme.fg("dim", "  ⎿  Stopped")}`;
    return new Text(line, 0, 0);
  }

  // ---- Error / Aborted (hard max_turns) ----
  const s = stats(details);
  let line = theme.fg("error", "✗") + (s ? ` ${s}` : "");

  if (details.status === "error") {
    line += `\n${theme.fg("error", `  ⎿  Error: ${details.error ?? "unknown"}`)}`;
  } else {
    line += `\n${theme.fg("warning", "  ⎿  Aborted (max turns exceeded)")}`;
  }

  return new Text(line, 0, 0);
}

/**
 * Map a CommonSpawnOptions object into the spawn API shape used by agent manager calls.
 *
 * @param input - Common spawn configuration (model, limits, isolation and invocation metadata)
 * @returns An object containing the normalized spawn fields: description, optional model, optional maxTurns, isolation flags, optional thinkingLevel, optional isolation mode, and the invocation metadata
 */
export function buildSpawnOptions(input: CommonSpawnOptions): {
  description: string;
  model?: Model<any>;
  modelInput?: string;
  maxTurns?: number;
  maxSpendTokens?: number;
  isolated: boolean;
  inheritContext: boolean;
  thinkingLevel?: ThinkingLevel;
  isolation?: IsolationMode;
  invocation: AgentInvocation;
} {
  return {
    description: input.description,
    model: input.model,
    ...(input.modelInput ? { modelInput: input.modelInput } : {}),
    maxTurns: input.maxTurns,
    ...(input.maxSpendTokens ? { maxSpendTokens: input.maxSpendTokens } : {}),
    isolated: input.isolated,
    inheritContext: input.inheritContext,
    thinkingLevel: input.thinking,
    isolation: input.isolation,
    invocation: input.invocation,
  };
}

/**
 * Materialize a non-single `OrchestrationDecision` into actual agent spawns
 * and return a single aggregated `textResult`.
 *
 * Strategy:
 * - Always spawn each member as a background agent (so the existing
 *   batch/swarm/group pipeline handles join coordination). The
 *   BatchOrchestrator routes members by `joinMode` (swarm | group | smart | async).
 * - When the caller's `runInBackground` is true, return immediately with a
 *   summary listing all spawned agent IDs. Members will be delivered via the
 *   normal group/swarm notification path when they complete.
 * - When the caller's `runInBackground` is false, await each member's
 *   `record.promise` and aggregate the results into a single text block.
 *
 * Pure orchestration glue — no I/O, no LLM calls of its own. The dispatcher
 * itself is in `orchestration-dispatch.ts` and is unit-tested independently.
 */
type ActivityTrackerState = ReturnType<typeof createActivityTracker>["state"];

interface OrchestratedDispatchArgs {
  detailBase: {
    displayName: string;
    description: string;
    subagentType: string;
    modelName?: string;
    tags?: string[];
  };
  subagentType: SubagentType;
  displayName: string;
  rawType: string;
  fellBack: boolean;
  runInBackground: boolean;
  effectiveMaxTurns: number | undefined;
  maxSpendTokens?: number;
  model: Model<any> | undefined;
  modelInput?: string;
  isolated: boolean;
  inheritContext: boolean;
  thinking: ThinkingLevel | undefined;
  isolation: IsolationMode | undefined;
  agentInvocation: AgentInvocation;
  manager: AgentManager;
  batchOrchestrator: BatchOrchestrator;
  agentActivity: Map<string, ActivityTrackerState>;
  liveWidgets: { ensureTimer: () => void; debouncedUpdate: () => void };
  pi: ExtensionAPI;
  piCtx: ExtensionContext;
  preStartCheck?: () => string | void;
  toolCallId: string;
  /** Parent tool AbortSignal — Esc cancels the whole foreground fan-out. */
  signal?: AbortSignal;
}

/**
 * Materialize a non-single `OrchestrationDecision` into actual agent spawns
 * and return a single aggregated `textResult`.
 *
 * Strategy:
 * - Always spawn each member as a background agent (so the existing
 *   batch/swarm/group pipeline handles join coordination). The
 *   BatchOrchestrator routes members by `joinMode` (swarm | group | smart | async).
 *   In foreground mode we `flush()` immediately after the fan-out so
 *   the swarm/group is created before members can complete (the 100ms
 *   debounce would otherwise drop stragglers).
 * - When the caller's `runInBackground` is true, return immediately with a
 *   summary listing all spawned agent IDs. Members will be delivered via the
 *   normal group/swarm notification path when they complete.
 * - When the caller's `runInBackground` is false, await each member's
 *   `record.promise` and aggregate the results into a single text block.
 *
 * Pure orchestration glue — no I/O, no LLM calls of its own. The dispatcher
 * itself is in `orchestration-dispatch.ts` and is unit-tested independently.
 */
/**
 * Best-effort stop of already-spawned fan-out members after a mid-fanout
 * spawn failure. They must not keep running or report Done after the caller
 * has been told the dispatch failed. A failed cancel must never mask the
 * spawn error itself, so each abort is individually guarded.
 */
function cancelSpawnedMembers(manager: AgentManager, spawned: ReadonlyArray<{ id: string }>): void {
  for (const member of spawned) {
    try {
      manager.abort(member.id);
    } catch {
      // Best-effort: cancellation failures are non-fatal here.
    }
  }
}

async function runOrchestratedDispatch(
  dispatch: Extract<OrchestrationDecision, { kind: "swarm" | "crew" }>,
  args: OrchestratedDispatchArgs,
): Promise<AgentToolResult<unknown>> {
  const members =
    dispatch.kind === "crew"
      ? dispatch.roles.map((r) => ({ description: r.description, prompt: r.prompt, role: r.role as string | undefined }))
      : dispatch.agents.map((a) => ({ description: a.description, prompt: a.prompt, role: undefined }));

  const spawned: { id: string; description: string; role?: string }[] = [];
  for (const member of members) {
    const { state: bgState, callbacks: bgCallbacks } = createActivityTracker(args.effectiveMaxTurns);
    const spawnOptions = {
      ...(args.preStartCheck ? { preStartCheck: args.preStartCheck } : {}),
      ...buildSpawnOptions({
        description: member.description,
        model: args.model,
        ...(args.modelInput ? { modelInput: args.modelInput } : {}),
        maxTurns: args.effectiveMaxTurns,
        maxSpendTokens: args.maxSpendTokens,
        isolated: args.isolated,
        inheritContext: args.inheritContext,
        thinking: args.thinking,
        isolation: args.isolation,
        invocation: args.agentInvocation,
      }),
      isBackground: true,
      // Foreground fan-out must stop every member when the parent tool aborts.
      // Background fan-out stays independent after this tool returns, so we only
      // attach the parent signal in foreground mode.
      ...(args.runInBackground ? {} : { signal: args.signal }),
      ...bgCallbacks,
    };
    let id: string;
    try {
      id = args.manager.spawn(args.pi, args.piCtx, args.subagentType, member.prompt, { ...spawnOptions, origin: "agent" as const });
    } catch (err) {
      // Combined mid-fanout failure path (R5) — one behavior, not three
      // disconnected surfaces: a synchronous partial report to the caller,
      // best-effort cancellation of the members that DID spawn, and a partial
      // finalization of the surviving batch group (it must never finalize as
      // unqualified success while a member is missing). The batch mark rides
      // the preserved debounce window: the cancelled members stay suppressed
      // from individual nudges via isPendingBatchFinalization until the batch
      // finalizes and delivers the group with its missing-member count.
      cancelSpawnedMembers(args.manager, spawned);
      if (spawned.length > 0) {
        args.batchOrchestrator.markBatchPartial(members.length - spawned.length);
      }
      return textResult(
        formatMidFanoutFailureReport({
          error: err,
          spawnedIds: spawned.map((s) => s.id),
          totalMembers: members.length,
        }),
      );
    }
    const record = args.manager.getRecord(id);
    if (record) {
      record.joinMode = dispatch.joinMode;
      record.toolCallId = args.toolCallId;
    }
    args.batchOrchestrator.addToBatch(id, dispatch.joinMode);
    args.agentActivity.set(id, bgState);
    spawned.push({ id, description: member.description, role: member.role });
  }

  args.liveWidgets.ensureTimer();
  args.liveWidgets.debouncedUpdate();

  // Background mode: fire-and-forget flush (so the swarm/group is created
  // before any member can complete during the 100ms debounce window). Don't
  // await — callers expect the agent IDs to be returned immediately.
  // Foreground mode: flush synchronously below.
  if (args.runInBackground) {
    void args.batchOrchestrator.flush().catch((err) => {
      logger.warn?.(`BatchOrchestrator flush failed after dispatch`, {
        error: err instanceof Error ? err.message : String(err),
      });
    });
    const label = dispatch.kind === "crew" ? "crew" : "swarm";
    const ids = spawned.map((s) => s.id).join(", ");
    return textResult(
      `${label} dispatched in background (${spawned.length} members).\n` +
        `Agent IDs: ${ids}\n` +
        `Join mode: ${dispatch.joinMode}\n\n` +
        `You will be notified when all members complete.`,
      {
        ...args.detailBase,
        toolUses: 0,
        tokens: "",
        durationMs: 0,
        status: "background" as const,
        agentId: spawned[0]?.id ?? "",
      },
    );
  }

  // Foreground mode: finalize the batch synchronously so the swarm/group is
  // live before we start awaiting any member's record.promise — otherwise a
  // fast-finishing member's `onAgentComplete` could miss the swarm/group and
  // end up delivered as an individual nudge.
  await args.batchOrchestrator.flush();

  // Foreground mode: await each member and aggregate.
  // Every spawned id MUST have a record with a spawn-time completion promise.
  const records = spawned.map((s) => {
    const r = args.manager.getRecord(s.id);
    if (!r) throw new Error(`orchestrated dispatch: missing record for ${s.id}`);
    if (!r.promise) throw new Error(`orchestrated dispatch: missing completion promise for ${s.id}`);
    return r;
  });

  const memberPromises = records.map((r) => r.promise!);
  const abortMembers = () => {
    for (const record of records) {
      args.manager.abort(record.id);
    }
  };

  // Race member settlement against parent Esc. On abort, stop every member and
  // reject the parent tool immediately; member promises settle via abort paths.
  let settled: PromiseSettledResult<string>[];
  try {
    settled = await waitForPromiseOrAbort(
      Promise.allSettled(memberPromises),
      args.signal,
      "Agent orchestration aborted",
    );
  } catch (error) {
    abortMembers();
    throw error;
  }

  const aggregate = formatOrchestratedAggregate(args, dispatch, spawned, records, settled);
  return textResult(aggregate);
}

function formatOrchestratedAggregate(
  args: OrchestratedDispatchArgs,
  dispatch: Extract<OrchestrationDecision, { kind: "swarm" | "crew" }>,
  spawned: { id: string; description: string; role?: string }[],
  records: (AgentRecord | undefined)[],
  settled: PromiseSettledResult<string>[],
): string {
  const fallbackNote = args.fellBack ? `Note: Unknown agent type "${args.rawType}" — using ${args.displayName}.\n\n` : "";
  const label = dispatch.kind === "crew" ? "Crew" : "Swarm";
  const header = `${label} completed (${spawned.length} members, join mode: ${dispatch.joinMode}).\n\n`;
  const sections = spawned.map((s, i) => {
    const r = settled[i];
    const record = records[i];
    let body: string;
    if (r.status === "rejected") {
      body = `Error: ${r.reason instanceof Error ? r.reason.message : String(r.reason)}`;
    } else if (record?.status === "error" && record.error) {
      // fulfilled but record has an error — surface it instead of "(no output)".
      body = `Error: ${record.error}`;
    } else if (record?.status === "aborted") {
      body = "(aborted — hit max turns)";
    } else if (record?.status === "stopped") {
      body = "(stopped by user)";
    } else {
      body = (r.value ?? "").trim() || "(no output)";
    }
    const roleTag = s.role ? ` (${s.role})` : "";
    return `### ${s.description}${roleTag}\n${body}`;
  });
  return `${fallbackNote + header + sections.join("\n\n")}\n`;
}

/**
 * Decorates a callbacks object so `afterCreate` is invoked after its existing `onSessionCreated` handler.
 *
 * @param target - An object that may have an `onSessionCreated` callback to wrap
 * @param afterCreate - Callback to run with the session after the original handler (if any) has been called
 */
export function setupSessionCallbacks(
  target: { onSessionCreated?: (session: any) => void },
  afterCreate: (session: any) => void,
): void {
  const orig = target.onSessionCreated;
  target.onSessionCreated = (session: any) => {
    orig?.(session);
    afterCreate(session);
  };
}

/**
 * Params accepted by the Agent tool `execute` path.
 * Mirrors the `Type.Object` schema in {@link createAgentTool} (`schedule` is only
 * present in the LLM schema when scheduling is enabled, but remains optional here).
 */
export type AgentToolParams = {
  cooperation?: "crew" | "swarm";
  work_basis?: string;
  prompt: string;
  description: string;
  subagent_type: string;
  model?: string;
  thinking?: string;
  max_turns?: number;
  /** Per-run token cap (input + output); the runner aborts the agent when exceeded. */
  max_spend_tokens?: number;
  run_in_background?: boolean;
  resume?: string;
  isolated?: boolean;
  inherit_context?: boolean;
  estimate_only?: boolean;
  isolation?: "worktree";
  schedule?: string;
};

/**
 * Register and return the "Agent" tool used to launch and control autonomous subagents.
 *
 * The returned tool exposes parameters to configure agent type, prompt, model, thinking level, max turns, background/foreground execution, resuming, isolation, scheduling (when enabled), and estimate-only queries; it renders calls/results with a custom TUI presentation and implements execution paths for estimates, scheduling, resuming, background spawning (with output-file streaming and batching), and foreground streaming with progress updates.
 *
 * @returns The tool definition object for the Agent tool, suitable for registration with the tool system.
 */
export function createAgentTool(ctx: ToolContext) {
  // Registration sees global settings. Reconcile only at full session load,
  // once project trust is known; ordinary catalog refreshes preserve the schema.
  const scheduleParamShape = {
    schedule: Type.Optional(
      Type.String({
        description:
          'Use only when the user explicitly requests scheduled, recurring or delayed execution. Omit to run immediately. ' +
          'Formats: 6-field cron ("0 0 9 * * 1" = 9am Mon), interval ("5m"/"1h"), one-shot ("+10m" or ISO). ' +
          'Forces run_in_background; incompatible with inherit_context and resume. Returns job ID.',
      }),
    ),
  };
  const scheduleParam: Partial<typeof scheduleParamShape> =
    isSchedulingEnabled() ? scheduleParamShape : {};

  let scheduleEnabled = isSchedulingEnabled();
  const description = (directory: string) => `Launch one specialized agent for complex work; choose an available role independently.

${directory}

One call launches at most one agent. Use multiple calls for parallel work; parallel calls need run_in_background, while foreground calls are sequential. Never substitute ordinary calls for requested managed execution. Scope and review each result; resume only with its Agent ID. Coordinator messages are not user input or approval; use send_subagent_message and get_subagent_result. steer_subagent is the running-only compatibility path.`;

  const originalDescription = () => description("Agent directory unavailable until the session is ready.");

  const tool = defineTool({
    name: "Agent",
    label: "Agent",
    // Foreground Agent calls must not race each other when the model emits
    // multiple Agent tool calls in one assistant message.
    executionMode: "sequential",
    description: originalDescription(),
    parameters: Type.Object({
      cooperation: Type.Optional(Type.Union([Type.Literal("crew"), Type.Literal("swarm")], {
        description: "For explicitly requested Crew/Swarm execution only. Omit for self-organized delegation. Not authorization; drafts and approvals alone do not dispatch.",
      })),
      work_basis: Type.Optional(Type.String({ description: "Short readable agreement (goal, scope and stop point); reuse for the same work, not an internal ID." })),
      prompt: Type.String({
        description: "The task for the agent to perform.",
      }),
      description: Type.String({
        description: "A short (3-5 word) description of the task (shown in UI).",
      }),
      subagent_type: Type.String({
        description: "Canonical role name from the Agent directory, without @.",
      }),
      model: Type.Optional(
        Type.String({
          description:
            'Optional model override. Accepts "provider/modelId" or fuzzy name (e.g. "haiku", "sonnet"). Role pins must match. Otherwise omit to use the subagent default, then the parent model.',
        }),
      ),
      thinking: Type.Optional(
        Type.Union(
          [
            Type.Literal("off"),
            Type.Literal("minimal"),
            Type.Literal("low"),
            Type.Literal("medium"),
            Type.Literal("high"),
            Type.Literal("xhigh"),
            Type.Literal("max"),
          ],
          {
            description:
              "Thinking level: off, minimal, low, medium, high, xhigh, max. Overrides agent default. max requires a supporting model (Pi 0.81+).",
          },
        ),
      ),
      max_turns: Type.Optional(
        Type.Number({
          description: "Positive soft turn limit. Omit to use role then configured default (30 turns, plus a separate 5 grace turns by default). Only configuration accepts 0 for unlimited turns. Token, time and session limits still apply.",
          minimum: 1,
        }),
      ),
      max_spend_tokens: Type.Optional(
        Type.Number({
          description: "Per-run token cap (input + output). The agent is aborted gracefully when it exceeds this. Omit for no cap.",
          minimum: 1000,
        }),
      ),
      run_in_background: Type.Optional(
        Type.Boolean({
          description: "Set to true to run in background. Returns agent ID immediately. You will be notified on completion.",
        }),
      ),
      resume: Type.Optional(
        Type.String({
          description: "Optional agent ID to resume from. Continues from previous context.",
        }),
      ),
      isolated: Type.Optional(
        Type.Boolean({
          description: "If true, agent gets no extension/MCP tools — only built-in tools.",
        }),
      ),
      inherit_context: Type.Optional(
        Type.Boolean({
          description: "If true, fork parent conversation into the agent. Default: false (fresh context).",
        }),
      ),
      estimate_only: Type.Optional(
        Type.Boolean({
          description: "If true, return a rough token/turn estimate without spawning or resuming an agent.",
        }),
      ),
      isolation: Type.Optional(
        Type.Literal("worktree", {
          description: 'Set to "worktree" to run the agent in a detached temporary git worktree. Changes are preserved for review; no branch, commit, or merge is created automatically.',
        }),
      ),
      ...scheduleParam,
    }),

    // ---- Custom rendering: Claude Code style ----

    renderCall(args, theme) {
      const displayName = args.subagent_type ? getDisplayName(args.subagent_type) : "Agent";
      const desc = args.description ?? "";
      return new Text(`▸ ${theme.fg("toolTitle", theme.bold(displayName))}${desc ? `  ${theme.fg("muted", desc)}` : ""}`, 0, 0);
    },

    renderResult(result, { expanded, isPartial }, theme) {
      return renderAgentResult(result, { expanded, isPartial }, theme);
    },

    // ---- Execute ----

    execute: async (toolCallId, params, signal, onUpdate, piCtx) => {
      const { pi, manager, liveWidgets, agentActivity, batchOrchestrator, scheduler } = ctx;

      // Ensure we have UI context for widget rendering
      const uiCtx = piCtx && typeof piCtx.ui === "object" ? (piCtx.ui as UICtx) : undefined;
      if (uiCtx) {
        liveWidgets.setUICtx(uiCtx);
      }

      // Resolve a task alias before comparing it with a role pin. Keep params
      // untouched for display, but never re-search the alias at dequeue.
      const query = typeof params.model === "string" ? params.model.trim() : undefined;
      const taskModel = query && query !== "inherit" ? resolveModel(query, piCtx.modelRegistry) : undefined;
      if (typeof taskModel === "string") return textResult(taskModel);
      const rawType = params.subagent_type as SubagentType;
      const current = resolveDispatchRole(pi, piCtx, rawType, {
        explicitModel: taskModel ? modelRefOf(taskModel) : undefined, explicitThinking: params.thinking,
      });
      if (!current.name) {
        return textResult(current.error ?? `Unknown or disabled agent role: "${String(rawType)}". Available roles: ${current.roles.map(r => r.name).join(", ")}`);
      }
      piCtx = current.context;
      const subagentType = current.name;
      let preStartCheck = current.preStartCheck;
      const canResume = current.canResume;
      const fellBack = false;

      const displayName = getDisplayName(subagentType);

      // Get agent config (if any)
      const customConfig = getAgentConfig(subagentType);

      let resolvedConfig: ReturnType<typeof resolveAgentInvocationConfig>;
      try {
        resolvedConfig = resolveAgentInvocationConfig(customConfig, taskModel ? { ...params, model: modelRefOf(taskModel) } : params);
      } catch (error) {
        return textResult(error instanceof Error ? error.message : String(error));
      }

      // Only explicit or role-pinned model input is resolved here. Inheriting
      // roles must not prefill the parent model as a fixed task parameter;
      // the manager/runner resolves host settings and parent inheritance.
      let model: Model<any> | undefined;
      if (resolvedConfig.modelInput) {
        const resolvedModel = taskModel ?? resolveModel(resolvedConfig.modelInput, piCtx.modelRegistry);
        if (typeof resolvedModel === "string") return textResult(resolvedModel);
        model = resolvedModel as Model<any>;
      }

      const thinking = resolvedConfig.thinking;
      const inheritContext = resolvedConfig.inheritContext;
      const runInBackground = resolvedConfig.runInBackground;
      const isolated = resolvedConfig.isolated;
      const isolation = resolvedConfig.isolation;

      const parentModelId = piCtx.model?.id;
      const effectiveModelId = model?.id;
      const modelName = resolvedConfig.modelInput && effectiveModelId && effectiveModelId !== parentModelId
        ? (model?.name ?? effectiveModelId).replace(/^Claude\s+/i, "").toLowerCase()
        : undefined;
      const effectiveMaxTurns = normalizeMaxTurns(resolvedConfig.maxTurns ?? getDefaultMaxTurns());
      const agentInvocation: AgentInvocation = {
        modelName,
        thinking,
        // Explicit value only — the default fallback would just add noise.
        // Normalize so `0` (unlimited) doesn't surface as a misleading "max turns: 0".
        maxTurns: normalizeMaxTurns(resolvedConfig.maxTurns),
        isolated,
        inheritContext,
        runInBackground,
        isolation,
      };
      // Tool-result render shows the mode label too; viewer's header already does.
      const modeLabel = getPromptModeLabel(subagentType);
      const { tags: invocationTags } = buildInvocationTags(agentInvocation);
      const agentTags = modeLabel ? [modeLabel, ...invocationTags] : invocationTags;
      const detailBase = {
        displayName,
        description: params.description,
        subagentType,
        modelName,
        tags: agentTags.length > 0 ? agentTags : undefined,
      };

      if (params.estimate_only) {
        if (params.resume) return textResult("Cannot combine `estimate_only` with `resume`.");
        if (params.schedule) return textResult("Cannot combine `estimate_only` with `schedule`.");
        return textResult(buildAgentEstimate({
          prompt: params.prompt as string,
          description: params.description as string,
          type: subagentType,
          config: customConfig,
          inheritContext,
          maxTurns: effectiveMaxTurns,
        }));
      }

      // ---- Schedule: register a job, don't spawn now ----
      if (params.schedule) {
        if (!isSchedulingEnabled()) {
          if (isSchedulingBlocked()) return textResult("Scheduling is disabled by PI_FORGE_SCHEDULE_ENABLED=0.");
          return textResult("Scheduling is disabled in this project. Enable via /agents → Settings → Scheduling.");
        }
        if (params.resume) {
          return textResult("Cannot combine `schedule` with `resume` — schedules create fresh agents.");
        }
        if (params.inherit_context) {
          return textResult("Cannot combine `schedule` with `inherit_context` — there is no parent conversation at fire time.");
        }
        if (params.run_in_background === false) {
          return textResult("Cannot combine `schedule` with `run_in_background: false` — scheduled jobs always run in background.");
        }
        if (!scheduler.isActive()) {
          return textResult("Scheduler is not active in this session yet. Try again after the session has fully started.");
        }
        try {
          if (!manager.getActiveAgentId?.()) checkDispatchAssociation(piCtx, params.cooperation, params.work_basis, toolCallId);
          const job = await scheduler.addJob({
            name: params.description as string,
            description: params.description as string,
            schedule: params.schedule as string,
            subagent_type: subagentType,
            prompt: params.prompt as string,
            model: model ? modelRefOf(model) : query === "inherit" ? "inherit" : undefined,
            thinking: thinking,
            max_turns: effectiveMaxTurns,
            max_tokens: params.max_spend_tokens,
            isolated: isolated,
            isolation: isolation,
          });
          const next = scheduler.getNextRun(job.id);
          return textResult(
            `Scheduled "${job.name}" (id: ${job.id}, type: ${job.scheduleType}). ` +
            `Next run: ${next ?? "(unknown)"}. ` +
            `Manage via /agents → Scheduled jobs.`,
          );
        } catch (err) {
          return textResult(err instanceof Error ? err.message : String(err));
        }
      }

      // Resume existing agent
      if (params.resume) {
        const existing = manager.getRecord(params.resume);
        if (!existing) {
          return textResult(`Agent not found: "${params.resume}". It may have been cleaned up.`);
        }
        if (!existing.session) {
          return textResult(`Agent "${params.resume}" has no active session to resume.`);
        }
        let record;
        try {
          if (!manager.getActiveAgentId?.()) {
            const target = checkDispatchAssociation(piCtx, params.cooperation, params.work_basis, toolCallId, existing.cooperation)?.work;
            if (target && (target.workId !== existing.cooperation?.workId || target.method !== existing.cooperation.method)) {
              return textResult("This worker belongs to a different work item. Dispatch a new Agent for this assignment.");
            }
          }
          if (canResume && !canResume(existing)) return textResult("Cannot safely resume: agent role or source changed.");
          record = await manager.resume(params.resume, params.prompt, signal);
        } catch (error) {
          return textResult(`Cannot safely resume agent "${params.resume}": ${error instanceof Error ? error.message : String(error)}`);
        }
        if (!record) {
          return textResult(`Failed to resume agent "${params.resume}".`);
        }
        return textResult(
          record.result?.trim() || record.error?.trim() || "No output.",
          buildDetails(detailBase, { ...record, startedAt: record.startedAt ?? 0 }),
        );
      }

      // A role can override run_in_background. Only the resolved ordinary
      // spawn owns this decision, never estimates, schedules or resumes.
      if (params.run_in_background === true || runInBackground) {
        const sessionId = piCtx.sessionManager?.getSessionId?.();
        const project = piCtx.cwd;
        const projectTrusted = currentTrust(piCtx);
        const owner = { sessionId, project, projectTrusted };
        const permission = resolvePermission(owner);
        if (!runInBackground && permission.mode === "readOnly" && !permission.legacy) {
          return textResult("The role forces foreground execution, which readOnly does not permit.");
        }
        if (runInBackground) {
          if (!sessionId || signal?.aborted) return textResult("Background Agent: no active session or request cancelled.");
          const epoch = permissionEpoch(sessionId, project, projectTrusted);
          const roleCheck = preStartCheck;
          const backgroundModel = () => {
            if (model) return modelRefOf(model);
            const host = loadSettings(project, { projectTrusted }).subagentModel;
            return host && host !== "inherit" ? host : piCtx.model && modelRefOf(piCtx.model);
          };
          let approvedModel: { ref: string | undefined } | undefined;
          const snapshot = JSON.stringify([params, customConfig, piCtx.model?.provider, piCtx.model?.id]);
          preStartCheck = () => {
            const current = resolvePermission(owner);
            if (piCtx.cwd !== project || piCtx.sessionManager.getSessionId() !== sessionId ||
                currentTrust(piCtx) !== projectTrusted || permissionEpoch(sessionId, project) !== epoch ||
                current.mode !== permission.mode || current.source !== permission.source || current.legacy !== permission.legacy ||
                JSON.stringify([params, getAgentConfig(subagentType), piCtx.model?.provider, piCtx.model?.id]) !== snapshot) {
              return "Background Agent request or authorization changed; submit the task again.";
            }
            if (approvedModel && backgroundModel() !== approvedModel.ref) {
              return "Background Agent model changed; submit the task again.";
            }
            return roleCheck();
          };
          if (!isFullYolo(permission)) {
            try {
              if (!manager.getActiveAgentId?.()) checkDispatchAssociation(piCtx, params.cooperation, params.work_basis, toolCallId);
            } catch (error) {
              return textResult(error instanceof Error ? error.message : String(error));
            }
            if (!piCtx.hasUI || !piCtx.ui?.confirm) return textResult("Background Agent requires interactive approval.");
            const deadline = AbortSignal.timeout(60_000);
            const active = signal ? AbortSignal.any([signal, deadline]) : deadline;
            const selectedModel = backgroundModel();
            approvedModel = { ref: selectedModel };
            const detail = JSON.stringify({ role: subagentType, project, model: selectedModel,
              isolated, inheritContext, maxTurns: effectiveMaxTurns, description: params.description, task: params.prompt }, null, 2);
            try {
              const approved = await waitForPromiseOrAbort(piCtx.ui.confirm(
                t("Start this background Agent?", "启动此后台子代理？"), detail, { signal: active, timeout: 60_000 },
              ), active);
              if (approved !== true || active.aborted) return textResult("Background Agent not approved.");
            } catch {
              return textResult("Background Agent approval cancelled or unavailable.");
            }
          }
          const blocked = preStartCheck();
          if (blocked) return textResult(blocked);
        }
      }

      let cooperation: AgentRecord["cooperation"];
      let documentNote = "";
      try {
        if (!manager.getActiveAgentId?.()) {
          const association = dispatchAssociation(pi, piCtx, params.cooperation, params.work_basis, toolCallId,
            ctx.projectWriter);
          if (association) {
            const { document, ...identity } = association;
            cooperation = identity;
            if (document) documentNote = `${document}\n`;
          }
        }
      } catch (error) {
        return textResult(error instanceof Error ? error.message : String(error));
      }

      // Orchestration dispatch: single / swarm / crew fan-out
      // — runs before the background/foreground branch so the dispatch can
      // spawn N background agents (or N foreground-awaited background agents)
      // and return an aggregated result. If the dispatch says "single", we
      // fall through to the existing background/foreground paths.
      const configuredOrchestrationMode = getOrchestrationMode();
      const dispatch = resolveOrchestrationMode({
        mode: configuredOrchestrationMode,
        prompt: params.prompt as string,
        description: params.description as string,
        subagentType,
        runInBackground,
      });
      // Record the decision for the /agents → Health check histogram so the
      // user can see whether the auto-heuristic is firing on prompts they
      // expected to be one-shots. The configuredMode + promptLength fields
      // give the user context when they go hunting later.
      recordDispatchDecision({
        kind: dispatch.kind,
        configuredMode: configuredOrchestrationMode,
        source: "explicit",
        promptLength: (params.prompt as string).length,
        description: (params.description as string) ?? "",
      });
      if (dispatch.kind !== "single") {
        return await runOrchestratedDispatch(dispatch, {
          preStartCheck,
          detailBase,
          subagentType,
          displayName,
          rawType,
          fellBack,
          runInBackground,
          effectiveMaxTurns,
          maxSpendTokens: params.max_spend_tokens as number | undefined,
          model,
          ...(resolvedConfig.modelInput ? { modelInput: resolvedConfig.modelInput } : {}),
          isolated,
          inheritContext,
          thinking,
          isolation,
          agentInvocation,
          manager,
          batchOrchestrator,
          agentActivity,
          liveWidgets,
          pi,
          piCtx,
          toolCallId,
          signal,
        });
      }

      // Background execution
      if (runInBackground) {
        const { state: bgState, callbacks: bgCallbacks } = createActivityTracker(effectiveMaxTurns);

        // Build spawn options upfront so we can mutate the same object after
        // spawn returns — the manager stores this reference internally.
        const spawnOptions = {
          cooperation, preStartCheck,
          ...buildSpawnOptions({
            description: params.description as string,
            model,
            ...(resolvedConfig.modelInput ? { modelInput: resolvedConfig.modelInput } : {}),
            maxTurns: effectiveMaxTurns,
            maxSpendTokens: params.max_spend_tokens as number | undefined,
            isolated,
            inheritContext,
            thinking,
            isolation,
            invocation: agentInvocation,
          }),
          isBackground: true,
          origin: "agent" as const,
          ...bgCallbacks,
        };

        let id: string;
        try {
          id = manager.spawn(pi, piCtx, subagentType, params.prompt, spawnOptions);
        } catch (err) {
          return textResult(err instanceof Error ? err.message : String(err));
        }

        // Wire output file streaming now that id is available.
        // Mutating spawnOptions (same object stored in manager) before the
        // async session callback fires ensures the streaming hook runs when
        // the session is created.
        setupSessionCallbacks(spawnOptions, (session) => {
          const rec = manager.getRecord(id);
          if (rec?.outputFile) {
            rec.outputCleanup = streamToOutputFile(session, rec.outputFile, id, piCtx.cwd, error => {
              rec.outputError = error instanceof Error ? error.message : String(error);
            });
          }
        });

        // Set output file + join mode synchronously after spawn, before the
        // event loop yields — onSessionCreated is async so this is safe.
        const joinMode = cooperation ? "async" : resolveJoinMode(getDefaultJoinMode(), true);
        const record = manager.getRecord(id);
        let outputError: string | undefined;
        if (record && joinMode) {
          record.joinMode = joinMode;
          record.toolCallId = toolCallId;
          try {
            const outputFile = createOutputFilePath(piCtx.cwd, id, piCtx.sessionManager.getSessionId());
            writeInitialEntry(outputFile, id, params.prompt, piCtx.cwd);
            record.outputFile = outputFile;
          } catch (err) {
            outputError = err instanceof Error ? err.message : String(err);
            record.outputError = outputError;
          }
        }

        if (joinMode == null || joinMode === 'async') {
          // Foreground/no join mode or explicit async — not part of any batch
        } else {
          // smart / group / swarm — add to current batch (orchestrator routes by joinMode)
          batchOrchestrator.addToBatch(id, joinMode);
        }

        agentActivity.set(id, bgState);
        liveWidgets.ensureTimer();
        liveWidgets.debouncedUpdate();

        // Emit created event
        pi.events.emit("subagents:created", {
          id,
          type: subagentType,
          description: params.description,
          isBackground: true,
        });

        const isQueued = record?.status === "queued";
        return textResult(
          `Agent ${isQueued ? "queued" : "started"} in background.\n` +
          `Agent ID: ${id}\n` + documentNote +
          `Type: ${displayName}\n` +
          `Description: ${params.description}\n` +
          (record?.outputFile ? `Output file: ${record.outputFile}\n` : "") +
          (outputError ? `Output recording unavailable: ${outputError}\n` : "") +
          (isQueued ? `Position: queued (max ${manager.getConcurrency?.(cooperation?.method ?? "agent").value ?? manager.getMaxConcurrent()} concurrent)\n` : "") +
          `\nYou will be notified when this agent completes.\n` +
          `Use get_subagent_result to retrieve full results, send_subagent_message to send live coordinator messages, or steer_subagent for running-only compatibility steering.\n` +
          `Do not duplicate this agent's work.`,
          { ...detailBase, ...(cooperation && { cooperation, dispatchStatus: record?.status }), toolUses: 0, tokens: "", durationMs: 0, status: "background" as const, agentId: id },
        );
      }

      // Foreground (synchronous) execution — stream progress via onUpdate
      let spinnerFrame = 0;
      const startedAt = Date.now();
      let fgId: string | undefined;

      const streamUpdate = () => {
        const details: AgentDetails = {
          ...detailBase,
          toolUses: fgState.toolUses,
          tokens: formatLifetimeTokens(fgState),
          turnCount: fgState.turnCount,
          maxTurns: fgState.maxTurns,
          durationMs: Date.now() - startedAt,
          status: "running",
          activity: describeActivity(fgState.activeTools, fgState.responseText),
          spinnerFrame,
        };
        onUpdate?.({
          content: [{ type: "text", text: `${fgState.toolUses} tool uses...` }],
          details: details as any,
        });
      };

      const { state: fgState, callbacks: fgCallbacks } = createActivityTracker(effectiveMaxTurns, streamUpdate);

      // Wire session creation to register in live widgets
      setupSessionCallbacks(fgCallbacks, (session) => {
        for (const a of manager.listAgents()) {
          if (a.session === session) {
            fgId = a.id;
            agentActivity.set(a.id, fgState);
            liveWidgets.ensureTimer();
            break;
          }
        }
      });

      // Animate spinner at ~80ms (smooth rotation through 10 braille frames)
      const spinnerInterval = setInterval(() => {
        spinnerFrame++;
        streamUpdate();
      }, 80);

      streamUpdate();

      let record: AgentRecord;
      try {
        record = await manager.spawnAndWait(pi, piCtx, subagentType, params.prompt, {
          cooperation, preStartCheck,
          ...buildSpawnOptions({
            description: params.description as string,
            model,
            ...(resolvedConfig.modelInput ? { modelInput: resolvedConfig.modelInput } : {}),
            maxTurns: effectiveMaxTurns,
            maxSpendTokens: params.max_spend_tokens as number | undefined,
            isolated,
            inheritContext,
            thinking,
            isolation,
            invocation: agentInvocation,
          }),
          signal,
          origin: "agent" as const,
          ...fgCallbacks,
        });
      } catch (err) {
        clearInterval(spinnerInterval);
        return textResult(err instanceof Error ? err.message : String(err));
      }

      clearInterval(spinnerInterval);

      // Clean up foreground agent from widgets
      if (fgId) {
        agentActivity.delete(fgId);
        liveWidgets.markFinished(fgId);
        liveWidgets.update();
      }

      // Get final token count
      const tokenText = formatLifetimeTokens(fgState);

      const details = { cooperation, ...buildDetails(detailBase, { ...record, startedAt: record.startedAt ?? 0 }, fgState, { tokens: tokenText }), ...manager.delivery(toolCallId, "Agent", record.id) };

      const fallbackNote = fellBack
        ? `Note: Unknown agent type "${rawType}" — using general-purpose.\n\n`
        : "";

      if (record.status === "error") {
        return textResult(`${documentNote}${fallbackNote}Agent failed: ${record.error}`, details);
      }

      const durationMs = (record.completedAt ?? Date.now()) - (record.startedAt ?? 0);
      const statsParts = [`${record.toolUses} tool uses`];
      if (tokenText) statsParts.push(tokenText);
      return textResult(
        `${documentNote}${fallbackNote}Agent completed in ${formatMs(durationMs)} (${statsParts.join(", ")})${getStatusNote(record.status)}.\n\n` +
        (record.result?.trim() || "No output."),
        details,
      );
    },
  });
  sessionSchedules.set(tool, () => {
    const enabled = isSchedulingEnabled();
    if (enabled === scheduleEnabled) return;
    if (enabled) Object.assign(tool.parameters.properties, scheduleParamShape);
    else delete tool.parameters.properties.schedule;
    scheduleEnabled = enabled;
    return originalDescription();
  });
  agentDescriptions.set(tool, description);
  return tool;
}

const sessionSchedules = new WeakMap<object, () => string | undefined>();
export function refreshAgentSchedule(tool: object): string | undefined {
  return sessionSchedules.get(tool)?.();
}

/** Keep session guidelines off the tool protocol. */
const agentDescriptions = new WeakMap<object, (directory: string) => string>();
export function describeAgent(tool: object, directory: string): string {
  const describe = agentDescriptions.get(tool);
  if (!describe) throw new Error("Unknown Forge Agent definition");
  return describe(directory);
}
