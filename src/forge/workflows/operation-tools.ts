import { validateToolArguments } from "@earendil-works/pi-ai";
import { parseArgs, type ExtensionAPI, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { toolProvenance } from "../permission-gate.js";
import { Text } from "../../ui/tui-shim.js";
import { workflowToolResult } from "../../ui/workflow-tool-summary.js";

const controls = ["pause", "resume", "stop"];
const supervision = ["pause", "resume", "discard"];
const modes = ["crew", "swarm"];
const planning = ["new", "enter", "edit", "exit"];
const decisions = ["approve", "approve_run", "run", "reopen", "discard"];
const choices = (items: string[]) => Type.Union(items.map(item => Type.Literal(item)));
const strict = { additionalProperties: false };
const object = Type.String({ minLength: 1 });
const mode = choices(modes);

// Keep the exact contract in Pi's validator. Only repeated nested shapes use
// inline signatures on the wire; callers still pass native objects, not JSON text.
const checks = "{kind:shell,cmd,timeoutSec?}|{kind:contains,file,text}";
const plans = "[{path,digest,stop:checked|accepted}]";
const record = "{agreement?,tentative?:string[],feedback?:string[],reason?,stopPoint?,sources?:[{kind:plan|file|openspec,id,task?,entry?,revision?,digest?}]}";
const task = "{id,description,dependencies:ID[],acceptance:string[],wave?:int,agent?,isolation?:worktree,claims?:[{path,mode:read|write|exclusive}],checks?:[{kind:contains,file,text}]}";
const signatures: Record<string, Record<string,string>> = {
  plan_write: { plan: `{goal,context,approach,tasks:string[],risks,acceptance:string[],nonGoals?:string[],requirements?:string[],checkPurposes?:string[],revisions?:string[],stopPoint?,checks?:[${checks}]}`,
    patch: "{path,digest,task?,done?:bool,evidence?,stopPoint?,text?,add?:string[],remove?:true,check?,reason?,suggestion?}" },
  plan_list: { project: "{search?,kind?,path?,status?,offset?:int,limit?:int,detail?:bool}" },
  plan_show: { select: "{path,digest}" },
  goal_write: { plans, checks: `[${checks}]` },
  goal_attach: { checks: `[${checks}]` },
  goal_approve: { revise: `{version:int,reason,plans:${plans}}` },
  run_start: { tasks: `[${task}]`, record },
  run_update: { update: "{generation:int,reason,tasks:run_start.tasks,tentative?:string[],remove?:ID[],control?:{task,action:cancel|correct|finish,callId?}}" },
  work_update: { record },
};
export function conciseTool(tool: ToolDefinition): ToolDefinition {
  const renderResult: NonNullable<ToolDefinition["renderResult"]> = (result, options, _theme, context) =>
    workflowToolResult(result, options.expanded, context.isError);
  const renderCall: NonNullable<ToolDefinition["renderCall"]> = (args, _theme, context) =>
    new Text(context.expanded ? `${tool.name}
${JSON.stringify(args, null, 2)}` : tool.name, 0, 0);
  const displayed = { ...tool, renderCall: tool.renderCall ?? renderCall, renderResult: tool.renderResult ?? renderResult };
  const signature = signatures[tool.name];
  if (!signature) return displayed;
  const parameters = tool.parameters as any;
  const properties = { ...parameters.properties };
  for (const [name, description] of Object.entries(signature)) {
    properties[name] = properties[name].type === "array" ? Type.Array(Type.Object({}), { description }) : Type.Object({}, { description });
  }
  return { ...displayed, parameters: { ...parameters, properties }, prepareArguments(args) {
    return validateToolArguments(tool, { type: "toolCall", id: tool.name, name: tool.name, arguments: args as any });
  } };
}

/** Pi hides declarations, not capabilities. Keep original handlers active for
 * integrations, transcript recall and revocation. Never activate a missing tool. */
export function registerOperations(pi: ExtensionAPI, legacy: Map<string, ToolDefinition>, begin: any, progressive: boolean) {
  const cli = parseArgs(process.argv.slice(2));
  const plans = (actions: string[]) => actions.map(action => `plan_${action}`);
  const graph = modes.map(m => `${m}_begin`);
  const operations = [
    { name: "plan_mode", description: "Request explicit Plan Mode (new/enter/edit) or exit. Never writes a plan.",
      targets: plans(planning), schema: Type.Object({ action: choices(planning), object: Type.Optional(object) }, strict) },
    { name: "plan_decide", description: "Trusted decision: approve only, approve_run combined, run approved, reopen or discard. Optional mode for run only.",
      targets: plans(decisions), schema: Type.Object({ action: choices(decisions), object, mode: Type.Optional(Type.String()) }, strict) },
    { name: "run_control", description: "Request trusted execution control. Pause holds dispatch; stop does not certify child termination. For supervision use goal_control.",
      targets: plans(controls), schema: Type.Object({ action: choices(controls), object }, strict) },
    { name: "goal_control", description: "Request trusted Goal supervision control, not dispatch control. Never resets usage.",
      targets: supervision.map(a => `goal_${a}`), schema: Type.Object({ action: choices(supervision), object }, strict) },
    { name: "run_start", description: "Request a trusted execution proposal. Crew needs task waves; Swarm uses dependencies. No automatic approval.",
      targets: graph, schema: Type.Object({ mode, object, objective: Type.String(), tasks: Type.Array(begin.properties.tasks.items, { minItems: 1 }), seats: begin.properties.seats, record: begin.properties.record }, strict) },
    { name: "run_update", description: "Adaptive only: Crew after wave settlement; Swarm unissued tasks. Control: tasks:[], callId required except queued cancel. Delivery is not stop.",
      targets: graph, schema: Type.Object({ mode, object, update: Type.Optional(begin.properties.update, false) }, strict) },
    { name: "work_update", description: "Save notes and stop point only, at current generation. No dispatch, receipts, approval or settlement.",
      targets: graph, schema: Type.Object({ mode, object, generation: Type.Integer(), record: Type.Optional(begin.properties.record, false) }, strict) },
    { name: "run_verify", description: "Request closure after accepted tasks and confirmed stops. For Plan checks use plan_close.",
      targets: modes.map(m => `${m}_close`), schema: Type.Object({ mode, object }, strict) },
  ];
  function disabled(name: string) {
    const matches = (pattern: string) => /^[a-z_0-9*]+$/.test(pattern) && new RegExp("^" + pattern.replaceAll("*", ".*") + "$").test(name);
    if (cli.excludeTools?.some(matches)) return true;
    let excluded = false;
    for (const item of [...(pi.getSettings?.().defaultTools ?? []), ...(cli.tools ?? [])]) {
      if (/^[+-]/.test(item) && matches(item.slice(1))) excluded = item.startsWith("-");
    }
    return excluded;
  }
  const owned = (name: string) => toolProvenance(pi, name) === "forge";
  let compatibility = true;
  if (!progressive) pi.on?.("session_start", (_, ctx) => {
    compatibility = true;
    try {
      compatibility = !!cli.tools || !!pi.getSettings().defaultTools || ctx.sessionManager.getBranch().some(entry => entry.type === "message");
    } catch { /* Keep original declarations on an unknown host. */ }
  });
  const groups = new Map(operations.map(op => [op.targets.join(), op.targets]));
  function checkLegacy(name: string, input: any) {
    const op = operations.find(o => o.targets.includes(name) && (o.targets !== graph ||
      o.name === (input.update ? "run_update" : input.recordOnly ? "work_update" : "run_start")));
    if (!op) return;
    const explicitSubset = !!cli.tools || !!pi.getSettings?.().defaultTools;
    if (disabled(op.name) || (!progressive && !explicitSubset && pi.getAllTools().some(t => t.name === op.name) && (!owned(op.name) || !pi.getActiveTools().includes(op.name))))
      throw Error(`${op.name} disabled or ambiguous`);
  }
  if (!progressive) for (const op of operations) pi.registerTool(conciseTool({
    name: op.name, label: op.name, description: op.description, parameters: op.schema,
    prepareLoadout({ declared }) {
      if (declared.find(t => operations.some(o => o.name === t.name))?.name !== op.name) return;
      const active = new Set(declared.map(t => t.name));
      const hiddenDeclarations: string[] = [];
      for (const targets of groups.values()) {
        const related = operations.filter(o => o.targets === targets).map(o => o.name);
        const compact = !compatibility && [...targets, ...related].every(n => active.has(n) && owned(n));
        hiddenDeclarations.push(...(compact ? targets : related.filter(n => active.has(n) && owned(n))));
      }
      return { hiddenDeclarations };
    },
    async execute(id, input, signal, update, ctx) {
      if (!Value.Check(op.schema, input)) throw Error(`Invalid ${op.name} arguments`);
      const { action, ...args } = input as any;
      const index = action ? op.targets.findIndex(t => t === `plan_${action}` || t === `goal_${action}`) : modes.indexOf(args.mode);
      const target = op.targets[index];
      const active = pi.getActiveTools();
      if (!target || ![op.name, target].every(n => owned(n) && active.includes(n))) throw Error(`${target ?? op.name} unavailable or ambiguous`);
      if (!action) delete args.mode;
      if (op.name === "work_update") args.recordOnly = true;
      if (action === "exit" && args.object || action && action !== "run" && args.mode !== undefined) throw Error("Unexpected decision argument");
      const original = legacy.get(target)!;
      if (!Value.Check(original.parameters as unknown as import("@sinclair/typebox").TSchema, args)) throw Error(`Invalid ${target} arguments`);
      return original.execute(id, args, signal, update, ctx);
    },
  }));
  // A shared result carries only the entry name in session_search. Do not
  // disclose it after a constituent grant was withdrawn or changed ownership.
  function recallTools() {
    const active = pi.getActiveTools();
    const available = new Set(active);
    return active.filter(name => {
      const shared = operations.find(o => o.name === name);
      if (shared) return owned(name) && shared.targets.every(t => available.has(t) && owned(t));
      if (!legacy.has(name)) return true;
      if (!owned(name)) return false;
      return operations.filter(o => o.targets.includes(name)).every(o => !disabled(o.name) &&
        (progressive || !!cli.tools || !!pi.getSettings?.().defaultTools || available.has(o.name) && owned(o.name)));
    });
  }
  return { checkLegacy, recallTools };
}
