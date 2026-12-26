import { t } from "../../i18n.js";
import { stripVTControlCharacters } from "node:util";
import type { ForgeLedger } from "../ledger.js";
import { DynamicStore, type DynamicRoot } from "./dynamic/store.js";
import type { EngineState } from "./dynamic/engine.js";
import type { Delivery } from "./dynamic/artifacts.js";
import type { Bindings, Program, Step } from "./dynamic/data.js";
import type { PreparedWorkflow, WorkflowProposal } from "./launch-control.js";
import type { SwarmTask, SwarmLedger } from "./swarm-scheduler.js";
import type { WorkflowState } from "./workflow-types.js";
import { existsSync } from "node:fs";
import { workflowPath } from "./workflow-files.js";
import { resolveDeliveryFacts } from "./markdown-delivery.js";
import { parsePlanLoose } from "./plan-file.js";

type Live = Delivery & { engine: EngineState; children: Record<string, SwarmLedger>; error?: string; budget: { blocked?: string } };
type Node = { id: string; depth: number; summary: string; detail: string[] };
export type Inspection = { title: string; nodes: Node[] };
const unknown = () => t("unknown", "未知");
function line(value: unknown): string {
  if (Array.isArray(value)) return value.map(line).join(", ") || unknown();
  if (typeof value !== "string" && typeof value !== "number") return unknown();
  return stripVTControlCharacters(String(value)).replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim() || unknown();
}

type Facts = Partial<Record<"status" | "role" | "writes" | "budget" | "checks" | "expected" | "attempt" | "reason" | "evidence" | "paths", unknown>>;
function node(id: string, kind: string, deps: string[] | undefined, f: Facts, depth = 0): Node {
  const summary = `${line(id)} · ${line(kind)} [${line(f.status)}] · ${t("deps", "依赖")} ${deps?.length === 0 ? t("none", "无") : line(deps)}`;
  return { id: line(id), depth, summary, detail: [
    `${t("Role", "角色")} ${line(f.role)} · ${t("Writes", "写入范围")} ${line(f.writes)}`,
    `${t("Budget", "预算")} ${line(f.budget)}`, `${t("Checks", "检查")} ${line(f.checks)}`,
    `${t("Expected", "预期成果")} ${line(f.expected)}`, `${t("Attempt", "当前尝试")} ${line(f.attempt)}`,
    `${t("Blocked", "阻塞原因")} ${line(f.reason)}`, `${t("Evidence", "检查证据")} ${line(f.evidence)}`,
    `${t("Artifacts", "成果路径")} ${line(f.paths)}`,
  ] };
}

function tasks(rows: (SwarmTask | WorkflowProposal["tasks"][number])[], budget?: string, prefix = "", depth = 0): Node[] {
  return rows.map(row => {
    const attempt = "attempts" in row ? row.attempts.at(-1) : undefined;
    const parallel = rows.some(r => r !== row && r.dependencies.length === row.dependencies.length && r.dependencies.every(d => row.dependencies.includes(d)) && ("wave" in r ? r.wave : undefined) === ("wave" in row ? row.wave : undefined));
    const label = [parallel && t("parallel", "并行"), row.dependencies.length > 1 && t("join", "汇合"), row.description].filter(Boolean).join(" · ");
    return node(prefix + row.id, label, row.dependencies.map(d => prefix + d), {
      role: attempt?.agent ?? row.agent, status: "state" in row ? row.state : t("preview", "预览"),
      writes: row.claims.filter(c => c.mode !== "read").map(c => c.path), budget, expected: row.acceptance,
      checks: (attempt?.checks ?? row.checks)?.map(c => `${c.kind} ${c.file}`), attempt: attempt?.number,
      reason: attempt?.checkFailure ?? ("waitReason" in row ? row.waitReason : undefined),
      evidence: attempt?.evidence ?? attempt?.noModification?.evidence,
    }, depth + Number(row.dependencies.length > 0));
  });
}

type Scope = Program & { bindings?: Bindings; artifacts?: Bindings["artifacts"]; checks?: Bindings["checks"] };
function graph(scope: Scope, checkpoint?: DynamicRoot<Live>): Node[] {
  const result: Node[] = [], live = checkpoint?.state;
  const instances = new Map(Object.values(live?.engine.instances ?? {}).map(i => [i.path, i]));
  const seen = new Set<string>();
  const limits = scope.limits;
  const budget = limits && `${limits.steps} steps · ${limits.attempts} attempts · ${limits.seconds}s · ×${limits.parallel}`;
  function add(step: Step, id: string, deps: string[] | undefined, depth: number, kind: string) {
    seen.add(id);
    const instance = instances.get(id);
    const group = step.op === "stage" ? scope.bindings?.groups[step.group] : undefined;
    const members = Object.values(group?.tasks ?? {});
    const ref = step.op === "check" ? step.ref : undefined;
    const check = ref ? (scope.bindings?.checks ?? scope.checks)?.[ref] : undefined;
    const expected = check?.artifacts.map(k => (scope.bindings?.artifacts ?? scope.artifacts)?.[k] ?? k);
    const attempts = live?.attempts.filter(a => {
      const [root, revision, , path] = JSON.parse(a.instance);
      return root === checkpoint?.root && revision === checkpoint?.definition.revision && path[0] === id;
    }) ?? [];
    const ids = new Set(attempts.map(a => a.id));
    const evidence = live?.checks.filter(c => ids.has(c.attempt)).map(c => `${c.ref} exit ${c.exit}`);
    const paths = live?.artifacts.filter(a => ids.has(a.attempt)).map(a => a.path);
    result.push(node(id, kind, deps, {
      status: instance?.state, role: members.map(m => m.role), writes: members.flatMap(m => m.resources), budget,
      checks: ref, expected: expected ?? members.flatMap(m => m.acceptance),
      attempt: attempts.length || undefined, reason: instance?.reason ?? live?.error ?? live?.budget.blocked,
      evidence: evidence?.length ? evidence : instance?.evidence, paths,
    }, depth));
    const child = instance?.intent && live?.children[instance.intent.key];
    if (child) result.push(...tasks(child.tasks, budget, `${id}/`, depth + 1));
    else if (members.length > 1 && group) for (const [key, task] of Object.entries(group.tasks)) {
      result.push(node(`${id}/${key}`, task.description, task.dependencies.map(d => `${id}/${d}`), {
        role: task.role, writes: task.resources, budget: `${task.attempts} attempts`, expected: task.acceptance,
      }, depth + 1));
    }
  }
  // Traverse only declared structure. Never evaluate a predicate or expand a loop to predict work.
  function block(body: Step[], parent: string, deps: string[], depth: number): string[] {
    for (const step of body) {
      const id = `${parent}/${step.id}`;
      if (step.op === "parallel") {
        const ends = Object.entries(step.branches).flatMap(([name, steps]) => block(steps, `${id}/${name}`, deps, depth + 1));
        add(step, id, ends, depth, t("parallel join", "并行汇合"));
      } else {
        const kind = step.op === "if" ? t("conditional", "条件") : step.op === "hole" ? t("pending fill", "待补写") : step.op;
        add(step, id, deps, depth, kind);
        if (step.op === "if") for (const branch of ["then", "else"] as const) block(step[branch], `${id}/${branch}`, [id], depth + 1);
        if (step.op === "map" || step.op === "repeat") block(step.body, `${id}/?`, [id], depth + 1);
      }
      deps = [id];
    }
    return deps;
  }
  let deps = block(scope.body, "body", [], 0);
  for (const [i, ref] of scope.final.entries()) {
    const id = `final/${i}`;
    add({ id, op: "check", ref }, id, deps, 0, "check");
    deps = [id];
  }
  for (const [id, row] of instances) if (!seen.has(id)) {
    if (row.intent) add(row.intent.step, id, undefined, 1, row.intent.step.op);
    else result.push(node(id, t("instance", "实例"), undefined, { status: row.state, evidence: row.evidence, reason: row.reason }, 1));
  }
  return result;
}

/** Explicit menu read only. DynamicHost.details renews waits, so read the validated checkpoint instead. */
export function readInspections(session: string, states: readonly WorkflowState[], prepared: readonly PreparedWorkflow[],
  ledger: ForgeLedger, runId: string, generation: number, cwd: string): Inspection[] {
  const views: Inspection[] = [];
  const running = new Set<string>();
  const store = () => new DynamicStore<Live>(ledger, runId, generation, session, cwd);
  const push = (title: string, nodes: Node[]) => { if (nodes.length) views.push({ title: line(title), nodes }); };
  for (const state of states) try {
    if (state.session !== session || !state.object) continue;
    const root = state.rootId ?? state.swarm?.runId;
    const title = root ? `run ${root} · ${state.object}` : state.object;
    const record = state.composite?.record;
    if (record && (record.sessionId !== session || record.rootId !== root || record.objectId !== state.object)) continue;
    if (root) running.add(root);
    if (root || state.plan || state.goal) try {
      const { chain } = resolveDeliveryFacts(state, record?.proposal.adapterId?.startsWith("dynamic.") ? store() : undefined);
      const report = ledger.workflowFileIndex(cwd).get("report", chain);
      if (report) {
        const present = existsSync(workflowPath(cwd, report.relative));
        const status = present ? "available" : t("Report missing", "报告缺失");
        push(`${t("Report", "报告")} · ${title}`, [node("report", t("Delivery", "交付"), undefined,
          { status, paths: [report.relative] })]);
      }
    } catch { /* report availability cannot suppress the execution graph */ }
    if (root && record?.proposal.adapterId?.startsWith("dynamic.")) {
      const c = store().read(root), { program, bindings } = c.definition.preview;
      push(title, graph({ ...program, bindings }, c));
    } else if (state.swarm) push(title, tasks(state.swarm.tasks, `×${state.swarm.seats}`));
    else if (state.plan) {
      const plan = parsePlanLoose(state.plan);
      if (plan) push(title, plan.tasks.map(task => node(String(task.n), task.text, undefined, {
        status: task.done ? "done" : plan.status, checks: plan.checks.map(c => c.kind === "shell" ? c.kind : c.file),
        expected: plan.acceptance, evidence: state.planCompletion?.checks.map(c => c.evidence),
      })));
    }
  } catch { /* One damaged run must not hide siblings. */ }
  for (const p of prepared) try {
    if (p.sessionId !== session || running.has(p.rootId)) continue;
    const q = p.proposal;
    push(`${t("Preview", "预览")} ${p.objectId} · run ${p.rootId}`, q.adapterId?.startsWith("dynamic.")
      ? graph(JSON.parse(q.objective)) : tasks(q.tasks, [`×${q.seats}`, q.maxMinutes && `${q.maxMinutes}m`, q.maxTurns && `${q.maxTurns} turns`].filter(Boolean).join(" · ")));
  } catch { /* Invalid preparation. */ }
  try {
    for (const version of store().templates()) push(`${t("Revision", "版本")} ${version.name} · ${version.revision}`, graph(version.program));
  } catch { /* Project library unavailable. */ }
  return views;
}
