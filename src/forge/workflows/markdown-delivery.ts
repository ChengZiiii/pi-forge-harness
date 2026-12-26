import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { deliveryMarkdown, hashText, publicPath, type DeliveryFacts, type DeliveryRoot } from "./delivery-evidence.js";
import type { DynamicStore } from "./dynamic/store.js";
import type { Delivery } from "./dynamic/artifacts.js";
import { atomicWorkflowFile, readWorkflowFile, workflowPath, writableWorkflowPath } from "./workflow-files.js";
import type { WorkflowState } from "./workflow-types.js";

const begin = "<!-- pi-forge-delivery:begin -->", end = "<!-- pi-forge-delivery:end -->";
const locks = new Set<string>();
const portable = (value: string) => value.split(path.sep).join("/");
const validId = (id: string) => /^[A-Za-z0-9_-]{1,128}$/.test(id) && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(id);
function projectPath(project: string, rel: string) {
  if (!rel.endsWith(".md") || rel.includes("\\")) throw Error("invalid project-relative Markdown path");
  return workflowPath(project, rel);
}
function section(text: string) {
  const first = text.indexOf(begin), last = text.indexOf(end);
  if (first < 0 && last < 0) return undefined;
  if (first < 0 || last < first || text.indexOf(begin, first + begin.length) >= 0 || text.indexOf(end, last + end.length) >= 0) throw Error("managed report markers conflict");
  const raw = text.slice(first + begin.length, last), match = /^\n<!-- chain:([A-Za-z0-9_-]+) root:([A-Za-z0-9_-]+) sequence:(\d+) digest:([a-f0-9]{64}) -->\n([\s\S]*)\n$/.exec(raw);
  if (!match || hashText(match[5]) !== match[4]) throw Error("managed report content was edited or metadata is invalid");
  return { start: first, finish: last + end.length, chain: match[1], root: match[2], seq: Number(match[3]), content: match[5] };
}
export type DeliveryStore = Pick<DynamicStore<Delivery>, "read" | "successor">;
export function resolveDeliveryFacts(state: WorkflowState, store?: DeliveryStore): DeliveryFacts {
  const dynamic = state.composite?.record.proposal.adapterId?.startsWith("dynamic.");
  // Standalone objects have no launch root. Keep the identity across progress commits and Plan revisions.
  const root = state.rootId ?? (!dynamic && !state.composite && (state.plan || state.goal)
    ? `standalone-${hashText(JSON.stringify([state.session, state.object, state.plan ? "plan" : state.goal?.id]))}` : undefined);
  if (!root || !validId(root)) throw Error("stable execution root unavailable");
  if (dynamic && !store) throw Error("Dynamic lineage store unavailable");
  if (!dynamic || !store) return { chain: root, root, state, history: [], closed: (!state.plan || !!state.planCompletion) && (!state.goal || !!state.goal.completed) && (!!state.planCompletion || state.swarm?.state === "closed" || !!state.goal?.completed) };
  const history: DeliveryRoot[] = [], seen = new Set<string>(); let cursor: string | undefined = root;
  while (cursor) { if (seen.has(cursor)) throw Error("cyclic delivery lineage"); seen.add(cursor); const run = store.read(cursor) as DeliveryRoot; history.unshift(run); cursor = run.definition.succession?.predecessor; }
  if (store.successor(root)) throw Error("predecessor is not the current successor");
  const current = history.at(-1)!;
  return { chain: history[0].root, root, state, history, closed: current.state.complete === true && state.swarm?.state === "closed" && (!state.goal || !!state.goal.completed) };
}
export type DeliveryResult = { status: "written" | "unchanged"; path: string; reference: { kind: "file"; path: string } } | { status: "skipped"; reason: string } | { status: "failed"; path?: string; reason: string; recovery: string; required: boolean; delivered: false };
export type DeliveryRequest = { project: string; state: WorkflowState; store?: DeliveryStore; index?: import("./project-workflow-files.js").ProjectFileIndexStore; trigger: "completion" | "handoff" | "refresh" | "draft" | "question"; reportPath?: string; required?: boolean; writable: boolean };
export function deliveryDeclaration(index: NonNullable<DeliveryRequest["index"]>, chain: string): { path?: string; required?: boolean } {
  const entry = index.get("report", `declaration:${chain}`);
  if (!entry) return {};
  const value = JSON.parse(entry.content);
  if (!value || typeof value !== "object" || Array.isArray(value) || (value.path !== undefined && typeof value.path !== "string") || (value.required !== undefined && typeof value.required !== "boolean")) throw Error("invalid delivery declaration");
  return value;
}
export function setDeliveryDeclaration(project: string, index: NonNullable<DeliveryRequest["index"]>, chain: string, value: { path?: string; required?: boolean }) {
  if (!validId(chain)) throw Error("invalid delivery chain id");
  if (value.path !== undefined) {
    if (!publicPath(value.path)) throw Error("report path is not public");
    projectPath(project, value.path);
  }
  const existing = index.get("report", chain);
  if (existing && value.path !== undefined && value.path !== existing.relative) throw Error("delivery chain already has a different report path");
  index.put("report", `declaration:${chain}`, { relative: value.path ?? "", content: JSON.stringify(value) });
}

/** Call at settlement or explicit handoff; never dispatches work or runs checks. */
export function writeWorkflowDelivery(input: DeliveryRequest): DeliveryResult {
  if (!["completion", "handoff"].includes(input.trigger)) return { status: "skipped", reason: "not a delivery event" };
  let rel: string | undefined, recovery = "";
  try {
    const facts = resolveDeliveryFacts(input.state, input.store);
    if (facts.history.some(run => process.platform === "win32" ? path.resolve(run.project).toLowerCase() !== path.resolve(input.project).toLowerCase() : path.resolve(run.project) !== path.resolve(input.project))) throw Error("delivery project mismatch");
    if (input.trigger === "completion" && !facts.closed) return { status: "skipped", reason: "execution has not settled" };
    if (!validId(facts.chain)) throw Error("invalid delivery chain id");
    const declaration = input.index ? deliveryDeclaration(input.index, facts.chain) : {};
    input.required ??= declaration.required;
    const reportPath = input.reportPath ?? declaration.path;
    const indexed = input.index?.get("report", facts.chain);
    if (indexed && reportPath && reportPath !== indexed.relative) throw Error("delivery chain already has a different report path");
    rel = indexed?.relative ?? reportPath ?? `.pi/forge/reports/${facts.chain}.md`;
    if (!publicPath(rel)) throw Error("report path is not public");
    const absolute = projectPath(input.project, rel); recovery = deliveryMarkdown(facts, absolute);
    if (!input.writable) throw Error("project write permission unavailable");
    const key = process.platform === "win32" ? absolute.toLowerCase() : absolute;
    if (locks.has(key)) throw Error("concurrent delivery update"); locks.add(key);
    try {
      const original = existsSync(absolute) ? readFileSync(absolute, "utf8") : "", before = section(original), seq = facts.history.at(-1)?.seq ?? input.state.generation;
      if (indexed && !before) throw Error("indexed report or managed block removed; restore and merge");
      if (existsSync(absolute) && !before && !reportPath) throw Error("default report path already occupied");
      if (before && before.chain !== facts.chain) throw Error("report belongs to another delivery chain");
      if (before && (facts.history.length ? !facts.history.some(r => r.root === before.root) : before.root !== facts.root)) throw Error("report lineage changed");
      if (before && before.root === facts.root && before.seq > seq) throw Error("stale delivery event");
      const block = `${begin}\n<!-- chain:${facts.chain} root:${facts.root} sequence:${seq} digest:${hashText(recovery)} -->\n${recovery}\n${end}`;
      const updated = before ? original.slice(0, before.start) + block + original.slice(before.finish) : original + (original && !original.endsWith("\n") ? "\n" : "") + (original ? "\n" : "") + block + "\n";
      const reference = { kind: "file" as const, path: portable(rel) };
      const index = () => {
        if (!indexed || indexed.content !== block) input.index?.put("report", facts.chain, { relative: rel!, content: block });
      };
      if (updated === original) index();
      if (updated === original) return { status: "unchanged", path: reference.path, reference };
      workflowPath(input.project, rel, true);
      if ((existsSync(absolute) ? readFileSync(absolute, "utf8") : "") !== original) throw Error("report changed during update");
      writableWorkflowPath(input.project, rel);
      workflowPath(input.project, rel);
      const observed = readWorkflowFile(input.project, rel);
      if ((observed ?? "") !== original) throw Error("report changed during update");
      atomicWorkflowFile(input.project, rel, updated, observed);
      index();
      return { status: "written", path: reference.path, reference };
    } finally { locks.delete(key); }
  } catch (error) { return { status: "failed", ...(rel ? { path: rel } : {}), reason: error instanceof Error ? error.message : "report unavailable", recovery, required: !!input.required, delivered: false }; }
}
export function readWorkflowDelivery(project: string, chain: string, reportPath?: string) {
  try { if (!validId(chain)) throw Error("invalid delivery chain id"); const rel = reportPath ?? `.pi/forge/reports/${chain}.md`, file = projectPath(project, rel);
    if (!existsSync(file)) throw Error("report is missing"); const raw = readWorkflowFile(project, rel); if (raw === undefined) throw Error("report is missing"); const managed = section(raw);
    if (!managed || managed.chain !== chain) throw Error("report identity or managed section unavailable");
    return { status: "available" as const, path: portable(rel), text: raw, reference: { kind: "file" as const, path: portable(rel) } };
  } catch (error) { return { status: "unavailable" as const, reason: error instanceof Error ? error.message : "report unavailable" }; }
}
