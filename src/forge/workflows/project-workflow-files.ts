import path from "node:path";
import { existsSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { closeCheckFailures, parsePlan, slugify } from "./plan-file.ts";
import { atomicWorkflowFile, readWorkflowFile, workflowPath, writableWorkflowPath } from "./workflow-files.ts";

export type ProjectFileKind = "plan" | "goal" | "crew" | "swarm" | "dynamic" | "template";
export type PlanMark = { id: string; text: string; done: boolean; source: string; evidence: string[] };
export type WorkNotes = { purpose?: string; descriptions?: Record<string,string>; originalEdit?: string; closed?: boolean; archived?: boolean; work?: import("./work-record-types.js").WorkRecord; marks?: PlanMark[]; history?: PlanMark[]; revisions?: string[]; stopPoint?: string; results?: string[] };
export type ProjectFile = { notes?: WorkNotes; v: 1; kind: ProjectFileKind; id: string; revision: number | string; title: string; definition: unknown; progress?: string[]; pending?: string[] };
export type ProjectFileIndex = { relative: string; content: string; summary?: string };
export interface ProjectFileIndexStore { get(kind: ProjectFileKind | "report", id: string): ProjectFileIndex | undefined; put(kind: ProjectFileKind | "report", id: string, index: ProjectFileIndex): void }
const dirs: Record<ProjectFileKind, string> = { plan: "plans", goal: "goals", crew: "crews", swarm: "swarms", dynamic: "dynamic", template: "templates" };
export function projectFileKind(relative: string) {
  return (Object.keys(dirs) as ProjectFileKind[]).find(kind => relative.startsWith(`.pi/forge/${dirs[kind]}/`));
}
const idPart = (id: string) => createHash("sha256").update(id).digest("hex").slice(0, 24);
const rec = (v: unknown): Record<string, any> => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, any> : {};
const strings = (v: unknown): string[] => Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
const list = (v: unknown) => strings(v).map(s => `- ${s.replace(/\r?\n/g, " ")}`).join("\n") || "- 无";
const multiline = "<!-- multiline -->";
const taskLine = (text: string) => /[\r\n]/.test(text) || text.startsWith(multiline) ? multiline + JSON.stringify(text) : text;
function taskText(line: string): string {
  if (!line.startsWith(multiline)) return line;
  const text = JSON.parse(line.slice(multiline.length));
  if (typeof text !== "string") throw Error("Invalid multiline task text");
  return text;
}
const cleanText = (v: unknown) => typeof v === "string" ? v : "";
const proseText = (value: unknown) => {
  const text = cleanText(value);
  return /(^|\n)##\s|<!-- forge:|^<!-- multiline -->/.test(text) || text.trim() !== text || /\r/.test(text) ? multiline + JSON.stringify(text) : text;
};
export function cooperationTaskChanged(before: Record<string, any>, after: Record<string, any>) {
  return ["description", "agent", "dependencies", "acceptance"].some(key => !isDeepStrictEqual(before[key] ?? (key === "dependencies" || key === "acceptance" ? [] : ""), after[key] ?? (key === "dependencies" || key === "acceptance" ? [] : "")));
}
export function workNotesDigest(notes?: WorkNotes) {
  return createHash("sha256").update(JSON.stringify(publicFields({ notes }).notes ?? null)).digest("hex");
}
export function publicProjectFile(file: ProjectFile): ProjectFile {
  return publicFields(file);
}
function publicFields<T>(file: T): T {
  return JSON.parse(JSON.stringify(file, (key, value) => {
    if (/^(authorization|executionAuthorization|session|sessionId|credentials?|password|apiKey|token|privateKey|secret|approvedDigest|binding|answers|rawConversation)$/i.test(key)) return undefined;
    if (typeof value !== "string") return value;
    return value.replace(/(?:\b[a-z]:[\\/]|\\\\|\/(?:home|Users|root|private|var|tmp)\/)[^\s"'`]+/gi, "[private-path]")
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
    const bullets = (section: string) => {
      const items: string[] = [];
      for (const line of (doc.sections.get(section) ?? "").split("\n")) {
        if (line.startsWith("- ")) items.push(line.slice(2));
        else if (items.length && /^    /.test(line)) items[items.length - 1] += `\n${line.slice(4)}`;
        else if (section === "Non-Goals" && items.length && line) items[items.length - 1] += `\n${line}`;
      }
      return items;
    };
    const purposes = bullets("Check Purposes");
    const taskIds = doc.tasks.map(t => `task-${t.n}`);
    const completion = rec(s.planCompletion);
    const notes: WorkNotes = {
      ...(doc.status === "done" && completion.digest === createHash("sha256").update(s.plan).digest("hex") &&
        Array.isArray(completion.evidence) && Array.isArray(completion.checks) && completion.checks.length === doc.checks.length &&
        [...completion.evidence, ...completion.checks].every(c => c?.pass === true && cleanText(c.evidence).trim()) &&
        !closeCheckFailures(doc, completion.evidence).length && { closed: true }),
      marks: doc.tasks.map((t, i) => ({ id: taskIds[i]!, text: t.text, done: t.done, source: t.tickedAt ?? "plan",
        evidence: (s.taskEvidence ?? []).filter((e: any) => e.n === t.n && e.text === t.text).map((e: any) => `${e.source}: ${e.evidence}`) })),
      revisions: bullets("Revisions"), stopPoint: bullets("Stop Point").join(" "),
      results: [...(completion.evidence ?? []), ...(completion.checks ?? []).map((c: any, i: number) => doc.checks[i]?.kind === "shell" ? { pass: c.pass, evidence: "shell result (private output omitted)" } : c)].map(c => `${c.criterion ?? "check"}: ${c.pass ? "pass" : "fail"} · ${cleanText(c.evidence) || "缺少证据"}`),
    };
    out.push({ v: 1, kind: "plan", notes, id, revision, title: doc.goal || id, definition: {
      goal: doc.goal, context: doc.sections.get("Context Findings") ?? "", approach: doc.sections.get("Approach and Alternatives") ?? "",
      nonGoals: bullets("Non-Goals"), requirements: bullets("Requirements"), checkPurposes: purposes,
      checks: doc.checks.map((c, i) => c.kind === "contains"
        ? { kind: c.kind, purpose: purposes[i], file: c.file, condition: c.text, rebind: true }
        : { kind: c.kind, purpose: purposes[i] ?? "shell check", rebind: true }),
      taskIds, tasks: doc.tasks.map(t => t.text), risks: doc.sections.get("Risks") ?? "", acceptance: doc.acceptance,
    }, progress: doc.tasks.filter(t => t.done).map(t => `[x] ${t.text}`), pending: doc.tasks.filter(t => !t.done).map(t => `[ ] ${t.text}`) });
  }
  const draft = rec(s.projectDraft);
  if (["crew", "swarm", "dynamic"].includes(draft.kind)) {
    out.push({ v: 1, kind: draft.kind, id, revision, title: cleanText(draft.title), definition: draft.definition, pending: strings(draft.missing) });
  }
  if (s.goal && !s.goal.sourceDocument && typeof s.goal.description === "string") out.push({ v: 1, kind: "goal", id: `${id}:goal:${goalFileId || cleanText(s.goal.id) || "attached"}`, revision,
    title: s.goal.description, definition: { description: s.goal.description, object: id, ...(s.goal.scope && { scope: s.goal.scope }), acceptance: draft.kind === "goal" ? strings(draft.definition?.acceptance) : (s.goal.checks ?? []).map((c: any) => c.kind === "contains" ? `${c.file}: ${c.text}` : "shell check (rebind)") },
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
  const { v, name, parent, program, parameters, sourceDraft, defaults, checks, declarations } = rec(raw);
  if (v !== 1 || typeof name !== "string" || !name.trim() || !program || !parameters ||
      typeof program !== "object" || Array.isArray(program) || typeof parameters !== "object" || Array.isArray(parameters)) return;
  const value = JSON.stringify({ v, name, parent, program, parameters, sourceDraft, defaults, checks, declarations });
  return createHash("sha256").update(value).digest("hex") === revision ? value : undefined;
}
export function portableTemplate(revision: string, raw: unknown): ProjectFile {
  const t = rec(raw);
  return { v: 1, kind: "template", id: revision, revision, title: cleanText(t.name) || revision,
    definition: { v: 1, name: cleanText(t.name), parent: t.parent, program: t.program, parameters: t.parameters, ...(t.sourceDraft && { sourceDraft: t.sourceDraft }), ...(t.defaults && { defaults: t.defaults }), ...(t.checks && { checks: t.checks }), ...(t.declarations && { declarations: t.declarations }) } };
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
    missing.push(item.notes?.work ? "execution basis" : "plan basis");
    for (const task of Array.isArray(d.tasks) ? d.tasks : []) missing.push(`${task.id}: agent ${task.agent}, claims, checks`);
  }
  if (item.kind === "dynamic") {
    for (const [key, values] of Object.entries(b)) {
      for (const name of Array.isArray(values) ? values : Object.keys(rec(values))) missing.push(`${key}: ${typeof name === "string" ? name : cleanText(rec(name).id) || "binding"}`);
    }
  }
  return missing;
}

function notesBlock(notes?: WorkNotes) {
  if (!notes) return "";
  const work = notes.work;
  const arrangement = work ? `\n\n明确保存的约定：${work.agreement ?? "未记录"}\n\n暂定安排：\n${list(work.tentative)}\n\n反馈（非验收）：\n${list(work.feedback)}\n\n调整理由：${work.reason ?? "未记录"}` : "";
  return `\n\n## 工作记录（不授予执行权）${arrangement}\n\n${notes.archived ? "归档状态：已归档\n\n" : ""}停点：${notes.stopPoint || "未记录"}\n\n修订：\n${list(notes.revisions)}\n\n检查与证据：\n${list(notes.results)}\n\n<!-- forge:notes:start -->\n${JSON.stringify(notes, null, 2)}\n<!-- forge:notes:end -->`;
}
const agreementList = (value: unknown) => strings(value).map(text => `- ${taskLine(text)}`).join("\n") || "- 无";
function agreementBlock(d: Record<string, any>) {
  if (!d.taskIds) return "";
  return `## 非目标\n\n${agreementList(d.nonGoals)}\n\n## 指定方式与范围\n\n${agreementList(d.requirements)}\n\n## 检查意图（需重新绑定）\n\n${agreementList(d.checkPurposes)}\n\n`;
}
function markdown(item: ProjectFile): string {
  const d = rec(item.definition), tasks: any[] = Array.isArray(d.tasks) ? d.tasks : [];
  return `---\nforge-format: 1\ntype: ${item.kind}\nid: ${JSON.stringify(item.id)}\nrevision: ${JSON.stringify(item.revision)}\n---\n\n# ${item.title.replace(/\r?\n/g, " ")}\n\n## 目标\n\n${proseText(d.goal || d.objective || d.description)}\n\n## 背景与方案\n\n${proseText(d.context)}\n\n${proseText(d.approach)}\n\n${agreementBlock(d)}## 任务、角色与依赖\n\n${tasks.map((t, i) => typeof t === "string" ? d.taskIds ? `- [${item.notes?.marks?.find(m => m.id === d.taskIds[i] && m.text === t)?.done ? "x" : " "}] ${taskLine(t)} <!-- task:${d.taskIds[i]} -->` : `- ${t}` : `- ${cleanText(t.id)}: ${taskLine(cleanText(t.description))}（角色 ${cleanText(t.agent)}；依赖 ${strings(t.dependencies).join(", ") || "无"}${t.wave ? `；波次 ${t.wave}` : ""}）\n${strings(t.acceptance).map(x => `  - 验收：${taskLine(x)}`).join("\n")}`).join("\n") || "- 无"}\n\n## 风险\n\n${proseText(d.risks)}\n\n## 验收\n\n${agreementList(d.acceptance)}\n\n<!-- forge:definition:start -->\n\`\`\`json\n${JSON.stringify(item.definition, null, 2)}\n\`\`\`\n<!-- forge:definition:end -->\n\n<!-- forge:progress:start -->\n## ${item.kind === "plan" ? "勾选进度（非验收）" : "已核实进度"}\n\n${list(item.progress)}\n\n## 未决\n\n${list(item.pending)}${notesBlock(item.notes)}\n<!-- forge:progress:end -->\n`;
}
const summary = (item: ProjectFile) => `# ${item.title.replace(/\r?\n/g, " ")}\n\nDynamic 定义版本：${item.revision}\n\n## 已核实进度\n\n${list(item.progress)}\n\n## 未决\n\n${list(item.pending)}\n\n此摘要由 workflow.json 生成；不能作为运行或验收事实。\n\n\`\`\`json\n${JSON.stringify(item.definition, null, 2)}\n\`\`\`\n`;
/** Only the authoritative section owns checkbox state; examples can reuse IDs. */
export function syncPlanMarks(text: string, marks: PlanMark[]) {
  const byId = new Map(marks.map(mark => [mark.id, mark.done]));
  return text.replace(/^## 任务、角色与依赖[ \t]*\r?\n[\s\S]*?(?=^## |^<!-- forge:definition:start -->)/m,
    section => section.replace(/^(- \[)[ xX](\] .+ <!-- task:([\w-]+) -->)(?=\r?$)/gm,
      (line, prefix, suffix, id) => byId.has(id) ? `${prefix}${byId.get(id) ? "x" : " "}${suffix}` : line));
}
export function renderProjectFile(item: ProjectFile) { return render(publicProjectFile(item)); }
function render(item: ProjectFile): string { return item.kind === "dynamic" || item.kind === "template" ? `${JSON.stringify(item, null, 2)}\n` : markdown(item); }
export function decodeProjectFile(text: string, kind: ProjectFileKind): ProjectFile {
  const item = decode(text, kind);
  if (!cleanText(item.id).trim() || !(Number.isSafeInteger(item.revision) && Number(item.revision) >= 0 || cleanText(item.revision).trim())) throw Error("invalid id/revision; restore original before continuing");
  return item;
}
function decode(text: string, kind: ProjectFileKind): ProjectFile {
  if (kind === "dynamic" || kind === "template") {
    const item = JSON.parse(text) as ProjectFile;
    if (item.v !== 1 || item.kind !== kind || typeof item.id !== "string" || typeof item.title !== "string" || !item.definition) throw new Error("invalid workflow JSON");
    return item;
  }
  text = text.replaceAll(String.fromCharCode(13, 10), String.fromCharCode(10));
  const m = /^---\nforge-format: 1\ntype: (plan|goal|crew|swarm)\nid: (.+)\nrevision: (.+)\n---\n\n# ([^\n]*)/.exec(text);
  const data = /<!-- forge:definition:start -->\n```json\n([\s\S]*?)\n```\n<!-- forge:definition:end -->/.exec(text);
  const progress = /<!-- forge:progress:start -->\n## (?:已核实进度|勾选进度（非验收）)\n\n([\s\S]*?)\n\n## 未决\n\n([\s\S]*?)\n<!-- forge:progress:end -->/.exec(text);
  if (!m || m[1] !== kind || !data || !progress) throw new Error("invalid workflow Markdown; preserve and repair markers");
  const rows = (s: string) => s.split("\n").filter(x => x.startsWith("- ") && x !== "- 无").map(x => x.slice(2));
  const definition = JSON.parse(data[1]);
  const originalDefinition = structuredClone(definition);
  const notesMatch = /<!-- forge:notes:start -->\n([\s\S]*?)\n<!-- forge:notes:end -->/.exec(progress[2]);
  const notes: WorkNotes | undefined = notesMatch ? JSON.parse(notesMatch[1]) : undefined;
  if (notes && notesMatch) {
    const visible = progress[2].slice(0, notesMatch.index);
    const stop = /\n\n停点：([\s\S]*?)\n\n修订：/.exec(visible);
    if (!stop || stop[1] !== (notes.stopPoint || "未记录")) throw Error("停点 conflict: reconcile visible stop point and notes.stopPoint before continuing");
    const archive = /^归档状态：(.*)$/m.exec(visible);
    if (archive && (!notes.archived || archive[1] !== "已归档")) throw Error("归档状态 conflict: reconcile archive and notes.archived");
  }
  const body = text.slice(m[0].length, data.index);
  // Named machine sections only. Unrelated headings and examples remain untouched in the source.
  const sections = new Map<string, string>();
  for (const chunk of body.split(/^## /m).slice(1)) {
    const end = chunk.indexOf("\n"), name = chunk.slice(0, end).trim();
    if (sections.has(name) && ["目标", "任务、角色与依赖", "验收", "非目标", "指定方式与范围", "检查意图（需重新绑定）"].includes(name))
      throw Error(`duplicate section ${name}; keep one authoritative section`);
    sections.set(name, chunk.slice(end + 1).trim());
  }
  const required = (name: string) => {
    const value = sections.get(name);
    if (value === undefined) throw Error(`missing section ${name}; restore heading before continuing`);
    return value;
  };
  const bullets = (value: string) => value.split("\n").filter(Boolean).flatMap(line => {
    const match = /^(?:[-+*]|\d+[.)])\s+(.+)$/.exec(line);
    if (!match) throw new Error(`invalid list item: ${line}; use a Markdown list`);
    return match[1] === "无" ? [] : [taskText(match[1]!.replace(/^\[[ xX]\]\s*/, ""))];
  });
  if (kind === "plan" && definition.taskIds) {
    definition.nonGoals = bullets(required("非目标"));
    definition.requirements = bullets(required("指定方式与范围"));
    definition.checkPurposes = bullets(required("检查意图（需重新绑定）"));
  }
  const objective = taskText(required("目标")), context = sections.get("背景与方案") ?? "", tasks = required("任务、角色与依赖"), risks = taskText(sections.get("风险") ?? ""), acceptance = required("验收");
  definition[kind === "plan" ? "goal" : kind === "goal" ? "description" : "objective"] = objective;
  if (kind === "plan" || kind === "goal" || definition.acceptance !== undefined) definition.acceptance = bullets(acceptance);
  if (kind === "plan") {
    if (definition.taskIds) {
      const original = JSON.parse(data[1]);
      const ids = new Set<string>(definition.taskIds);
      if (!Array.isArray(definition.taskIds) || !Array.isArray(notes?.marks) || ids.size !== definition.taskIds.length ||
          notes.marks.length !== ids.size || definition.tasks?.length !== ids.size) throw new Error("invalid plan task identities; restore task records");
      for (const check of definition.checks ?? []) if (check.task !== undefined && !ids.has(check.task))
        throw new Error(`check ${check.purpose}: unknown task ${check.task}; restore reference before continuing`);
      const marks = (tasks === "- 无" && !ids.size ? [] : tasks.split("\n")).map(line => {
        const match = /^- \[([ xX])\] (.+) <!-- task:([\w-]+) -->$/.exec(line);
        if (!match || !ids.delete(match[3]!)) throw new Error(`invalid or repeated task: ${line}; restore checkbox and task id`);
        const [, box, encoded, id] = match;
        const value = taskText(encoded!);
        const before = notes.marks!.find(row => row.id === id);
        if (!before || !value.trim() || !Array.isArray(before.evidence) || before.text !== original.tasks[original.taskIds.indexOf(id)]) throw new Error(`missing or mismatched task record ${id}; restore original reference`);
        const changed = before.text !== value, done = !changed && box !== " ";
        if (changed) (notes.history ??= []).push(before);
        return { ...before, text: value!, done, source: changed || done !== before.done ? "markdown" : before.source, evidence: changed ? [] : before.evidence };
      });
      if (ids.size) throw new Error(`missing task: ${[...ids].join(", ")}; restore row before continuing`);
      const revised = marks.some(mark => original.tasks[original.taskIds.indexOf(mark.id)] !== mark.text);
      const scopeChanged = ["goal", "requirements", "checkPurposes", "nonGoals", "acceptance"].some(key => JSON.stringify(original[key]) !== JSON.stringify(definition[key]));
      if (revised || scopeChanged) {
        (notes.revisions ??= []).push(`Markdown: ${JSON.stringify(original)} → ${JSON.stringify({ ...definition, tasks: marks.map(m => m.text) })}`);
        if (notes.results?.length) notes.revisions.push(`原检查：${notes.results.join("; ")}`);
        notes.results = []; delete notes.closed; delete notes.archived;
      }
      if (scopeChanged) {
        (notes.history ??= []).push(...marks.map(mark => ({ ...mark })));
        for (const mark of marks) { mark.done = false; mark.evidence = []; mark.source = "markdown"; }
      }
      if (marks.some(mark => !mark.done)) { delete notes.closed; delete notes.archived; }
      notes.marks = marks;
      definition.taskIds = marks.map(t => t.id);
      definition.tasks = marks.map(t => t.text);
    } else definition.tasks = bullets(tasks);
    definition.risks = risks;
    if (context !== `${proseText(definition.context)}\n\n${proseText(definition.approach)}`.trim()) {
      const [first, ...rest] = context.split("\n\n");
      definition.context = taskText(first);
      definition.approach = taskText(rest.join("\n\n"));
    }
  } else if (kind !== "goal") {
    definition.tasks = tasks === "- 无" ? [] : tasks.split(/\n(?=- )/).map(block => {
      const [line, ...criteria] = block.trim().split("\n");
      const match = /^- (.+?): (.*)（角色 (.*?)；依赖 (.*?)(?:；波次 (\d+))?）$/.exec(line);
      if (!match || criteria.some(c => !c.startsWith("  - 验收："))) throw new Error("invalid task; restore role, dependencies and acceptance");
      const [, id, description, agent, deps, wave] = match;
      const previous = Array.isArray(definition.tasks) ? definition.tasks.find((task: any) => task.id === id) : undefined;
      const next = { id, description: taskText(description), agent, dependencies: deps === "无" ? [] : deps.split(/,\s*/), acceptance: criteria.map(c => taskText(c.slice("  - 验收：".length))) };
      const changed = previous && cooperationTaskChanged(previous, next);
      if (changed && notes) { delete notes.closed; delete notes.archived; notes.results = []; }
      const result = { ...previous, ...(changed && { done: false, evidence: [] }), ...next };
      if (wave) result.wave = Number(wave); else delete result.wave;
      return result;
    });
  }
  if (kind !== "plan") {
    if (definition.risks !== undefined || risks) definition.risks = risks;
    if (context !== `${proseText(definition.context)}\n\n${proseText(definition.approach)}`.trim()) {
      const [first, ...rest] = context.split("\n\n");
      definition.context = taskText(first); definition.approach = taskText(rest.join("\n\n"));
    }
  }
  if (kind === "crew" || kind === "swarm") {
    const ids = new Set<string>();
    for (const task of definition.tasks) {
      if (ids.has(task.id) || !task.id.trim()) throw Error(`duplicate task ${task.id}; restore unique id before dispatch`);
      ids.add(task.id);
    }
    for (const task of definition.tasks) for (const dep of task.dependencies)
      if (!ids.has(dep) || dep === task.id) throw Error(`task ${task.id}: invalid dependency ${dep}; repair reference before dispatch`);
    for (const source of notes?.work?.sources ?? []) if (source.task && !ids.has(source.task)) throw Error(`source ${source.id}: restore task ${source.task} before use`);
  }
  const nonPlanScopeChanged = kind !== "plan" && (
    !isDeepStrictEqual(originalDefinition[kind === "goal" ? "description" : "objective"], definition[kind === "goal" ? "description" : "objective"]) ||
    !isDeepStrictEqual(originalDefinition.acceptance ?? [], definition.acceptance ?? []) ||
    ((kind === "crew" || kind === "swarm") && !isDeepStrictEqual((originalDefinition.tasks ?? []).map((t: any) => t.id).sort(), definition.tasks.map((t: any) => t.id).sort()))
  );
  if (nonPlanScopeChanged && notes) { delete notes.closed; delete notes.archived; notes.results = []; }
  const marks = notes?.marks;
  return { v: 1, kind, id: JSON.parse(m[2]), revision: JSON.parse(m[3]), title: m[4], definition, ...(notes && { notes }),
    progress: marks ? marks.filter(t => t.done).map(t => `[x] ${t.text}`) : nonPlanScopeChanged ? [] : rows(progress[1]),
    pending: marks ? marks.filter(t => !t.done).map(t => `[ ] ${t.text}`) : nonPlanScopeChanged ? ["修订后的工作尚未核实完成"] : rows(progress[2].split("\n\n## 工作记录")[0]!) };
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
  return readdirSync(absolute).flatMap(name => kind === "dynamic" ? name.endsWith(".writer") ? [] : [`${dir}/${name}/workflow.json`] : name.endsWith(kind === "template" ? ".json" : ".md") ? [`${dir}/${name}`] : []);
}
export function listProjectWorkflowFiles(root: string, selected?: string): Array<{ path: string; digest?: string; item?: ProjectFile; error?: string }> {
  return (Object.keys(dirs) as ProjectFileKind[]).filter(kind => !selected || kind === selected).flatMap<{ path: string; item?: ProjectFile; error?: string }>(kind => {
    try { return candidates(root, kind).map(relative => {
      try { const text = readWorkflowFile(root, relative); if (text === undefined) throw new Error("file missing"); return { path: relative, digest: createHash("sha256").update(text).digest("hex"), item: decodeProjectFile(text, kind) }; }
      catch (error) { return { path: relative, error: String(error) }; }
    }); } catch (error) { return [{ path: `.pi/forge/${dirs[kind]}`, error: String(error) }]; }
  });
}
/** One short, create-exclusive writer per identity, shared by all sessions and ledgers. */
export function withProjectWriter<T>(root: string, item: ProjectFile, write: () => T): T {
  const relative = `.pi/forge/${dirs[item.kind]}/.${idPart(item.id)}.writer`;
  const lock = workflowPath(root, relative, true);
  try { writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 }); }
  catch { throw Error(`${relative}: save already in progress or writer unavailable; retry or verify recorded process exited before removing stale lock`); }
  try { return write(); } finally { unlinkSync(lock); }
}
export function saveProjectWorkflowFile(root: string, item: ProjectFile, index: ProjectFileIndexStore | undefined, progressOnly = false, onSummary?: (path: string, error?: string) => void) {
  item = publicProjectFile(item);
  return withProjectWriter(root, item, () => {
    const validated = decodeProjectFile(render(item), item.kind);
    if (validated.id !== item.id || validated.revision !== item.revision) throw Error("identity changed; restore id/revision");
    if (item.kind === "plan" && item.notes?.marks && (!isDeepStrictEqual((validated.definition as any).goal, (item.definition as any).goal) || !isDeepStrictEqual(validated.notes?.marks, item.notes.marks))) throw Error("plan goal or task records failed round-trip; original unchanged");
    let old = index?.get(item.kind, item.id);
    let mergeOriginalProgress = false;
    if (old) {
      const saved = decodeProjectFile(old.content, item.kind);
      if (saved.id !== item.id || !candidates(root, item.kind).every(p => p === old!.relative || !(p.includes(`/${idPart(item.id)}`))))
        throw Error(`${old.relative}: conflicting path or identity; inspect and merge`);
      if (typeof saved.revision === "number" && typeof item.revision === "number" && item.revision < saved.revision)
        throw Error(`${old.relative}: stale definition; reload before saving`);
      const scope = (definition: unknown) => { const { context, approach, risks, ...rest } = rec(definition); return rest; };
      if (saved.kind === "plan" && saved.revision === item.revision && isDeepStrictEqual(scope(saved.definition), scope(item.definition))) {
        const incoming = item.notes?.marks ?? [];
        for (const mark of saved.notes?.marks ?? []) {
          const next = incoming.find(value => value.id === mark.id && value.text === mark.text);
          if (!next) throw Error(`${old.relative}: task identity changed; inspect and merge`);
          next.done ||= mark.done;
          next.evidence = [...new Set([...mark.evidence, ...next.evidence])];
        }
        item.notes = { ...item.notes, ...saved.notes, marks: incoming, results: item.notes?.results?.length ? item.notes.results : saved.notes?.results };
        item.progress = incoming.filter(mark => mark.done).map(mark => `[x] ${mark.text}`);
        item.pending = incoming.filter(mark => !mark.done).map(mark => `[ ] ${mark.text}`);
        mergeOriginalProgress = true;
      } else if (saved.kind === "plan" && saved.notes?.originalEdit && saved.notes.originalEdit !== item.notes?.originalEdit) {
        throw Error(`${old.relative}: newer original edits; inspect and merge the settled facts without rerunning`);
      }
      if (saved.notes?.archived && !item.notes?.archived) throw Error(`${old.relative}: archived; preserve original and review before updating`);
    }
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
        if ((item.kind === "crew" || item.kind === "swarm" || parsed.notes?.originalEdit || parsed.notes?.archived) && existing !== render(item))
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
    if ((progressOnly || mergeOriginalProgress) && old && item.kind !== "dynamic" && item.kind !== "template") {
      const previous = decode(old.content, item.kind);
      const scope = (definition: unknown) => { const { context, approach, risks, ...rest } = rec(definition); return rest; };
      if (previous.id !== item.id || previous.revision !== item.revision || !(item.kind === "plan" ? isDeepStrictEqual(scope(previous.definition), scope(item.definition)) : isDeepStrictEqual(previous.definition, item.definition)))
        throw new Error(`${relative}: definition changed; preserve both versions`);
      const range = /<!-- forge:progress:start -->[\s\S]*?<!-- forge:progress:end -->/;
      const next = range.exec(content)?.[0];
      if (!next || !range.test(old.content)) throw new Error(`${relative}: progress markers invalid`);
      content = old.content.replace(range, () => next);
      if (item.kind === "plan" && item.notes?.marks) {
        content = syncPlanMarks(content, item.notes.marks);
      }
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
        index?.put(item.kind, item.id, { relative, content, summary: old?.summary });
        if (!onSummary) throw error;
        onSummary(summaryPath, `Summary not saved. Preserve edits, repair the path and retry the same revision: ${String(error)}`);
        return { path: relative, revision: item.revision };
      }
    } else atomicWorkflowFile(root, relative, content, current);
    index?.put(item.kind, item.id, { relative, content, ...(nextSummary === undefined ? {} : { summary: nextSummary }) });
    return { path: relative, revision: progressOnly && old ? decode(old.content, item.kind).revision : item.revision };
  });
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
