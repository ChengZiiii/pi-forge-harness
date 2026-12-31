/**
 * permission-gate.ts — central `tool_call` policy boundary for Forge permission
 * modes (redesign-permission-modes).
 *
 * Pi's public `tool_call` event can preflight/veto model-issued native, Forge,
 * MCP, third-party and nested calls (nested calls carry `parentToolCallId` and
 * go through the same event pipeline). It cannot answer another extension's
 * internal `ctx.ui.confirm`; this gate never tries to. It also never returns
 * an "allow" result that could override another block (Pi handlers can only
 * return block/pass, and the first block wins), so Plan Mode, role/parent
 * denials, disabled tools, Bash admission limits and the Computer use switch
 * keep their own refusals.
 *
 * Policy:
 * - standard and legacy narrow values: pass through unchanged (no new prompts,
 *   no widened authority; the old search policy still handles search grants).
 * - current-scope full YOLO: pass through every valid call without adding a
 *   prompt. Existing explicit workflow confirmations and the background
 *   command auto-approval seam still decide their own calls.
 * - current-scope readOnly: allow only inputs that are provably read-only,
 *   verified by tool provenance and exact action/input shape (never by command
 *   text or unverified annotations). Non-read/unprovable calls are refused
 *   unless they belong to an existing explicit confirmation surface (workflow
 *   decision tools, or a Forge Bash/Agent `run_in_background: true` request that
 *   still requires the non-YOLO per-run confirmation). In particular MCP,
 *   unknown/third-party tools and spoofed tool names are never auto-approved.
 *
 * Permission resolution is per owning main session/project: main sessions use
 * the current event context; Workers use the owner passed by AgentManager so a
 * Worker's own transient session id/project can never select another mode.
 * Resolution reads the global file/session override on every call, so a mode
 * change applies to the next operation without restarting.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { currentTrust } from "../current-trust.js";
import { isFullYolo, resolvePermission, type ResolvedPermission } from "./permission-mode.js";

export type GateSurface = "main" | "worker";

export interface PermissionOwner {
  sessionId?: string;
  project?: string;
  projectTrusted?: boolean;
  /** Recheck the owning main context, never the Worker execution directory. */
  isProjectTrusted?: () => boolean;
}

export interface PermissionGateCall {
  toolName: string;
  input?: Record<string, unknown>;
  /** Set by Pi when another tool (e.g. codemode) issued this nested call. */
  parentToolCallId?: string;
}

export type ToolProvenance = "builtin" | "forge" | "other";

export interface PermissionGateDecision {
  block: boolean;
  reason?: string;
  policy: "standard" | "legacy-narrow" | "full-yolo" | "read-only-allow" | "existing-confirm" | "read-only-block";
}

export interface RegisterPermissionGateOptions {
  surface?: GateSurface;
  /** Owning main session/project for a Worker gate. Main gates resolve per event ctx. */
  owner?: PermissionOwner;
}

interface GateToolInfo {
  name?: unknown;
  sourceInfo?: {
    source?: unknown;
    path?: unknown;
  };
}

const FORGE_ANCHOR_TOOLS = ["computer_status", "get_subagent_result", "plan_help", "session_search"] as const;

/** Native/tool provenance is trusted only when exact; unverified hints are ignored. */
const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls"]);
const FORGE_READ_ONLY_TOOLS = new Set([
  "session_search",
  "computer_status",
  "plan_help",
  "plan_list",
  "plan_show",
  "workflow_list", "workflow_show", "workflow_validate", "goal_status",
  "goal_check",
  "dynamic_status",
  "dynamic_eval",
  "swarm_status",
  "swarm_update",
]);
const WORKFLOW_CONFIRM_TOOLS = new Set([
  "goal_start", "plan_mode", "plan_decide", "run_start", "run_control", "goal_control",
  "plan_new",
  "plan_enter",
  "plan_edit",
  "plan_exit",
  "plan_approve",
  "plan_approve_run",
  "plan_run",
  "plan_pause",
  "plan_resume",
  "plan_stop",
  "plan_reopen",
  "plan_discard",
  "plan_handoff",
  "goal_approve",
  "goal_pause",
  "goal_resume",
  "goal_discard",
  "goal_attach",
  "goal_detach",
  "crew_begin",
  "swarm_begin",
]);
const DESKTOP_READ_ACTIONS = new Set(["capture", "zoom", "verify", "wait", "list_apps", "list_windows"]);

function inputRecord(input: unknown): Record<string, unknown> {
  return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : {};
}

function readToolInfos(pi: ExtensionAPI): GateToolInfo[] | undefined {
  try {
    const all = (pi as unknown as { getAllTools?: () => unknown }).getAllTools?.();
    return Array.isArray(all) ? all as GateToolInfo[] : undefined;
  } catch {
    return undefined;
  }
}

function sourceOf(tool: GateToolInfo | undefined): { source?: string; path?: string } {
  const sourceInfo = tool?.sourceInfo;
  if (!sourceInfo || typeof sourceInfo !== "object") return {};
  return {
    ...(typeof sourceInfo.source === "string" && sourceInfo.source ? { source: sourceInfo.source } : {}),
    ...(typeof sourceInfo.path === "string" && sourceInfo.path ? { path: sourceInfo.path } : {}),
  };
}

/**
 * All Forge-registered main-extension tools share one extension source path.
 * Anchor tools are registered by Forge itself; conflicting or missing anchors
 * fail closed instead of guessing ownership from a tool name.
 */
function forgeExtensionPath(tools: GateToolInfo[]): string | undefined {
  const paths = new Set<string>();
  for (const name of FORGE_ANCHOR_TOOLS) {
    const matches = tools.filter(tool => tool?.name === name);
    if (matches.length !== 1) continue;
    const { source, path } = sourceOf(matches[0]);
    if (!path || source === "builtin" || source === "sdk") continue;
    paths.add(path);
  }
  return paths.size === 1 ? [...paths][0] : undefined;
}

/**
 * Determine whether a tool is Pi-builtin, Forge-owned on this surface, or
 * third-party/unknown. Missing/ambiguous metadata is `other` so readOnly can
 * fail closed; MCP tools and unverified `readOnlyHint` annotations never count
 * as read-only.
 */
export function toolProvenance(pi: ExtensionAPI, toolName: string, surface: GateSurface = "main"): ToolProvenance {
  const tools = readToolInfos(pi);
  if (!tools) return "other";
  const matches = tools.filter(tool => tool?.name === toolName);
  if (matches.length !== 1) return "other";
  const { source, path } = sourceOf(matches[0]);
  if (source === "builtin" && path === `builtin:${toolName}`) return "builtin";
  if (surface === "worker") {
    // Worker customTools are constructed by Forge's runner (search, bounded
    // Bash, scoped files, desktop, reply port); worker extensions register
    // through their own inline extension path and stay `other`.
    return source === "sdk" && path === `<sdk:${toolName}>` ? "forge" : "other";
  }
  const forgePath = forgeExtensionPath(tools);
  if (forgePath && path === forgePath && source !== "builtin" && source !== "sdk") return "forge";
  return "other";
}

/** Whether an input is provably read-only for the resolved provenance. */
export function isProvablyReadOnlyCall(
  call: PermissionGateCall,
  provenance: ToolProvenance,
  _surface: GateSurface = "main",
): boolean {
  if (provenance === "other") return false;
  const name = call.toolName;
  const input = inputRecord(call.input);
  if (READ_ONLY_TOOLS.has(name)) return true;
  if (provenance !== "forge") return false;
  if (name === "get_subagent_result") {
    // Only the receipt-lookup branch is read-only. Normal result retrieval
    // can mark results consumed, cancel or emit completion nudges, and record
    // delivery receipts.
    return typeof input.agent_id === "string" && input.agent_id.trim().length > 0
      && typeof input.message_id === "string" && input.message_id.trim().length > 0
      && input.wait === undefined && input.verbose === undefined;
  }
  if (FORGE_READ_ONLY_TOOLS.has(name)) return true;
  if (name === "todo") return input.action === "list" || input.action === "get";
  if (name === "Agent") return input.estimate_only === true;
  if (name === "computer") return typeof input.action === "string" && DESKTOP_READ_ACTIONS.has(input.action);
  return false;
}

/**
 * Calls that must still reach an existing explicit user decision surface.
 * They are passed through (not auto-approved) in readOnly; full YOLO also
 * never strips their own `ctx.ui.confirm`.
 */
export function needsExistingExplicitConfirmation(
  call: PermissionGateCall,
  provenance: ToolProvenance,
  _surface: GateSurface = "main",
): boolean {
  if (provenance !== "forge") return false;
  if (["crew_begin", "swarm_begin"].includes(call.toolName) && (call.input?.recordOnly || call.input?.update)) return false;
  if ((call.toolName === "goal_start" || call.toolName === "goal_approve") && call.input?.draft) return false;
  if (WORKFLOW_CONFIRM_TOOLS.has(call.toolName)) return true;
  const input = inputRecord(call.input);
  if (input.run_in_background !== true) return false;
  // Agent reconfirms the resolved invocation; schedule and resume never use
  // that branch. A role forcing foreground must not bypass readOnly either.
  return call.toolName === "bash" || (call.toolName === "Agent" && !input.schedule && !input.resume);
}

/** Pure policy decision shared by main and Worker gates. */
export function evaluatePermissionGate(input: {
  resolved: ResolvedPermission;
  call: PermissionGateCall;
  provenance: ToolProvenance;
  surface?: GateSurface;
}): PermissionGateDecision {
  const { resolved, call, provenance, surface = "main" } = input;
  if (resolved.mode === "standard") return { block: false, policy: "standard" };
  if (resolved.legacy) return { block: false, policy: "legacy-narrow" };
  if (isFullYolo(resolved)) return { block: false, policy: "full-yolo" };

  // Current-scope readOnly (legacy values returned above).
  if (isProvablyReadOnlyCall(call, provenance, surface)) {
    return { block: false, policy: "read-only-allow" };
  }
  if (needsExistingExplicitConfirmation(call, provenance, surface)) {
    return { block: false, policy: "existing-confirm" };
  }
  return {
    block: true,
    policy: "read-only-block",
    reason:
      `Permission mode readOnly only auto-approves tool calls that are provably read-only; ` +
      `"${call.toolName}" is not provably read-only. Switch the permission mode to use it.`,
  };
}

function ownerFromContext(ctx: ExtensionContext | undefined): PermissionOwner {
  let sessionId: string | undefined;
  try {
    const id = ctx?.sessionManager?.getSessionId?.();
    if (typeof id === "string" && id.length > 0) sessionId = id;
  } catch {
    /* missing session identity must fail closed for session-owned decisions */
  }
  const project = typeof ctx?.cwd === "string" && ctx.cwd.length > 0 ? ctx.cwd : undefined;
  return {
    ...(sessionId ? { sessionId } : {}), ...(project ? { project } : {}),
    ...(ctx && project ? {
      projectTrusted: currentTrust(ctx),
      isProjectTrusted: () => ctx?.cwd === project && currentTrust(ctx),
    } : {}),
  };
}

function normalizeOwner(owner: PermissionOwner | undefined): PermissionOwner {
  if (!owner) return {};
  return {
    ...(typeof owner.sessionId === "string" && owner.sessionId.length > 0 ? { sessionId: owner.sessionId } : {}),
    ...(typeof owner.project === "string" && owner.project.length > 0 ? { project: owner.project } : {}),
    ...(typeof owner.projectTrusted === "boolean" ? { projectTrusted: owner.projectTrusted } : {}),
    ...(typeof owner.isProjectTrusted === "function" ? { isProjectTrusted: owner.isProjectTrusted.bind(owner) } : {}),
  };
}

/** A host-provided live denial always wins over a cached trust snapshot. */
export function resolveOwnerPermission(owner: PermissionOwner): ResolvedPermission {
  // An unidentifiable Worker owner must not borrow a permissive global mode.
  if (!owner.sessionId || !owner.project) {
    return { mode: "standard", source: "default", legacy: false, sessionMemory: false };
  }
  const projectTrusted = typeof owner.isProjectTrusted === "function"
    ? owner.isProjectTrusted() === true
    : owner.projectTrusted === true;
  return resolvePermission({
    sessionId: owner.sessionId,
    project: owner.project,
    projectTrusted,
  });
}

/** Export for AgentManager/runner so Worker ownership uses the same extraction rules. */
export function permissionOwnerFromContext(ctx: ExtensionContext | undefined): PermissionOwner {
  return ownerFromContext(ctx);
}

/**
 * Register the explicit central tool_call gate on one session's extension API.
 * Main sessions resolve the owner from the event context; Worker gates use the
 * fixed owning main session/project and never resolve against the Worker's own
 * transient session id.
 */
export function registerPermissionGate(pi: ExtensionAPI, options: RegisterPermissionGateOptions = {}): void {
  const surface = options.surface ?? "main";
  const fixedOwner = surface === "worker" ? normalizeOwner(options.owner) : undefined;
  pi.on("tool_call", async (event, ctx) => {
    const owner = surface === "worker" ? fixedOwner ?? {} : ownerFromContext(ctx);
    if (surface === "main" && (!owner.sessionId || !owner.project)) {
      return { block: true, reason: "Main permission owner is unavailable; refusing tool call." };
    }
    if (surface === "worker" && (!owner.sessionId || !owner.project)) {
      return { block: true, reason: "Worker permission owner is unavailable; refusing tool call." };
    }
    const resolved = resolveOwnerPermission(owner);
    const decision = evaluatePermissionGate({
      resolved,
      call: {
        toolName: event.toolName,
        input: inputRecord(event.input),
        ...(event.parentToolCallId ? { parentToolCallId: event.parentToolCallId } : {}),
      },
      provenance: toolProvenance(pi, event.toolName, surface),
      surface,
    });
    return decision.block ? { block: true, reason: decision.reason } : undefined;
  });
}
