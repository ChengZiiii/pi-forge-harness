import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Explicit Forge inventory. Group inspection never changes the Pi loadout. */
export const WORKFLOW_TOOL_GROUPS = {
  plan: [
    "plan_write", "plan_help", "plan_list", "plan_show", "plan_new", "plan_enter",
    "plan_edit", "plan_exit", "plan_approve", "plan_approve_run", "plan_run",
    "plan_pause", "plan_resume", "plan_stop", "plan_handoff", "plan_tick",
    "plan_close", "plan_reopen", "plan_discard",
  ],
  goal: [
    "goal_write", "goal_approve", "goal_check", "goal_pause", "goal_resume",
    "goal_discard", "goal_complete", "goal_attach", "goal_detach",
  ],
  crew: ["crew_begin", "crew_close"],
  dynamic: ["dynamic_prepare", "dynamic_status", "dynamic_template", "dynamic_respond", "dynamic_eval"],
  swarm: ["swarm_status", "swarm_begin", "swarm_close", "swarm_update"],
} as const;

export type WorkflowGroup = keyof typeof WORKFLOW_TOOL_GROUPS;
export type PrepareSource = "command" | "model" | "internal";
export type UnavailableReason = "excluded" | "unknown-origin" | "stale" | "unsupported";

export interface PrepareGroupsResult {
  already: WorkflowGroup[];
  added: WorkflowGroup[];
  unavailable: Array<{ group: WorkflowGroup; reason: UnavailableReason; missing?: string[] }>;
  changed: boolean;
}

export interface WorkflowLoadoutContext {
  getActiveTools(): string[];
  getAllTools(): Array<{ name: string; sourceInfo?: { path?: string } }>;
  /** Exact source path captured after this workflow module registers each tool. */
  ownedToolSources: ReadonlyMap<string, string>;
}

/** Read-only handle returned to internal workflow callers; it never changes Pi state. */
export interface WorkflowCommandPreparation {
  prepareGroups(groups: readonly WorkflowGroup[], source: PrepareSource): PrepareGroupsResult;
}

const VALID_GROUPS = new Set<string>(Object.keys(WORKFLOW_TOOL_GROUPS));
const VALID_SOURCES = new Set<PrepareSource>(["command", "model", "internal"]);

/** Validate a model-shaped request atomically; no loadout is read or changed. */
export function validatePrepareGroupsInput(input: unknown): WorkflowGroup[] {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("prepare input must be an object");
  }
  const record = input as Record<string, unknown>;
  if (Object.keys(record).some((key) => key !== "groups")) {
    throw new TypeError("prepare input contains unsupported fields");
  }
  const groups = record.groups;
  if (!Array.isArray(groups) || groups.length < 1 || groups.length > 5) {
    throw new TypeError("groups must contain 1-5 workflow groups");
  }
  if (Array.from(groups).some((group) => typeof group !== "string" || !VALID_GROUPS.has(group))) {
    throw new TypeError("groups contains an unknown workflow group");
  }
  return [...new Set(groups as WorkflowGroup[])];
}

/**
 * Inspect the current public Pi loadout only. It intentionally performs no
 * activation, restoration, persistence, registration, or model call.
 */
export function prepareGroups(
  ctx: WorkflowLoadoutContext,
  groups: readonly WorkflowGroup[],
  source: PrepareSource,
): PrepareGroupsResult {
  if (!VALID_SOURCES.has(source)) throw new TypeError("unknown preparation source");
  const validated = validatePrepareGroupsInput({ groups: Array.from(groups) });
  const result: PrepareGroupsResult = { already: [], added: [], unavailable: [], changed: false };
  let active: Set<string>;
  let registered: Set<string>;
  try {
    active = new Set(ctx.getActiveTools());
    const allTools = ctx.getAllTools();
    const current = new Map<string, string>();
    const ambiguous = new Set<string>();
    for (const tool of allTools) {
      if (current.has(tool.name)) ambiguous.add(tool.name);
      else current.set(tool.name, tool.sourceInfo?.path ?? "");
    }
    registered = new Set(
      [...ctx.ownedToolSources]
        .filter(([name, source]) => !ambiguous.has(name) && current.get(name) === source)
        .map(([name]) => name),
    );
  } catch {
    result.unavailable = validated.map((group) => ({ group, reason: "stale" }));
    return result;
  }

  for (const group of validated) {
    const names = WORKFLOW_TOOL_GROUPS[group];
    const owned = names.filter((name) => registered.has(name));
    const live = owned.filter((name) => active.has(name));
    if (!owned.length) {
      result.unavailable.push({ group, reason: "unknown-origin", missing: [...names] });
      continue;
    }
    if (owned.length !== names.length || live.length !== names.length) {
      // The public Pi API cannot prove why an inactive registered tool is
      // inactive. Never add it back based on a name or prior snapshot. Report
      // only this explicit group's missing names, never an unrelated tool list.
      result.unavailable.push({
        group,
        reason: "unsupported",
        missing: names.filter((name) => !registered.has(name) || !active.has(name)),
      });
      continue;
    }
    result.already.push(group);
  }
  return result;
}

export type DisclosureCapability = {
  selected: boolean;
  effective: boolean;
  reason?: "unsupported" | "disabled" | "unavailable";
};

// Key by extension API, not by process: workers and unrelated sessions never share state.
const sessions = new WeakMap<ExtensionAPI, DisclosureCapability>();

export function progressiveDisclosureCapability(selected: boolean, pi?: ExtensionAPI): DisclosureCapability {
  return (pi && sessions.get(pi)) ?? { selected, effective: false, reason: "unsupported" };
}

export function recordDisclosure(pi: ExtensionAPI, status: DisclosureCapability): void {
  sessions.set(pi, status);
}
