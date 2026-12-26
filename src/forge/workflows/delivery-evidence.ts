import { createHash } from "node:crypto";
import { dirname, relative, resolve as pathResolve } from "node:path";
import { capture, checkInput, type Delivery, type Check } from "./dynamic/artifacts.js";
import { digest } from "./dynamic/store.js";
import type { WorkflowState } from "./workflow-types.js";
import type { EngineState } from "./dynamic/engine.js";

export type DeliveryRoot = import("./dynamic/store.js").DynamicRoot<Delivery & { complete?: boolean }>;
export type DeliveryFacts = { chain: string; root: string; state: WorkflowState; history: DeliveryRoot[]; closed: boolean };
export const hashText = (raw: string) => createHash("sha256").update(raw).digest("hex");
const secret = /(?:^|[./_-])(?:credentials?|secrets?|password|token|api[_-]?key|authorization|env|id_rsa)(?:$|[./_-])|sk-[\w-]{12,}/i;
export const publicPath = (path: string) => !secret.test(path) && !/[`\x00-\x1f<>]/.test(path);
export const label = (id: string) => /^[\p{L}\p{N}._:-]{1,128}$/u.test(id) && !secret.test(id) ? id : `ref-${hashText(id).slice(0,16)}`;

// Arbitrary receipt, check command/evidence, question, model and private path data is never rendered.
export function deliveryMarkdown(facts: DeliveryFacts, file: string) {
  const { history, state, root, closed } = facts;
  const receipts: string[] = [], checks: string[] = [], artifacts: string[] = [], gaps: string[] = [];
  const current = history.at(-1);
  for (const run of history) {
    const old = run !== current, { preview, revision } = run.definition, s = run.state as Delivery & { complete?: boolean };
    const origin = `运行 ${label(run.root)} · 修订 ${label(revision)}${old ? "（前任，证据已失效，不计入当前验收）" : ""}`;
    receipts.push(origin);
    const live = s as Delivery & { engine?: EngineState; formatFailure?: string; error?: string; budget?: { blocked?: string } };
    if (!old && live.formatFailure) gaps.push(`停点：${label(live.formatFailure)} · 输出格式未通过`);
    if (!old && live.error) gaps.push("运行存在错误；查看历史记录核对原因");
    if (!old && live.budget?.blocked) gaps.push(`预算停点：${label(live.budget.blocked)}`);
    const engine = live.engine;
    for (const [key, node] of Object.entries(engine?.instances ?? {})) {
      const id = label(node.intent?.step.id ?? hashText(key).slice(0,16));
      receipts.push(`运行 ${label(run.root)} · 节点 ${id} · ${node.state}${node.reused ? "（复用）" : ""}`);
      if (!old && node.state !== "accepted") gaps.push(`停点：${id} · ${node.state}`);
    }
    for (const a of s.attempts) receipts.push(`运行 ${label(run.root)} · 实例 ${hashText(a.instance).slice(0,16)} · 尝试 ${label(a.id)} · ${a.receipt ? `回执 ${label(a.receipt.id)}` : "无回执"} · ${a.acceptance && a.stop ? "已验收" : a.stop ? "已停，未验收" : "未确认停止"}`);
    for (const [key, path] of Object.entries(preview.bindings.artifacts)) {
      const item = s.artifacts.find(a => a.key === key), ref = `运行 ${label(run.root)} · ${label(key)}${item ? ` · ${label(item.attempt)}` : ""}`;
      try {
        if (!item || !publicPath(path) || digest(capture(run, item.attempt, key)) !== digest(item)) throw Error();
        const href = relative(dirname(file), pathResolve(run.project, path)).split(/[\\/]/).map(p => encodeURIComponent(p).replaceAll("(", "%28").replaceAll(")", "%29")).join("/");
        const accepted = s.attempts.some(a => a.id === item.attempt && a.acceptance && a.stop);
        artifacts.push(`${ref} · [文件](${href}) · ${old ? "历史，非当前证据" : accepted ? "已核实" : "待验收"}`);
        if (!old && !accepted) gaps.push(`${ref} 未验收`);
      } catch { artifacts.push(`${ref} · 不可用（未登记、缺失、已变更或路径不公开）`); if (!old) gaps.push(`${ref} 需核对原成果`); }
    }
    for (const ref of Object.keys(preview.bindings.checks)) {
      const prefix = `运行 ${label(run.root)} · ${label(ref)}${old ? " · 旧证据失效" : ""}`; let seen = false;
      for (const a of s.attempts) {
        const result = a.receipt?.result as Partial<Check> | undefined;
        if (result?.ref !== ref || result.attempt !== a.id || result.root !== run.root || result.revision !== revision) continue;
        seen = true; const node = `${prefix} · 实例 ${hashText(a.instance).slice(0,16)} · ${label(a.id)}`; let valid = false;
        try { valid = !!a.stop && !!a.acceptance && s.checks.some(c => digest(c) === digest(result)) &&
          digest(result) === digest({ ...checkInput(run, a.id, ref), exit: result.exit }); } catch { /* changed input */ }
        const outcome = !a.stop || !Number.isSafeInteger(result.exit) ? "未核实" : result.exit !== 0 ? `失败 exit=${result.exit}` : valid ? "通过 exit=0" : "证据失效";
        checks.push(`${node} · ${outcome}`); if (!old && (!valid || result.exit !== 0)) gaps.push(`${node} · ${outcome}`);
      }
      if (!seen) { checks.push(`${prefix} · 未执行或无可核实回执`); if (!old && preview.program.final.includes(ref)) gaps.push(`${prefix} · 未验证`); }
    }
  }
  if (!current) for (const task of state.swarm?.tasks ?? []) {
    const id = label(task.id), last = task.attempts.at(-1);
    receipts.push(`节点 ${id} · ${task.state}${last ? ` · 尝试 ${label(last.callId)} · ${last.status}` : ""}`);
    if (task.state !== "accepted") gaps.push(`停点：${id} · ${task.state}`);
    if (last?.checkFailure) checks.push(`${id} · 失败`); else if (task.checks?.length) checks.push(`${id} · ${task.state === "accepted" && last?.evidence?.length ? "已验收" : "未核实"}`);
  }
  for (const [scope, rows] of [["计划", state.planCompletion?.checks], ["Goal", state.goal?.completionEvidence]] as const) rows?.forEach(({ pass }, i) => {
    checks.push(`${scope} #${i+1} · ${pass ? "通过" : "失败"}`); if (!pass) gaps.push(`${scope} #${i+1} 失败`);
  });
  state.planCompletion?.evidence.forEach(({pass}, i) => receipts.push(`计划判断 #${i+1} · ${pass ? "通过" : "未通过"}（非实测）`));
  if (!closed) gaps.push(`停点：${state.stopped ? "已停止" : state.paused ? "已暂停" : state.goal && !state.goal.completed ? "Goal 未完成" : "尚未结项"}`);
  const section = (title: string, rows: string[]) => `## ${title}\n\n${rows.length ? rows.map(r => `- ${r}`).join("\n") : "无记录"}`;
  return ["# 工作流交付", `结论：${closed ? "运行已结项" : "阶段交接"}${gaps.length ? "，仍有未核实项" : ""}。仅反映账本，不替代验收。`,
    `运行 ${label(root)} · 修订 ${state.revision ?? 0}`, section("成果", artifacts), section("阶段与回执（模型判断不算实测）", receipts), section("实测", checks),
    section("未覆盖项与停点", gaps), section("下一步", gaps.length ? [current ? `查看 /dynamic history ${label(root)}，核对停点、补齐成果和检查后再交接。` : "核对未结任务和失败检查，补齐证据后再交接。"] : ["按原任务要求核对成果与验收记录。"])
  ].join("\n\n");
}
