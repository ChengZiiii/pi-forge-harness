import { parseArgs, type ExtensionAPI, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type, type TSchema } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { toolProvenance } from "../permission-gate.js";
import { Text } from "../../ui/tui-shim.js";
import { workflowToolResult } from "../../ui/workflow-tool-summary.js";

const controls = ["pause", "resume", "stop"];
const supervision = ["pause", "resume", "discard", "attach", "detach"];
const modes = ["crew", "swarm"];
const planning = ["new", "enter", "edit", "exit", "help"];
const decisions = ["approve", "approve_run", "run", "reopen", "discard"];
const choices = (items: string[]) => Type.Union(items.map(item => Type.Literal(item)));
const strict = { additionalProperties: false };
const object = Type.String({ minLength: 1 });
const mode = choices(modes);

export function conciseTool(tool: ToolDefinition): ToolDefinition {
  const renderResult: NonNullable<ToolDefinition["renderResult"]> = (result, options, _theme, context) =>
    workflowToolResult(result, options.expanded, context.isError);
  const renderCall: NonNullable<ToolDefinition["renderCall"]> = (args, _theme, context) =>
    new Text(context.expanded ? `${tool.name}
${JSON.stringify(args, null, 2)}` : tool.name, 0, 0);
  return { ...tool, renderCall: tool.renderCall ?? renderCall, renderResult: tool.renderResult ?? renderResult };
}

/** Pi hides declarations, not capabilities. Keep original handlers active for
 * integrations, transcript recall and revocation. Never activate a missing tool. */
export function registerOperations(pi: ExtensionAPI, legacy: Map<string, ToolDefinition>, begin: any, progressive: boolean,
  register: (tool: ToolDefinition) => void, getMode: (session: string) => { mode: string }) {
  const cli = parseArgs(process.argv.slice(2));
  const plans = (actions: string[]) => actions.map(action => `plan_${action}`);
  const graph = modes.map(m => `${m}_begin`);
  const attach = legacy.get("goal_attach")!.parameters as any;
  const operations = [
    { name: "plan_mode", description: "Explicit Plan Mode or help. In Plan Mode use plan_write for the bound draft.",
      targets: plans(planning), schema: Type.Object({ action: choices(planning), object: Type.Optional(object) }, strict) },
    { name: "plan_decide", description: "Trusted decision: approve only, approve_run combined, run approved, reopen or discard. Optional mode for run only.",
      targets: plans(decisions), schema: Type.Object({ action: choices(decisions), object, mode: Type.Optional(Type.String()) }, strict) },
    { name: "run_control", description: "Managed execution only: managed (no object) reveals Plan decisions, progress, Crew/Swarm runs and settlement. Pause holds dispatch; stop is not proof of termination.",
      targets: plans(controls), schema: Type.Object({ action: choices([...controls, "managed"]), object: Type.Optional(object) },
        { ...strict, if: { properties: { action: { const: "managed" } } }, then: { not: { required: ["object"] } }, else: { required: ["object"] } }) },
    { name: "goal_start", description: "Approve a session Goal; draft binds a project Goal (path, digest, checks or plans) to a new object. Or revise scope. Retains prior usage.",
      targets: ["goal_approve"], schema: legacy.get("goal_approve")!.parameters as unknown as TSchema },
    { name: "goal_status", description: "Inspect session Goal supervision and remaining budget.",
      targets: ["goal_check"], schema: Type.Object({ object }, strict) },
    { name: "goal_control", description: "Control supervision, not dispatch. Attach requires maxTurns and authorized plan or description + checks. Usage is retained.",
      targets: supervision.map(a => `goal_${a}`), schema: Type.Object({ ...attach.properties, maxTurns: Type.Optional(attach.properties.maxTurns), action: choices(supervision) },
        { ...strict, if: { properties: { action: { const: "attach" } } }, then: { required: ["maxTurns"] } }) },
    { name: "run_start", description: "Request a trusted execution proposal. Crew needs task waves; Swarm uses dependencies. No automatic approval.",
      targets: graph, schema: Type.Object({ mode, object, objective: Type.String(), tasks: Type.Array(begin.properties.tasks.items, { minItems: 1 }), seats: begin.properties.seats, record: begin.properties.record }, strict) },
    { name: "run_update", description: "Adaptive only: Crew after wave settlement; Swarm unissued tasks. Control: tasks:[], callId required except queued cancel. Delivery is not stop.",
      targets: graph, schema: Type.Object({ mode, object, update: Type.Optional(begin.properties.update, false) }, strict) },
    { name: "work_update", description: "Save notes and stop point only, at current generation. No dispatch, receipts, approval or settlement.",
      targets: graph, schema: Type.Object({ mode, object, generation: Type.Integer(), record: Type.Optional(begin.properties.record, false) }, strict) },
    { name: "run_verify", description: "Request closure after accepted tasks and confirmed stops. For Plan checks use plan_close.",
      targets: modes.map(m => `${m}_close`), schema: Type.Object({ mode, object }, strict) },
  ];
  const matchesTool = (name: string) => (pattern: string) => /^[a-z_0-9*]+$/.test(pattern) &&
    new RegExp("^" + pattern.replaceAll("*", ".*") + "$").test(name);
  function disabled(name: string) {
    const matches = matchesTool(name);
    if (cli.excludeTools?.some(matches)) return true;
    let excluded = false;
    for (const item of [...(pi.getSettings?.().defaultTools ?? []), ...(cli.tools ?? [])]) {
      if (/^[+-]/.test(item) && matches(item.slice(1))) excluded = item.startsWith("-");
    }
    return excluded;
  }
  const managed = ["plan_decide", "plan_tick", "plan_close", "run_start", "run_update", "work_update", "run_verify",
    "swarm_status", "swarm_update", "plan_handoff", "plan_write", "goal_write"];
  let showManaged = false;
  let planningMode = false;
  function refresh(mode: boolean, show: boolean) {
    if (planningMode === mode && showManaged === show) return;
    planningMode = mode;
    showManaged = show;
    // Recompute hidden declarations without adding, dropping or reordering active tools.
    pi.setActiveTools(pi.getActiveTools());
  }
  pi.on?.("before_agent_start", (_event, ctx) => refresh(getMode(ctx.sessionManager.getSessionId()).mode === "plan", false));

  function grants(active = pi.getActiveTools()) {
    const registry = pi.getAllTools();
    const snapshot = { getAllTools: () => registry } as ExtensionAPI;
    const owned = (name: string) => toolProvenance(snapshot, name) === "forge";
    const deferred = (name: string) => progressive && registry.some(t => t.name === name && t.exposure === "deferred");
    const allowed = (name: string) => !disabled(name) && owned(name) && (active.includes(name) || deferred(name));
    // --tools filters the registry; a settings allowlist can leave the other
    // spelling registered but inactive. Neither is a denial of the same action.
    const selected = cli.tools?.some(t => !/^[+-]/.test(t)) ? cli.tools : pi.getSettings?.().defaultTools;
    function synonym(name: string, other: string) {
      if (disabled(other)) return false;
      if (allowed(other)) return true;
      if (registry.some(t => t.name === other) && !owned(other)) return false;
      return !!selected?.some(matchesTool(name)) && !selected.some(matchesTool(other));
    }
    return { owned, allowed, deferred, synonym };
  }
  const groups = new Map(operations.map(op => [op.targets.join(), op.targets]));
  // History stores only the tool name, so every possible action must remain authorized.
  function denial(name: string, input: any, access?: ReturnType<typeof grants>) {
    const permits = (other: string) => (access ??= grants()).synonym(name, other);
    const action = input?.update ? "run_update" : input?.recordOnly ? "work_update" : "run_start";
    for (const op of operations) {
      if (op.targets.includes(name) && (!input || op.targets !== graph || op.name === action) && !permits(op.name))
        return `${op.name} disabled or ambiguous`;
    }
    if ((name === "goal_approve" || name === "goal_start") && (!input || input.draft) && !(access ?? grants()).allowed("goal_write")) return "goal_write unavailable or ambiguous";
    const aliases: string[] = [];
    if (name === "plan_list") aliases.push("workflow_list");
    if (name === "plan_show") aliases.push("workflow_show");
    if (name === "workflow_list") aliases.push("plan_list");
    if (name === "workflow_show") aliases.push("plan_show");
    if (name === "plan_write" && (!input || input.patch)) aliases.push("workflow_update");
    if (name === "goal_write" || (name === "plan_write" && !input?.patch)) aliases.push("workflow_create");
    if (["workflow_create", "workflow_update", "workflow_archive"].includes(name)) {
      for (const kind of ["plan", "goal"]) if (!input || input.kind === kind) aliases.push(`${kind}_write`);
    }
    const missing = aliases.find(other => !permits(other));
    if (missing) return `${missing} unavailable or ambiguous`;
  }
  function checkLegacy(name: string, input: any) {
    const reason = denial(name, input);
    if (reason) throw Error(reason);
  }
  for (const op of operations) register(conciseTool({
    name: op.name, label: op.name, description: op.description, parameters: op.schema as ToolDefinition["parameters"],
    prepareLoadout({ declared }) {
      if (declared.find(t => operations.some(o => o.name === t.name))?.name !== op.name) return;
      const active = declared.map(t => t.name);
      const { owned, deferred } = grants(active);
      // Native search already selected this subset. Do not hide the requested result.
      if (deferred(op.name)) return;
      const live = (name: string) => active.includes(name) && owned(name);
      const hidden = new Set<string>();
      for (const targets of groups.values()) {
        const related = operations.filter(o => o.targets === targets).map(o => o.name);
        const compact = [...targets, ...related].every(live);
        for (const n of compact ? targets : related.filter(live)) hidden.add(n);
      }
      if (live("workflow_list") && live("plan_list")) hidden.add("plan_list");
      if (live("workflow_show") && live("plan_show")) hidden.add("plan_show");
      if (!showManaged && !planningMode && live("run_control") && !hidden.has("run_control")) {
        for (const name of managed) {
          if ((name === "plan_write" || name === "goal_write") && !(live("workflow_create") && live("workflow_update"))) continue;
          if (live(name)) hidden.add(name);
        }
      }
      return { hiddenDeclarations: [...hidden] };
    },
    async execute(id, input, signal, update, ctx) {
      if (!Value.Check(op.schema, input)) {
        const error = Value.Errors(op.schema, input).First();
        throw Error(`Invalid ${op.name} arguments at ${error?.path || "/"}: ${error?.message}`);
      }
      const { action, ...args } = input as any;
      const active = pi.getActiveTools();
      const { allowed } = grants(active);
      if (!allowed(op.name)) throw Error(`${op.name} unavailable or ambiguous`);
      if (op.name === "run_control" && action === "managed") {
        if (args.object !== undefined) throw Error("managed takes no object");
        refresh(planningMode, true);
        return { content: [{ type: "text", text: `Managed tools (no execution started): ${managed.filter(allowed).join(", ")}` }], details: {} };
      }
      const index = op.targets.length === 1 ? 0 : action ? op.targets.findIndex(t => t === `plan_${action}` || t === `goal_${action}`) : modes.indexOf(args.mode);
      const target = op.targets[index];
      if (!target || !allowed(target)) throw Error(`${target ?? op.name} unavailable or ambiguous`);
      if (!action) delete args.mode;
      if (op.name === "work_update") args.recordOnly = true;
      if ((action === "exit" || action === "help") && args.object || action && action !== "run" && args.mode !== undefined) throw Error("Unexpected decision argument");
      const original = legacy.get(target)!;
      if (!Value.Check(original.parameters as unknown as TSchema, args)) throw Error(`Invalid ${target} arguments`);
      const result = await original.execute(id, args, signal, update, ctx);
      if (op.name === "plan_mode" && action !== "help") refresh(getMode(ctx.sessionManager.getSessionId()).mode === "plan", showManaged);
      return result;
    },
  }));
  // A shared result carries only the entry name in session_search.
  function recallTools() {
    const active = pi.getActiveTools();
    const access = grants(active);
    const { allowed } = access;
    return active.filter(name => {
      const shared = operations.find(o => o.name === name);
      if (shared) return allowed(name) && shared.targets.every(allowed) && !denial(name, undefined, access);
      if (!legacy.has(name)) return true;
      return allowed(name) && !denial(name, undefined, access);
    });
  }
  return { checkLegacy, recallTools };
}
