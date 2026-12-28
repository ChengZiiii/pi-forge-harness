import { taskSettled, type SwarmTask } from "./swarm-scheduler.js";

export function countedTask(task: SwarmTask) {
  return task.state !== "failed" || !taskSettled(task);
}

/** Read only scheduler facts. A receipt is not acceptance, nor evidence of a read. */
export function executionFacts(tasks: readonly SwarmTask[], phase: string, t: (en: string, zh: string) => string) {
  const total = tasks.filter(countedTask).length;
  const accepted = new Set(tasks.filter(task => task.state === "accepted").map(task => task.id));
  const waiting = tasks.filter(task => task.state === "ready" && task.dependencies?.some(id => !accepted.has(id))).length;
  const pending = tasks.filter(task => task.intervention && !task.intervention.stopped).length;
  const facts: string[] = [];
  if (tasks.length > total) facts.push(`${tasks.length - total} ${t("withdrawn", "已撤项")}`);
  if (pending) facts.push(`${pending} ${t("stop unverified", "停工待核实")}`);
  if (phase === "closed") facts.push(t("execution closed", "执行已关闭"));
  else if (phase === "active" && total && accepted.size === total && !pending)
    facts.push(`${t("wave", "本波")} ${accepted.size}/${total} · ${t("next undecided", "后续待定")}`);
  if (waiting) facts.push(`${waiting} ${t("waiting for dependencies", "等待依赖")}`);
  return facts;
}
