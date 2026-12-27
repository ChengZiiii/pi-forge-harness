import path from "node:path";
import { existsSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { parsePlan, slugify } from "./plan-file.ts";
import { atomicWorkflowFile, readWorkflowFile, workflowPath, writableWorkflowPath } from "./workflow-files.ts";

export type ProjectFileKind = "plan" | "goal" | "crew" | "swarm" | "dynamic" | "template";
export type ProjectFile = { v: 1; kind: ProjectFileKind; id: string; revision: number | string; title: string; definition: unknown; progress?: string[]; pending?: string[] };
export type ProjectFileIndex = { relative: string; content: string; summary?: string };
export interface ProjectFileIndexStore { get(kind: ProjectFileKind | "report", id: string): ProjectFileIndex | undefined; put(kind: ProjectFileKind | "report", id: string, index: ProjectFileIndex): void }
const dirs: Record<ProjectFileKind, string> = { plan: "plans", goal: "goals", crew: "crews", swarm: "swarms", dynamic: "dynamic", template: "templates" };
const idPart = (id: string) => createHash("sha256").update(id).digest("hex").slice(0, 24);
const rec = (v: unknown): Record<string, any> => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, any> : {};
const strings = (v: unknown): string[] => Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
const list = (v: unknown) => strings(v).map(s => `- ${s.replace(/\r?\n/g, " ")}`).join("\n") || "- 无";
const cleanText = (v: unknown) => typeof v === "string" ? v : "";
export function publicProjectFile(file: ProjectFile): ProjectFile {
  return JSON.parse(JSON.stringify(file, (key, value) => {
    if (/^(authorization|executionAuthorization|session|sessionId|credentials?|password|apiKey|token|privateKey|secret|approvedDigest|binding|answers|rawConversation)$/i.test(key)) return undefined;
    if (typeof value !== "string") return value;
    return value.replace(/(?:[a-z]:[\\/]|\\\\|\/(?:home|Users|root|private|var|tmp)\/)[^\s"'`]+/gi, "[private-path]")
      .replace(/\b(?:bearer\s+|(?:password|token|api[_-]?key|secret)\s*[:=]\s*)[^\s,;]+/gi, "[redacted]");
  }));
}

/** Project files contain definitions and verified summaries, not runtime authority. */
export function portableWorkflowState(state: unknown, workflowId?: string, goalFileId?: string): ProjectFile[] {
  const s = rec(state), id = cleanText(s.object) + (workflowId ? `:${idPart(workflowId)}` : ""), out: ProjectFile[] = [];
  if (!id) return out;
  const revision = Number.isSafeInteger(s.revision) && s.revision >= 0 ? s.revision : 0;
  if (typeof s.plan === "string") {
    const doc = parsePlan(s.plan);
    out.push({ v: 1, kind: "plan", id, revision, title: doc.goal || id, definition: {
      goal: doc.goal, context: doc.sections.get("Context Findings") ?? "", approach: doc.sections.get("Approach and Alternatives") ?? "",
      tasks: doc.tasks.map(t => t.text), risks: doc.sections.get("Risks") ?? "", acceptance: doc.acceptance,
    }, progress: doc.tasks.filter(t => t.done).map(t => `[x] ${t.text}`), pending: doc.tasks.filter(t => !t.done).map(t => `[ ] ${t.text}`) });
  }
  const draft = rec(s.projectDraft);
  if (["crew", "swarm", "dynamic"].includes(draft.kind)) {
    out.push({ v: 1, kind: draft.kind, id, revision, title: cleanText(draft.title), definition: draft.definition, pending: strings(draft.missing) });
  }
  if (s.goal && typeof s.goal.description === "string") out.push({ v: 1, kind: "goal", id: `${id}:goal:${goalFileId || cleanText(s.goal.id) || "attached"}`, revision,
    title: s.goal.description, definition: { description: s.goal.description, object: id, acceptance: draft.kind === "goal" ? strings(draft.definition?.acceptance) : (s.goal.checks ?? []).map((c: any) => c.kind === "contains" ? `${c.file}: ${c.text}` : "shell check (rebind)") },
    progress: s.goal.completed === true ? ["目标已核实完成"] : [], pending: s.goal.completed === true ? [] : ["目标尚未核实完成"] });
  return out;
}
export function portableProjectDefinition(id: string, revision: number, value: unknown): ProjectFile | undefined {
  const proposal = rec(rec(value).proposal);
  id = cleanText(rec(value).fileId) || id;
  if ((proposal.mode !== "crew" && proposal.mode !== "swarm") || !Array.isArray(proposal.tasks)) return;
  return { v: 1, kind: proposal.mode, id, revision, title: cleanText(proposal.objective) || id,
    definition: { objective: cleanText(proposal.objective), seats: proposal.seats, tasks: proposal.tasks.map((item: unknown) => {
      const t = rec(item); return { id: cleanText(t.id), description: cleanText(t.description), agent: cleanText(t.agent),
        dependencies: strings(t.dependencies), acceptance: strings(t.acceptance), ...(Number.isSafeInteger(t.wave) ? { wave: t.wave } : {}) };
    }) } };
}
/** Match the exact serialized fields used by `use`, without importing or binding a draft. */
export function verifiedTemplateValue(raw: unknown, revision: unknown): string | undefined {
  const { v, name, parent, program, parameters, sourceDraft } = rec(raw);
  if (v !== 1 || typeof name !== "string" || !name.trim() || !program || !parameters ||
      typeof program !== "object" || Array.isArray(program) || typeof parameters !== "object" || Array.isArray(parameters)) return;
  const value = JSON.stringify({ v, name, parent, program, parameters, sourceDraft });
  return createHash("sha256").update(value).digest("hex") === revision ? value : undefined;
}
export function portableTemplate(revision: string, raw: unknown): ProjectFile {
  const t = rec(raw);
  return { v: 1, kind: "template", id: revision, revision, title: cleanText(t.name) || revision,
    definition: { v: 1, name: cleanText(t.name), parent: t.parent, program: t.program, parameters: t.parameters, ...(t.sourceDraft && { sourceDraft: t.sourceDraft }) } };
}
export function portableDynamic(id: string, revision: string, program: unknown, bindings: unknown, title = id): ProjectFile {
  const b = rec(bindings);
  return { v: 1, kind: "dynamic", id, revision, title, definition: { program, bindings: {
    roles: strings(b.roles), modules: Object.keys(rec(b.modules)), inputs: Object.fromEntries(Object.entries(rec(b.inputs)).map(([k, v]) => [k, rec(v).type])),
    groups: b.groups, questions: b.questions, artifacts: Object.keys(rec(b.artifacts)), checks: Object.keys(rec(b.checks)),
  } }, pending: ["绑定需在新项目重新提供"] };
}

export function checkpointFile(snapshot: any): ProjectFile | undefined {
  const d = snapshot?.definition, state = snapshot?.state;
  if (!d?.preview || !state) return;
  const item = portableDynamic(snapshot.root, d.revision, d.preview.program, d.preview.bindings);
  item.progress = state.complete === true ? ["Dynamic 已完成"] : [];
  item.pending = [];
  for (const instance of Object.values(rec(state.engine?.instances))) {
    const { path, state: status } = rec(instance);
    if (typeof path === "string" && ["accepted", "open", "pending", "blocked", "cancelled"].includes(status))
      (status === "accepted" ? item.progress : item.pending).push(`${path}: ${status}`);
  }
  if (!state.complete && !item.pending.length) item.pending.push("Dynamic 尚未完成");
  return item;
}

export function missingBindings(item: ProjectFile): string[] {
  const d = rec(item.definition), b = rec(d.bindings);
  const missing = ["execution decision"];
  if (item.kind === "goal") missing.push("goal budget", "goal checks");
  if (item.kind === "plan") missing.push("plan review", "verification checks");
  if (item.kind === "crew" || item.kind === "swarm") {
    missing.push("plan basis");
    for (const task of Array.isArray(d.tasks) ? d.tasks : []) missing.push(`${task.id}: agent ${task.agent}, claims, checks`);
  }
  if (item.kind === "dynamic") {
    for (const [key, values] of Object.entries(b)) {
      for (const name of Array.isArray(values) ? values : Object.keys(rec(values))) missing.push(`${key}: ${typeof name === "string" ? name : cleanText(rec(name).id) || "binding"}`);
    }
  }
  return missing;
}

function markdown(item: ProjectFile): string {
  const d = rec(item.definition), tasks: any[] = Array.isArray(d.tasks) ? d.tasks : [];
  return `---\nforge-format: 1\ntype: ${item.kind}\nid: ${JSON.stringify(item.id)}\nrevision: ${JSON.stringify(item.revision)}\n---\n\n# ${item.title.replace(/\r?\n/g, " ")}\n\n## 目标\n\n${cleanText(d.goal || d.objective || d.description)}\n\n## 背景与方案\n\n${cleanText(d.context)}\n\n${cleanText(d.approach)}\n\n## 任务、角色与依赖\n\n${tasks.map(t => typeof t === "string" ? `- ${t}` : `- ${cleanText(t.id)}: ${cleanText(t.description)}（角色 ${cleanText(t.agent)}；依赖 ${strings(t.dependencies).join(", ") || "无"}${t.wave ? `；波次 ${t.wave}` : ""}）\n${strings(t.acceptance).map(x => `  - 验收：${x}`).join("\n")}`).join("\n") || "- 无"}\n\n## 风险\n\n${cleanText(d.risks)}\n\n## 验收\n\n${list(d.acceptance)}\n\n<!-- forge:definition:start -->\n\`\`\`json\n${JSON.stringify(item.definition, null, 2)}\n\`\`\`\n<!-- forge:definition:end -->\n\n<!-- forge:progress:start -->\n## 已核实进度\n\n${list(item.progress)}\n\n## 未决\n\n${list(item.pending)}\n<!-- forge:progress:end -->\n`;
}
const summary = (item: ProjectFile) => `# ${item.title.replace(/\r?\n/g, " ")}\n\nDynamic 定义版本：${item.revision}\n\n## 已核实进度\n\n${list(item.progress)}\n\n## 未决\n\n${list(item.pending)}\n\n此摘要由 workflow.json 生成；不能作为运行或验收事实。\n\n\`\`\`json\n${JSON.stringify(item.definition, null, 2)}\n\`\`\`\n`;
function render(item: ProjectFile): string { return item.kind === "dynamic" || item.kind === "template" ? `${JSON.stringify(item, null, 2)}\n` : markdown(item); }
function decode(text: string, kind: ProjectFileKind): ProjectFile {
  if (kind === "dynamic" || kind === "template") {
    const item = JSON.parse(text) as ProjectFile;
    if (item.v !== 1 || item.kind !== kind || typeof item.id !== "string" || typeof item.title !== "string" || !item.definition) throw new Error("invalid workflow JSON");
    return item;
  }
  text = text.replaceAll(String.fromCharCode(13, 10), String.fromCharCode(10));
  const m = /^---\nforge-format: 1\ntype: (plan|goal|crew|swarm)\nid: (.+)\nrevision: (.+)\n---\n\n# ([^\n]*)/.exec(text);
  const data = /<!-- forge:definition:start -->\n```json\n([\s\S]*?)\n```\n<!-- forge:definition:end -->/.exec(text);
  const progress = /<!-- forge:progress:start -->\n## 已核实进度\n\n([\s\S]*?)\n\n## 未决\n\n([\s\S]*?)\n<!-- forge:progress:end -->/.exec(text);
  if (!m || m[1] !== kind || !data || !progress) throw new Error("invalid workflow Markdown; preserve and repair markers");
  const rows = (s: string) => s.split("\n").filter(x => x.startsWith("- ") && x !== "- 无").map(x => x.slice(2));
  const definition = JSON.parse(data[1]);
  const body = text.slice(m[0].length, data.index);
  const sections = body.split(/^## (?:目标|背景与方案|任务、角色与依赖|风险|验收)\n/m).map(x => x.trim());
  if (sections.length !== 6) throw new Error("invalid workflow sections; restore headings");
  const [, objective, context, tasks, risks, acceptance] = sections;
  definition[kind === "plan" ? "goal" : kind === "goal" ? "description" : "objective"] = objective;
  const bullets = (value: string) => {
    if (value.split("\n").some(line => line && !line.startsWith("- "))) throw new Error("invalid list; use Markdown bullets");
    return rows(value).map(x => x.replace(/^\[[ xX]\]\s*/, ""));
  };
  if (kind === "plan" || kind === "goal") definition.acceptance = bullets(acceptance);
  if (kind === "plan") {
    definition.tasks = bullets(tasks);
    definition.risks = risks;
    if (context !== `${definition.context}\n\n${definition.approach}`.trim()) {
      const [first, ...rest] = context.split("\n\n");
      definition.context = first;
      definition.approach = rest.join("\n\n");
    }
  } else if (kind !== "goal") {
    definition.tasks = tasks === "- 无" ? [] : tasks.split(/\n(?=- )/).map(block => {
      const [line, ...criteria] = block.trim().split("\n");
      const match = /^- (.+?): (.*)（角色 (.*?)；依赖 (.*?)(?:；波次 (\d+))?）$/.exec(line);
      if (!match || criteria.some(c => !c.startsWith("  - 验收："))) throw new Error("invalid task; restore role, dependencies and acceptance");
      const [, id, description, agent, deps, wave] = match;
      return { id, description, agent, dependencies: deps === "无" ? [] : deps.split(/,\s*/), acceptance: criteria.map(c => c.slice("  - 验收：".length)), ...(wave && { wave: Number(wave) }) };
    });
  }
  return { v: 1, kind, id: JSON.parse(m[2]), revision: JSON.parse(m[3]), title: m[4], definition, progress: rows(progress[1]), pending: rows(progress[2]) };
}
export function workflowRelativePath(item: ProjectFile): string {
  const base = `.pi/forge/${dirs[item.kind]}/${idPart(item.id)}`;
  if (item.kind === "dynamic") return `${base}/workflow.json`;
  if (item.kind === "template") return `${base}.json`;
  return `${base}-${slugify(item.title)}.md`;
}
function candidates(root: string, kind: ProjectFileKind): string[] {
  const dir = `.pi/forge/${dirs[kind]}`;
  const absolute = path.dirname(workflowPath(root, `${dir}/probe`));
  if (!existsSync(absolute)) return [];
  return readdirSync(absolute).flatMap(name => kind === "dynamic" ? [`${dir}/${name}/workflow.json`] : name.endsWith(kind === "template" ? ".json" : ".md") ? [`${dir}/${name}`] : []);
}
export function listProjectWorkflowFiles(root: string): Array<{ path: string; item?: ProjectFile; error?: string }> {
  return (Object.keys(dirs) as ProjectFileKind[]).flatMap<{ path: string; item?: ProjectFile; error?: string }>(kind => {
    try { return candidates(root, kind).map(relative => {
      try { const text = readWorkflowFile(root, relative); if (text === undefined) throw new Error("file missing"); return { path: relative, item: decode(text, kind) }; }
      catch (error) { return { path: relative, error: String(error) }; }
    }); } catch (error) { return [{ path: `.pi/forge/${dirs[kind]}`, error: String(error) }]; }
  });
}
const locks = new Set<string>();
export function saveProjectWorkflowFile(root: string, item: ProjectFile, index: ProjectFileIndexStore, progressOnly = false, onSummary?: (path: string, error?: string) => void) {
  item = publicProjectFile(item);
  const key = `${root}\0${item.kind}\0${item.id}`;
  if (locks.has(key)) throw new Error("project file save already in progress");
  locks.add(key);
  try {
    let old = index.get(item.kind, item.id);
    if (!old) {
      const matches = candidates(root, item.kind).filter(p => path.posix.basename(p).startsWith(idPart(item.id)) || (item.kind === "dynamic" && path.posix.basename(path.posix.dirname(p)) === idPart(item.id)));
      if (matches.length > 1) throw new Error("duplicate project file identity; preserve both and resolve");
      const existing = matches[0] ? readWorkflowFile(root, matches[0]) : undefined;
      if (matches[0] && (item.kind !== "dynamic" || existing !== undefined)) {
        if (!existing) throw new Error(`${matches[0]}: file missing`);
        const parsed = decode(existing, item.kind);
        if (parsed.id !== item.id) throw new Error(`${matches[0]}: file identity conflict`);
        if (existing !== render(item) && render(parsed) !== existing) throw new Error(`${matches[0]}: externally edited; inspect and merge`);
        if (existing !== render(item) && (JSON.stringify(parsed.definition) !== JSON.stringify(item.definition) || parsed.revision !== item.revision)) throw new Error(`${matches[0]}: unindexed definition differs; inspect and merge`);

        // Equal public definitions do not establish ownership of an unindexed run's progress.
        if ((item.kind === "crew" || item.kind === "swarm") && existing !== render(item))
          throw new Error(`${matches[0]}: unindexed progress differs; preserve and inspect`);
        old = { relative: matches[0], content: existing, ...(item.kind === "dynamic" ? { summary: summary(parsed) } : {}) };
      }
    }
    const relative = old?.relative ?? workflowRelativePath(item);
    const current = readWorkflowFile(root, relative);
    if (current !== old?.content && current !== render(item)) throw new Error(`${relative}: externally edited or deleted; inspect and merge`);
    let content = render(item);
    if (old && !progressOnly && (item.kind === "crew" || item.kind === "swarm") && typeof item.revision === "number") {
      const previous = decode(old.content, item.kind);
      if (previous.id !== item.id || Number(previous.revision) > item.revision) throw new Error(`${relative}: stale definition; reload before saving`);
    }
    if (progressOnly && !old) throw new Error(`${relative}: missing original definition; restore before syncing progress`);
    if (progressOnly && old && item.kind !== "dynamic" && item.kind !== "template") {
      const previous = decode(old.content, item.kind);
      if (previous.id !== item.id || previous.revision !== item.revision || JSON.stringify(previous.definition) !== JSON.stringify(item.definition))
        throw new Error(`${relative}: definition changed; preserve both versions`);
      const range = /<!-- forge:progress:start -->[\s\S]*?<!-- forge:progress:end -->/;
      const next = range.exec(content)?.[0];
      if (!next || !range.test(old.content)) throw new Error(`${relative}: progress markers invalid`);
      content = old.content.replace(range, next);
    }
    let nextSummary: string | undefined;
    if (item.kind === "dynamic") {
      const summaryPath = relative.replace(/workflow\.json$/, "workflow.md");
      atomicWorkflowFile(root, relative, content, current);
      try {
        const observed = readWorkflowFile(root, summaryPath);
        nextSummary = summary(item);
        // JSON may already be current after a failed summary rename. Compare the two files independently.
        if (observed !== undefined && observed !== nextSummary && observed !== old?.summary)
          throw new Error(`${summaryPath}: externally edited; inspect and merge`);
        atomicWorkflowFile(root, summaryPath, nextSummary, observed);
        onSummary?.(summaryPath);
      } catch (error) {
        // The JSON commit is durable even when its independent summary cannot be written.
        index.put(item.kind, item.id, { relative, content, summary: old?.summary });
        if (!onSummary) throw error;
        onSummary(summaryPath, `Summary not saved. Preserve edits, repair the path and retry the same revision: ${String(error)}`);
        return { path: relative, revision: item.revision };
      }
    } else atomicWorkflowFile(root, relative, content, current);
    index.put(item.kind, item.id, { relative, content, ...(nextSummary === undefined ? {} : { summary: nextSummary }) });
    return { path: relative, revision: progressOnly && old ? decode(old.content, item.kind).revision : item.revision };
  } finally { locks.delete(key); }
}
export function previewProjectWorkflowFile(root: string, item: ProjectFile, index: ProjectFileIndexStore) {
  try {
    item = publicProjectFile(item);
    const old = index.get(item.kind, item.id);
    const found = old?.relative ?? candidates(root, item.kind).find(p => path.posix.basename(p).startsWith(idPart(item.id)) || (item.kind === "dynamic" && path.posix.basename(path.posix.dirname(p)) === idPart(item.id)));
    const relative = found ?? workflowRelativePath(item), content = readWorkflowFile(root, relative);
    writableWorkflowPath(root, relative);
    if (content === undefined) return { path: relative, status: old ? "conflict" : "new" };
    const parsed = decode(content, item.kind);
    return { path: relative, status: parsed.id === item.id && content === render(item) ? "same" : "conflict" };
  } catch (error) { return { path: workflowRelativePath(item), status: "unavailable", reason: String(error) }; }
}
