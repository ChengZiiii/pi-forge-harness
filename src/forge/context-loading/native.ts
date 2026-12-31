import { parseArgs, type ExtensionAPI, type ExtensionContext, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { evaluatePlanTool, type PlanModeState } from "../plan-policy.js";
import { evaluatePermissionGate, permissionOwnerFromContext, resolveOwnerPermission } from "../permission-gate.js";
import { recordDisclosure, WORKFLOW_TOOL_GROUPS, type DisclosureCapability } from "./index.js";

const SEARCH = "tool_search";
const namespaces = new Map(Object.entries(WORKFLOW_TOOL_GROUPS).flatMap(([group, names]) =>
  names.map(name => [name as string, { name: `forge_${group}`, description: `Forge ${group} workflow` }] as const)));

for (const [group, names] of Object.entries({
  workflow: ["workflow_create", "workflow_list", "workflow_show", "workflow_update", "workflow_validate", "workflow_archive"],
  plan: ["plan_mode", "plan_decide"],
  goal: ["goal_start", "goal_status", "goal_control"],
  run: ["run_control", "run_start", "run_update", "work_update", "run_verify"],
})) for (const name of names) namespaces.set(name, { name: `forge_${group}`, description: `Forge ${group} workflow` });

/** Pi merges defaultTools layers before exposing them. CLI modifiers apply last, in order.
 * A plain CLI allowlist and --exclude-tools are also enforced by Pi's filtered registry.
 */
export function searchSelection(defaults: readonly string[] | undefined, tools: readonly string[] | undefined): boolean | undefined {
  if (tools && !tools.some(name => /^[+-]/.test(name))) {
    // A surviving builtin matched the allowlist, including wildcard patterns.
    return true;
  }
  let selected: boolean | undefined;
  if (defaults && (!defaults.length || defaults.some(name => !/^[+-]/.test(name)))) selected = defaults.includes(SEARCH);
  for (const entry of [...(defaults ?? []), ...(tools ?? [])]) {
    if (entry === `-${SEARCH}` || entry === `+${SEARCH}`) selected = entry.startsWith("+");
  }
  return selected;
}

/** Reject known CLI exclusions before registering tools, preserving the direct order. */
function cliUnavailable(): boolean {
  const cli = parseArgs(process.argv.slice(2));
  const matches = (pattern: string) => /^[a-z_0-9*]+$/.test(pattern) &&
    new RegExp("^" + pattern.replaceAll("*", ".*") + "$").test(SEARCH);
  return !!((cli.noExtensions && !cli.extensions?.includes("builtin:tool-search")) ||
    cli.excludeTools?.some(matches) ||
    (cli.tools && !cli.tools.some(name => /^[+-]/.test(name)) && !cli.tools.some(matches)) ||
    searchSelection(undefined, cli.tools) === false);
}

function nativeSearch(pi: ExtensionAPI): DisclosureCapability {
  const fallback = (reason: DisclosureCapability["reason"]): DisclosureCapability => ({ selected: true, effective: false, reason });
  try {
    const search = pi.getAllTools().find(tool => tool.name === SEARCH);
    if (search?.sourceInfo?.path !== "builtin:tool-search" || search.sourceInfo.source !== "builtin" || search.exposure !== "model-only") {
      return fallback("unavailable");
    }
    const active = pi.getActiveTools();
    const cli = parseArgs(process.argv.slice(2));
    const defaults = pi.getSettings().defaultTools;
    const selected = searchSelection(defaults, cli.tools);
    if (selected === false) return fallback("disabled");
    if (!active.includes(SEARCH)) {
      // A requested but absent search was subsequently removed. Do not restore it.
      if (selected === true && !cli.noBuiltinTools) return fallback("unavailable");
      pi.setActiveTools([...active, SEARCH]);
      if (!pi.getActiveTools().includes(SEARCH)) return fallback("unavailable");
    }
    return { selected: true, effective: true };
  } catch {
    return fallback("unsupported");
  }
}

/** Only the main extension passes its own direct definitions through this adapter. */
export function workflowDisclosure(pi: ExtensionAPI, selected: boolean, getMode: (session: string) => PlanModeState) {
  const originals = new Map<string, ToolDefinition>();
  const excluded = selected && cliUnavailable();
  let effective = false;
  let lastMode = "";
  let owner: ExtensionContext | undefined;

  function register(tool: ToolDefinition) {
    const namespace = namespaces.get(tool.name);
    if (!selected || excluded || !namespace || (tool.exposure && tool.exposure !== "direct") || tool.defaultActive === false) {
      pi.registerTool(tool);
      return;
    }
    originals.set(tool.name, tool);
    pi.registerTool({ ...tool, exposure: "deferred", namespace });
  }

  if (selected && !excluded) {
    pi.on("session_start", (_event, ctx) => {
      owner = ctx;
      lastMode = "";
      const status = nativeSearch(pi);
      recordDisclosure(pi, status);
      effective = status.effective;
      if (!effective) {
        // Pi has now bound the filtered registry. Re-register only our own definitions;
        // excluded names stay excluded and the host retains existing activation order.
        for (const tool of originals.values()) pi.registerTool(tool);
      }
    });
    pi.on("session_shutdown", () => { owner = undefined; });
    pi.on("before_agent_start", (_event, ctx) => ensureModeTools(ctx.sessionManager.getSessionId()));
  } else {
    recordDisclosure(pi, selected ? { selected, effective: false, reason: "disabled" } : { selected, effective: false });
  }

  // Plan and read-only policy can deny search itself. Append the already permitted
  // controls once on entry, including restored modes, without changing either gate.
  function applyModeTools(session: string) {
    if (!effective || !owner || owner.sessionManager.getSessionId() !== session) return;
    const mode = getMode(session);
    const resolved = resolveOwnerPermission(permissionOwnerFromContext(owner));
    const key = `${mode.mode}:${mode.epoch}:${resolved.mode}:${resolved.legacy}`;
    if (lastMode === key) return;
    if (mode.mode === "normal" && (resolved.mode !== "readOnly" || resolved.legacy)) { lastMode = key; return; }
    const active = pi.getActiveTools();
    const tools = pi.getAllTools();
    const source = tools.find(tool => tool.name === "Agent")?.sourceInfo?.path;
    const add = tools.filter(tool => {
      const name = tool.name;
      if ((source && tool.sourceInfo?.path !== source) || !originals.has(name) || active.includes(name) || tool.exposure !== "deferred" ||
          tool.namespace?.name !== namespaces.get(name)?.name) return false;
      const input = { object: mode.selectedObject };
      return !evaluatePlanTool(mode, { toolName: name, input }) &&
        !evaluatePermissionGate({ resolved, provenance: "forge", call: { toolName: name, input } }).block;
    }).map(tool => tool.name);
    if (add.length) pi.setActiveTools([...active, ...add]);
    lastMode = key;
  }

  function ensureModeTools(session: string) {
    try { applyModeTools(session); } catch {
      // Disclosure failure cannot turn an already committed mode transition into a business failure.
      recordDisclosure(pi, { selected, effective: false, reason: "unavailable" });
    }
  }

  return { register, ensureModeTools, effective: () => effective };
}
