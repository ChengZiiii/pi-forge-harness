import { Type } from "@sinclair/typebox";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { digestPlan, goalDigest, type WorkflowState, type registerWorkflows } from "./index.js";
import { parsePlan, renderPlan, transitionStatus, type PlanInput } from "./plan-file.js";
import { normalizeSwarmPath, type SwarmTask } from "./swarm-scheduler.js";
import { renderGoalDashboard } from "./goal-dashboard.js";

type Workflows = ReturnType<typeof registerWorkflows> & {
  replace(state: WorkflowState, expectedGeneration: number): unknown;
  handoff(session: string, object: string, targetSession: string): WorkflowState;
};

/** Command wiring requires a transactional replace implementation from the host. */
export function registerWorkflowCommands(pi: ExtensionAPI, workflows: Workflows, goalChanged?: (session: string) => void): void {
  const session = (ctx: { sessionManager: { getSessionId(): string } }) => ctx.sessionManager.getSessionId();
  const find = (sid: string, object: string) => workflows.getState(sid, object);
  const save = (state: WorkflowState, generation: number) => {
    return workflows.replace(state, generation);
  };
  const output = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }], details: {} });
  // Referenced object/task ids must survive slash-command tokenization.
  const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
  const validateId = (value: unknown, label: string): string => {
    if (typeof value !== "string" || !ID_RE.test(value)) throw new Error(`Invalid ${label}: use 1-128 characters [A-Za-z0-9_.:-], starting alphanumeric`);
    return value;
  };
  const requireTrusted = (ctx: any) => {
    if (!ctx?.hasUI) throw new Error("Trusted user interaction unavailable");
    if (typeof ctx.isProjectTrusted !== "function" || ctx.isProjectTrusted() !== true) throw new Error("Trusted project required for workflow authorization");
  };
  const create = (sid: string, object: string, plan?: string) => {
    validateId(object, "object id");
    const state: WorkflowState = { session: sid, object, generation: 0, plan, mode: "solo", paused: false, stopped: false, consumed: [] };
    workflows.bind(state);
    return { ...state, notice: "Draft plan is read-only in this session; only read/grep/find/ls and plan_write are allowed until a trusted /plan approve or /plan discard." };
  };
  const control = async (action: string, object: string, ctx: ExtensionCommandContext) => {
    validateId(object, "object id");
    const sid = session(ctx), state = find(sid, object), generation = state.generation;
    requireTrusted(ctx);
    const digest = workflows.decisionDigest(sid, object);
    const yes = await ctx.ui.confirm(`Workflow ${action}: ${object}`, `Session: ${sid}\nGeneration: ${generation}\nDigest: ${digest}\n\n${state.plan ?? JSON.stringify(state, null, 2)}`);
    if (!yes) return "Cancelled";
    const current = find(sid, object);
    if (current.generation !== generation || workflows.decisionDigest(sid, object) !== digest) throw new Error("Workflow changed during confirmation");
    if (action === "approve" || action === "reopen") {
      if (!current.plan) throw new Error("No plan");
      current.plan = transitionStatus(current.plan, "approved", new Date().toISOString());
      current.approvedDigest = digestPlan(current.plan);
      delete current.planCompletion;
    } else if (action === "pause") current.paused = true;
    else if (action === "resume") { current.paused = false; current.stopped = false; }
    else if (action === "stop") current.stopped = true;
    else if (action === "discard") { current.stopped = true; if (current.plan) { current.plan = transitionStatus(current.plan, "abandoned", new Date().toISOString()); current.approvedDigest = undefined; } }
    else throw new Error("Unknown control action");
    return save(current, generation);
  };
  const commandTools = new Map<string, (args: any, sid: string, ctx: any, signal?: AbortSignal) => unknown | Promise<unknown>>();
  for (const name of ["plan", "goal", "crew", "swarm"] as const) {
    pi.registerCommand(name, { description: `Inspect and control ${name} workflows`, handler: async (args, ctx) => {
      try {
        const [action = "list", object, ...rest] = args.trim() ? args.trim().split(/\s+/) : [];
        if (action === "list" || (name === "goal" && action === "dashboard")) { const states = workflows.snapshot(session(ctx)); ctx.ui.notify(name === "goal" ? renderGoalDashboard(states) : JSON.stringify(states, null, 2), "info"); return; }
        if (!object) throw new Error(`Usage: /${name} <show|approve|reopen|pause|resume|stop|discard> <object>`);
        validateId(object, "object id");
        if (action === "show" || action === "status" || action === "check") { ctx.ui.notify(JSON.stringify(find(session(ctx), object), null, 2), "info"); return; }
        if (name === "goal" && (action === "attach" || action === "detach")) {
          const proposal = action === "attach" ? { maxTurns: Number(rest[0]), maxMinutes: rest[1] === undefined ? undefined : Number(rest[1]) } : undefined;
          const result = action === "attach"
            ? await confirmGoalAttach(session(ctx), object, ctx, proposal)
            : await confirmChange(session(ctx), object, ctx, "goal detach", state => { if (!state.goal) throw new Error("No goal"); delete state.goal; });
          ctx.ui.notify(JSON.stringify(result, null, 2), "info"); return;
        }
        if (name === "plan" && action === "handoff") {
          const targetSession = rest[0];
          if (!targetSession) throw new Error("Usage: /plan handoff <object> <targetSession>");
          const result = await confirmHandoff(session(ctx), object, targetSession, ctx);
          ctx.ui.notify(JSON.stringify(result, null, 2), "info"); return;
        }
        if ((name === "crew" || name === "swarm") && action === "begin") {
          const proposal = JSON.parse(rest.join(" "));
          const result = await confirmBegin(session(ctx), { ...proposal, object }, name, ctx);
          ctx.ui.notify(JSON.stringify(result, null, 2), "info"); return;
        }
        const tool = commandTools.get(`${name}_${action}`);
        if (!tool) throw new Error(`Unknown ${name} action: ${action}`);
        const options = rest.length ? JSON.parse(rest.join(" ")) : {};
        const result = await tool({ ...options, object }, session(ctx), ctx);
        ctx.ui.notify(JSON.stringify(result, null, 2), "info");
      } catch (error) { ctx.ui.notify(error instanceof Error ? error.message : String(error), "error"); }
    } });
  }
  const objectSchema = Type.Object({ object: Type.String({ minLength: 1 }) });
  const register = (name: string, description: string, parameters: any, execute: (args: any, sid: string, ctx: any, signal?: AbortSignal) => unknown | Promise<unknown>) => {
    commandTools.set(name, execute);
    pi.registerTool({ name, label: name, description, parameters, execute: async (_id, args, signal, _update, ctx) => output(await execute(args, session(ctx), ctx, signal)) });
  };
  const confirmChange = async (sid: string, object: string, ctx: any, action: string, apply: (state: WorkflowState) => void, proposal?: unknown) => {
    validateId(object, "object id");
    const state = find(sid, object), generation = state.generation;
    requireTrusted(ctx);
    const digest = workflows.decisionDigest(sid, object);
    if (!await ctx.ui.confirm(`Workflow ${action}: ${object}`, `Session: ${sid}\nGeneration: ${generation}\nDigest: ${digest}\n\n${JSON.stringify({ state, proposal }, null, 2)}`)) return { cancelled: true };
    const current = find(sid, object);
    if (current.generation !== generation || workflows.decisionDigest(sid, object) !== digest) throw new Error("Workflow changed during confirmation");
    apply(current);
    const saved = save(current, generation);
    if (action.startsWith("goal ")) goalChanged?.(sid);
    return saved;
  };
  const confirmHandoff = async (sid: string, object: string, targetSession: string, ctx: any) => {
    if (!targetSession || targetSession === sid) throw new Error("Handoff target session required and must differ");
    validateId(object, "object id");
    const state = find(sid, object), generation = state.generation;
    requireTrusted(ctx);
    const digest = workflows.decisionDigest(sid, object);
    if (!await ctx.ui.confirm(`Workflow handoff: ${object}`, `From: ${sid}\nTo: ${targetSession}\nGeneration: ${generation}\nDigest: ${digest}\n\n${JSON.stringify(state, null, 2)}`)) return { cancelled: true };
    const current = find(sid, object);
    if (current.generation !== generation || workflows.decisionDigest(sid, object) !== digest) throw new Error("Workflow changed during confirmation");
    return workflows.handoff(sid, object, targetSession);
  };
  const budget = (args: any) => {
    const maxMinutes = args.maxMinutes ?? 4320, maxTurns = args.maxTurns;
    if (!Number.isFinite(maxMinutes) || maxMinutes <= 0 || !Number.isSafeInteger(maxTurns) || maxTurns <= 0) throw new Error("Goal requires finite positive minutes and integer turns");
    return { maxMinutes, maxTurns, elapsedMinutes: 0, turnsUsed: 0, noProgress: 0 };
  };
  const confirmGoalAttach = async (sid: string, object: string, ctx: any, args: any, signal?: AbortSignal) => {
    validateId(object, "object id");
    const state = find(sid, object), generation = state.generation;
    if (state.goal) throw new Error("Goal already attached");
    const proposal = structuredClone(args);
    let description = proposal.description, checks = proposal.checks;
    if (description === undefined && checks === undefined && state.plan && state.approvedDigest === digestPlan(state.plan)) {
      const plan = parsePlan(state.plan);
      if (plan.status === "approved") { description = plan.goal; checks = plan.checks; }
    }
    if (typeof description !== "string" || !description.trim() || !Array.isArray(checks) || !checks.length) throw new Error("Goal description and checks required from an approved plan or explicit proposal");
    for (const check of checks) {
      if (!check || (check.kind === "shell" ? typeof check.cmd !== "string" || !check.cmd.trim() || (check.timeoutSec !== undefined && (!Number.isFinite(check.timeoutSec) || check.timeoutSec <= 0)) : check.kind !== "contains" || typeof check.file !== "string" || !check.file.trim() || typeof check.text !== "string" || !check.text.trim())) throw new Error("Invalid goal check");
    }
    const goal = { ...budget(proposal), description, checks: structuredClone(checks) };
    if (signal?.aborted) throw new Error("Goal attachment cancelled");
    requireTrusted(ctx);
    const digest = workflows.decisionDigest(sid, object);
    const shellChecks = goal.checks.filter((c: any) => c.kind === "shell");
    const shellNotice = shellChecks.length
      ? `\n\nSHELL CHECKS (separate authorization, host-executed, bounded timeout):\n` + shellChecks.map((c: any, i: number) => `#${i + 1}: ${c.cmd} (timeout ${c.timeoutSec ?? 120}s; side effects and repeat execution possible)`).join("\n")
      : "";
    if (!await ctx.ui.confirm(`Workflow goal attach: ${object}`, `Session: ${sid}\nGeneration: ${generation}\nDigest: ${digest}\n\n${JSON.stringify({ state, proposal: goal }, null, 2)}${shellNotice}`)) return { cancelled: true };
    if (signal?.aborted) throw new Error("Goal attachment cancelled");
    if (session(ctx) !== sid) throw new Error("Session changed during confirmation");
    const current = find(sid, object);
    if (current.generation !== generation || workflows.decisionDigest(sid, object) !== digest) throw new Error("Workflow changed during confirmation");
    current.goal = { ...goal, startedAt: Date.now(), authorization: goalDigest(goal) };
    const saved = save(current, generation);
    goalChanged?.(sid);
    return saved;
  };
  const taskSchema = Type.Object({ id: Type.String({ minLength: 1 }), description: Type.String({ minLength: 1 }), dependencies: Type.Array(Type.String()), claims: Type.Array(Type.Object({ path: Type.String(), mode: Type.Union([Type.Literal("read"), Type.Literal("write"), Type.Literal("exclusive")]) })), acceptance: Type.Array(Type.String()), checks: Type.Optional(Type.Array(Type.Object({ kind: Type.Literal("contains"), file: Type.String({ minLength: 1 }), text: Type.String({ minLength: 1 }) }), { minItems: 1 })), wave: Type.Optional(Type.Integer({ minimum: 1 })) });
  const beginSchema = Type.Object({ object: Type.String({ minLength: 1 }), objective: Type.String({ minLength: 1 }), seats: Type.Optional(Type.Integer({ minimum: 1 })), tasks: Type.Array(taskSchema, { minItems: 1 }) });
  const begin = (sid: string, args: any, mode: "crew" | "swarm", state: WorkflowState) => {
    if (state.mode !== "solo" || state.swarm) throw new Error("Execution mode already active");
    if (!args.objective?.trim() || !Array.isArray(args.tasks) || !args.tasks.length || !Number.isSafeInteger(args.seats ?? 4) || (args.seats ?? 4) < 1) throw new Error("Invalid execution plan");
    const ids = new Set<string>();
    for (const task of args.tasks) {
      validateId(task.id, "task id");
      if (ids.has(task.id) || !task.description?.trim() || !Array.isArray(task.dependencies) || !Array.isArray(task.claims) || !Array.isArray(task.acceptance) || (mode === "crew" && (!Number.isSafeInteger(task.wave) || task.wave < 1))) throw new Error("Invalid or duplicate task");
      ids.add(task.id);
      for (const claim of task.claims) { normalizeSwarmPath(claim.path); if (!["read", "write", "exclusive"].includes(claim.mode)) throw new Error("Invalid claim mode"); }
      if (task.checks !== undefined) {
        if (!Array.isArray(task.checks) || !task.checks.length || task.checks.length !== task.acceptance.length) throw new Error("Checks must cover every acceptance criterion");
        for (const check of task.checks) {
          if (check.kind !== "contains" || typeof check.file !== "string" || typeof check.text !== "string" || !check.text.length || !normalizeSwarmPath(check.file)) throw new Error("Invalid contains check");
        }
      }
    }
    for (const task of args.tasks) if (task.dependencies.some((id: string) => !ids.has(id) || id === task.id || (mode === "crew" && args.tasks.find((t: any) => t.id === id).wave > task.wave))) throw new Error("Invalid dependency");
    const visit = (id: string, trail: Set<string>) => { if (trail.has(id)) throw new Error("Cyclic dependencies"); const next = new Set(trail).add(id); for (const dep of args.tasks.find((t: any) => t.id === id).dependencies) visit(dep, next); };
    for (const id of ids) visit(id, new Set());
    state.mode = mode;
    state.swarm = { version: 1, runId: state.object, owner: sid, objective: args.objective, revision: 1, seats: args.seats ?? 4, state: "active", tasks: args.tasks.map((t: any): SwarmTask => ({ id: t.id, description: t.description, dependencies: [...t.dependencies], claims: structuredClone(t.claims), acceptance: [...t.acceptance], ...(t.checks ? { checks: structuredClone(t.checks) } : {}), state: "ready", attempts: [] })), ownedChildren: [] };
    if (mode === "crew") state.wave = Object.fromEntries(args.tasks.map((t: any) => [t.id, t.wave]));
  };
  const confirmBegin = async (sid: string, args: any, mode: "crew" | "swarm", ctx: any) => {
    validateId(args.object, "object id");
    const existing = workflows.snapshot(sid).find(s => s.object === args.object);
    const base: WorkflowState = existing ?? { session: sid, object: args.object, generation: 0, mode: "solo", paused: false, stopped: false, consumed: [] };
    const proposal = structuredClone(args);
    const proposed = structuredClone(base);
    begin(sid, proposal, mode, proposed);
    requireTrusted(ctx);
    const digest = existing ? workflows.decisionDigest(sid, args.object) : digestPlan(JSON.stringify(base));
    if (!await ctx.ui.confirm(`Workflow ${mode} begin: ${args.object}`, `Session: ${sid}\nGeneration: ${base.generation}\nDigest: ${digest}\n\n${JSON.stringify({ state: base, proposal }, null, 2)}`)) return { cancelled: true };
    if (existing) {
      const current = find(sid, args.object);
      if (current.generation !== base.generation || workflows.decisionDigest(sid, args.object) !== digest) throw new Error("Workflow changed during confirmation");
      begin(sid, proposal, mode, current);
      return save(current, base.generation);
    }
    if (workflows.snapshot(sid).some(s => s.object === args.object)) throw new Error("Workflow created during confirmation");
    workflows.bind(base);
    return save(proposed, base.generation);
  };
  register("plan_write", "Create a draft plan. Drafts do not authorize execution.", Type.Object({ object: Type.String({ minLength: 1 }), plan: Type.Object({ goal: Type.String(), context: Type.String(), approach: Type.String(), tasks: Type.Array(Type.String()), risks: Type.String(), acceptance: Type.Array(Type.String()), nonGoals: Type.Optional(Type.Array(Type.String())), checks: Type.Optional(Type.Array(Type.Union([Type.Object({ kind: Type.Literal("shell"), cmd: Type.String(), timeoutSec: Type.Optional(Type.Number()) }), Type.Object({ kind: Type.Literal("contains"), file: Type.String(), text: Type.String() })]))) }) }), (args, sid) => create(sid, args.object, renderPlan(args.plan as PlanInput, new Date().toISOString())));
  register("plan_handoff", "Hand off a workflow object to another trusted session", Type.Object({ object: Type.String({ minLength: 1 }), targetSession: Type.String({ minLength: 1 }) }), (args, sid, ctx) => confirmHandoff(sid, args.object, args.targetSession, ctx));
  register("plan_tick", "Mark an approved plan task complete", Type.Object({ object: Type.String(), task: Type.Integer({ minimum: 1 }) }), (args, sid) => workflows.tick(sid, args.object, args.task));
  register("plan_close", "Run frozen checks and validate acceptance evidence", Type.Object({ object: Type.String(), evidence: Type.Array(Type.Object({ criterion: Type.String(), pass: Type.Boolean(), evidence: Type.String() })) }), (args, sid) => workflows.accept(sid, args.object, args.evidence));
  const goalCheckSchema = Type.Union([Type.Object({kind:Type.Literal("shell"),cmd:Type.String({minLength:1}),timeoutSec:Type.Optional(Type.Number({exclusiveMinimum:0}))}),Type.Object({kind:Type.Literal("contains"),file:Type.String({minLength:1}),text:Type.String({minLength:1})})]);
  register("goal_write", "Create an unauthorized goal draft", Type.Object({ object: Type.String(), description: Type.Optional(Type.String({minLength:1})), checks: Type.Optional(Type.Array(goalCheckSchema,{minItems:1})), maxMinutes: Type.Optional(Type.Number({ exclusiveMinimum: 0 })), maxTurns: Type.Number({ exclusiveMinimum: 0 }) }), (args, sid) => {
    validateId(args.object, "object id");
    const state: WorkflowState = { session: sid, object: args.object, generation: 0, mode: "solo", paused: false, stopped: false, consumed: [], goal: { ...budget(args), description: args.description, checks: args.checks } };
    workflows.bind(state); return state;
  });
  register("goal_approve", "Approve and freeze goal description and checks", objectSchema, (args, sid, ctx) => confirmChange(sid, args.object, ctx, "goal approve", state => {
    const goal = state.goal;
    if (!goal || goal.completed || goal.authorization || !goal.description?.trim() || !Array.isArray(goal.checks) || !goal.checks.length) throw new Error("Unapproved goal description and checks required");
    for (const check of goal.checks) if (check.kind === "shell" ? !check.cmd?.trim() : check.kind !== "contains" || !check.file?.trim() || !check.text?.trim()) throw new Error("Invalid goal check");
    goal.startedAt = Date.now(); goal.authorization = goalDigest(goal);
  }));
  register("goal_check", "Show goal budget and supervision status", objectSchema, (args, sid) => { const s = find(sid, args.object); if (!s.goal) throw new Error("No goal"); return s; });
  register("swarm_status", "Show swarm state and currently admissible tasks", objectSchema, (args, sid) => ({ state: find(sid, args.object), ready: workflows.dispatch(sid, args.object) }));
  for (const action of ["approve", "reopen", "discard"] as const) register(`plan_${action}`, `Request trusted plan ${action}`, objectSchema, (args, _sid, ctx) => control(action, args.object, ctx));
  for (const action of ["pause", "resume", "discard"] as const) register(`goal_${action}`, `Request trusted goal ${action}`, objectSchema, (args, sid, ctx) => confirmChange(sid, args.object, ctx, `goal ${action}`, state => {
    if (!state.goal) throw new Error("No goal");
    if (action === "discard") delete state.goal;
    else if (action === "pause") state.paused = true;
    else { state.paused = false; state.stopped = false; }
  }));
  register("goal_complete", "Signal that the goal is ready for automatic frozen-check settlement", objectSchema, (args, sid) => workflows.requestGoalCompletion(sid, args.object));
  for (const mode of ["crew", "swarm"] as const) register(`${mode}_begin`, `Request trusted ${mode} execution plan`, beginSchema, (args, sid, ctx) => confirmBegin(sid, args, mode, ctx));
  for (const mode of ["crew", "swarm"] as const) register(`${mode}_close`, `Close ${mode} only after accepted tasks and confirmed stop`, objectSchema, (args, sid) => {
    validateId(args.object, "object id");
    if (typeof (workflows as any).closeExecution === "function") return (workflows as any).closeExecution(sid, args.object, mode);
    const state = find(sid, args.object), ledger = state.swarm;
    if (state.mode !== mode || !ledger || ledger.state === "closed" || ledger.tasks.some(t => t.state !== "accepted") || ledger.ownedChildren.length) throw new Error("Execution has unfinished tasks or unconfirmed children");
    ledger.state = "closed"; return save(state, state.generation);
  });
  register("swarm_update", "Inspect swarm progress; updates require authoritative manager receipts", objectSchema, (args, sid) => {
    const state = find(sid, args.object); if (state.mode !== "swarm" || !state.swarm) throw new Error("No active swarm");
    return { state, ready: workflows.dispatch(sid, args.object), note: "Task transitions require authoritative manager receipts" };
  });
  register("goal_attach", "Request goal supervision with an approved plan or explicit description and checks", Type.Object({ object: Type.String({ minLength: 1 }), description: Type.Optional(Type.String({ minLength: 1 })), checks: Type.Optional(Type.Array(goalCheckSchema, { minItems: 1 })), maxMinutes: Type.Optional(Type.Number({ exclusiveMinimum: 0 })), maxTurns: Type.Integer({ minimum: 1 }) }), (args, sid, ctx, signal) => confirmGoalAttach(sid, args.object, ctx, args, signal));
  register("goal_detach", "Request removal of goal supervision without resetting execution", objectSchema, (args, sid, ctx) => confirmChange(sid, args.object, ctx, "goal detach", state => { if (!state.goal) throw new Error("No goal"); delete state.goal; }));
}
