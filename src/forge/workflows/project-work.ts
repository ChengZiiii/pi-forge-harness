import { randomUUID } from "node:crypto";
import type { ForgeLedger } from "../ledger.js";
import { isDeepStrictEqual } from "node:util";
import { cooperationTaskChanged, projectFileKind, syncPlanMarks, workNotesDigest, listProjectWorkflowFiles, publicProjectFile, portableProjectDefinition, decodeProjectFile, withProjectWriter, renderProjectFile, saveProjectWorkflowFile, verifiedTemplateValue, type ProjectFile, type ProjectFileIndexStore, type WorkNotes } from "./project-workflow-files.ts";
import { validatePortableProgram } from "./dynamic/program-header.ts";
import type { Program } from "./dynamic/data.ts";
import { readWorkflowFile, atomicWorkflowFile, workflowDigestText } from "./workflow-files.ts";

export type ProjectQuery = { search?: string; status?: "open" | "completed" | "archived" | "all"; kind?: string; path?: string; offset?: number; limit?: number; detail?: boolean };
export type WorkRef = { path: string; digest: string };
export type ProjectDocumentInput = { kind: "plan" | "goal" | "crew" | "swarm"; title: string; definition: Record<string, unknown>; notes?: WorkNotes; path?: string };
export type ProjectDocumentPatch = { title?: string; definition?: Record<string, unknown>; notes?: Partial<WorkNotes> };

/** Create a document without creating a run or granting execution authority. */
export function createProjectDocument(root: string, index: ProjectFileIndexStore | undefined, input: ProjectDocumentInput) {
  const { kind, title, path: requested } = input;
  if (!["plan", "goal", "crew", "swarm"].includes(kind) || typeof title !== "string" || !title.trim() || !input.definition || typeof input.definition !== "object" || Array.isArray(input.definition)) throw Error("kind, title and definition are required");
  const d: Record<string, any> = { ...input.definition };
  const notes: WorkNotes = { ...input.notes };
  if (kind === "plan") {
    d.goal ??= title; d.tasks ??= []; d.nonGoals ??= []; d.requirements ??= []; d.checkPurposes ??= []; d.acceptance ??= [];
    if (!Array.isArray(d.tasks)) throw Error("plan.tasks must be a list");
    notes.marks = d.tasks.map((task: any) => {
      const row = typeof task === "string" ? { text: task } : task;
      if (!row || typeof row.text !== "string" || !row.text.trim() || (row.id !== undefined && (typeof row.id !== "string" || !/^[\w-]+$/.test(row.id))) || (row.done !== undefined && typeof row.done !== "boolean") || (row.evidence !== undefined && (!Array.isArray(row.evidence) || row.evidence.some((v: unknown) => typeof v !== "string")))) throw Error("invalid plan task: expected id, text, done and evidence");
      return { id: row.id ?? `task-${randomUUID()}`, text: row.text, done: row.done ?? false, source: "document create", evidence: row.evidence ?? [] };
    });
    d.taskIds = notes.marks!.map(mark => mark.id); d.tasks = notes.marks!.map(mark => mark.text);
  } else if (kind === "goal") { d.description ??= title; d.acceptance ??= []; }
  else {
    d.objective ??= title; d.tasks ??= [];
    if (!Array.isArray(d.tasks)) throw Error(`${kind}.tasks must be a list`);
    d.tasks = d.tasks.map((task: any) => {
      if (!task || typeof task !== "object" || Array.isArray(task)) throw Error(`${kind}.tasks: expected task objects`);
      return { ...task, id: task.id || `task-${randomUUID()}`, description: task.description ?? "", agent: task.agent ?? "", dependencies: task.dependencies ?? [], acceptance: task.acceptance ?? [] };
    });
  }
  const item: ProjectFile = { v: 1, kind, id: randomUUID(), revision: 0, title, definition: d, notes, progress: [], pending: [] };
  if (!requested) {
    const result = saveProjectWorkflowFile(root, item, index);
    const text = readWorkflowFile(root, result.path)!;
    return { id: item.id, kind, path: result.path, digest: workflowDigestText(text), revision: item.revision, status: fileStatus(item) };
  }
  return withProjectWriter(root, item, () => {
    const content = renderProjectFile(item);
    const decoded = decodeProjectFile(content, kind), expected = publicProjectFile(item);
    if (kind === "plan" && (!isDeepStrictEqual((decoded.definition as any).goal, (expected.definition as any).goal) || !isDeepStrictEqual(decoded.notes?.marks, expected.notes?.marks))) throw Error("plan goal or task records failed round-trip; original unchanged");
    atomicWorkflowFile(root, requested, content, undefined);
    try { index?.put(kind, item.id, { relative: requested, content }); }
    catch { throw Error(`${requested}: file saved, index failed; query and reindex digest ${workflowDigestText(content)} without repeating work`); }
    return { id: item.id, kind, path: requested, digest: workflowDigestText(content), revision: item.revision, status: fileStatus(item) };
  });
}
export function fileStatus(item: ProjectFile) {
  if (item.kind === "plan") {
    if (item.notes?.closed && item.notes.results?.length && item.notes.marks?.length && item.notes.marks.every(m => m.done)) return item.notes.archived ? "archived" : "completed";
    return "open";
  }
  if (item.notes?.archived) return "archived";
  if (item.notes?.closed) return "completed";
  if ((item.kind === "crew" || item.kind === "swarm") && item.notes && !item.notes.closed) return "open";
  return item.progress?.length && !item.pending?.length ? "completed" : "open";
}

function historical(ledger: ForgeLedger, root: string, selected?: string, id?: string) {
  const records: Array<{ item?: ProjectFile; relation?: string; error?: string; notesDigest?: string }> = (["plan", "goal", "dynamic"] as const).filter(kind => !selected || selected === kind || (selected === "template" && kind === "dynamic")).flatMap(kind => ledger.projectViewRecords(root, kind, id));
  if (selected && selected !== "crew" && selected !== "swarm") return records;
  let cursor: string | undefined;
  do {
    const page = ledger.listProjectDefinitions(root, cursor, 100, id);
    for (const row of page.items as any[]) try {
      const item = portableProjectDefinition(row.definitionId, row.revision, JSON.parse(row.value));
      if (!item) continue;
      if (row.lastExecution?.progress) Object.assign(item, { progress: row.lastExecution.progress, pending: row.lastExecution.pending });
      records.push({ item, relation: row.lastExecution?.state, notesDigest: row.lastExecution?.notesDigest });
    } catch { records.push({ error: row.definitionId }); }
    cursor = page.nextCursor;
  } while (cursor);
  return records;
}

/** No selection, export, reindex or launch during discovery. Historical rows never supply live authority. */
export function queryProject(root: string, ledger: ForgeLedger | undefined, query: ProjectQuery = {}, fullView = false) {
  const { search = "", offset = 0, limit = 25, status = "open" } = query;
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100 || typeof search !== "string" ||
      !["all", "completed", "open", "archived"].includes(status)) throw Error("Use offset >= 0, limit 1..100 and status open/completed/archived/all");
  const files = listProjectWorkflowFiles(root, query.path ? projectFileKind(query.path) : query.kind);
  if (query.path && !files.some(file => file.path === query.path)) {
    try {
      const text = readWorkflowFile(root, query.path);
      if (text !== undefined) {
        const kind = /^---\r?\nforge-format: 1\r?\ntype: (plan|goal|crew|swarm)\r?\n/.exec(text)?.[1];
        if (!kind) throw Error("Unrecognized project document");
        files.push({ path: query.path, digest: workflowDigestText(text), item: decodeProjectFile(text, kind as "plan" | "goal" | "crew" | "swarm") });
      }
    } catch (error) { files.push({ path: query.path, error: String(error) }); }
  }
  const issues: { path?: string; error: string }[] = [];
  let history: ReturnType<typeof historical> = [], index: ProjectFileIndexStore | undefined;
  const selected = query.path ? files.find(f => f.path === query.path)?.item : undefined;
  if (ledger) {
    try { if (!query.path || selected) history = historical(ledger, root, selected?.kind ?? query.kind, selected?.id); } catch (error) { issues.push({ error: `Execution history unavailable: ${String(error)}` }); }
    try { index = ledger.workflowFileIndex(root); } catch (error) { issues.push({ error: `File index unavailable: ${String(error)}` }); }
  }
  const rows: Array<{ id: string; kind: ProjectFile["kind"]; title: string; revision: number | string; path?: string; digest?: string; status: string; records?: unknown[]; stopPoint?: string; pending?: number; progress?: string[]; sources?: import("./work-record-types.js").WorkReference[]; item?: ProjectFile }> = [];
  const searchable = new Map<object, string>();
  for (const { path, digest, item: raw, error } of files) {
    if (query.path && path !== query.path) continue;
    if (!raw) { issues.push({ path, error: `${error}; unavailable for dependent work; repair and reread` }); continue; }
    const item = publicProjectFile(raw), { id, kind, title, revision } = item;
    const matches = history.filter(h => h.item?.kind === kind && h.item.id === id);
    let previous: ReturnType<ProjectFileIndexStore["get"]>;
    try { previous = index?.get(kind, id); } catch (error) { issues.push({ path, error: `File index unavailable: ${String(error)}` }); }
    if (item.kind === "plan" && !item.notes?.marks) issues.push({ path, error: "Legacy Plan: stable references unknown; verify original task list before reuse" });
    if (previous && (previous.relative !== path || workflowDigestText(previous.content) !== digest)) {
      let old: unknown = "unknown";
      try { old = decodeProjectFile(previous.content, kind).revision; } catch { /* damaged index */ }
      issues.push({ path, error: `Index ${previous.relative} revision ${old} differs from file ${revision}; compare before saving` });
    }
    if (files.some(f => f.path !== path && f.item?.kind === kind && f.item.id === id)) issues.push({ path, error: `Duplicate ${kind} ${id}; resolve paths before use` });
    const records = matches.map(h => {
      const prior = publicProjectFile(h.item!);
      const equal = (!h.notesDigest || h.notesDigest === workNotesDigest(item.notes)) && revision === prior.revision && isDeepStrictEqual(item.definition, prior.definition) && isDeepStrictEqual(item.progress ?? [], prior.progress ?? []) && isDeepStrictEqual(item.pending ?? [], prior.pending ?? []);
      if (!equal) issues.push({ path, error: `Ledger revision ${prior.revision} differs from file ${revision}; compare definition and progress` });
      return { revision: prior.revision, equal, relation: h.relation, ...(query.detail && !equal && { prior }) };
    });
    const row = { id, kind, title, revision, path, digest, status: fileStatus(item), records, stopPoint: item.notes?.stopPoint ?? item.notes?.work?.stopPoint, pending: item.pending?.length, progress: item.progress, sources: item.notes?.work?.sources, ...(query.detail && { item }) };
    rows.push(row);
    let prose = "";
    if (search) try {
      prose = (readWorkflowFile(root, path) ?? "").replace(/<!-- forge:(?:definition|progress):start -->[\s\S]*?<!-- forge:(?:definition|progress):end -->/g, "");
    } catch (error) { issues.push({ path, error: `Content search unavailable: ${String(error)}` }); }
    searchable.set(row, (JSON.stringify(item) + " " + publicProjectFile({ ...item, title: prose }).title).toLowerCase());
  }
  for (const h of history) {
    if (!h.item) { issues.push({ error: `Unreadable ledger record ${h.error}` }); continue; }
    const item = publicProjectFile(h.item), { kind, id, title, revision } = item;
    if (files.some(f => f.item?.kind === kind && f.item.id === id)) continue;
    issues.push({ error: `${kind} ${id}: ledger only; locate or restore original` });
    const row = { id, kind, title, revision, status: fileStatus(item), path: undefined, digest: undefined, progress: item.progress, pending: item.pending?.length, stopPoint: item.notes?.stopPoint ?? item.notes?.work?.stopPoint, sources: item.notes?.work?.sources, ...(query.detail && { item }) };
    rows.push(row);
    searchable.set(row, JSON.stringify(item).toLowerCase());
  }
  const found = rows.filter(row => (!query.kind || query.kind === row.kind) && (!query.path || query.path === row.path) &&
    (status === "all" || row.status === status) && (`${row.title} ${row.path ?? ""} ${row.id}`.toLowerCase().includes(search.toLowerCase()) || searchable.get(row)!.includes(search.toLowerCase())));
  return { items: fullView ? found : found.slice(offset, offset + limit), total: found.length, issues, nextOffset: !fullView && offset + limit < found.length ? offset + limit : undefined };
}

export function validateProjectDocument(root: string, ref: WorkRef) {
  const item = original(root, ref), errors: string[] = [];
  const d = item.definition as Record<string, unknown>;
  if (!d || typeof d !== "object" || Array.isArray(d)) errors.push("definition: expected an object");
  else if (item.kind === "goal") {
    if (d.maxTurns !== undefined && !(typeof d.maxTurns === "number" && Number.isSafeInteger(d.maxTurns) && d.maxTurns > 0)) errors.push("definition.maxTurns: expected a positive integer");
    if (d.maxMinutes !== undefined && !(typeof d.maxMinutes === "number" && Number.isFinite(d.maxMinutes) && d.maxMinutes > 0)) errors.push("definition.maxMinutes: expected a positive number");
    if (d.stopConditions !== undefined && (!Array.isArray(d.stopConditions) || d.stopConditions.some(v => typeof v !== "string" || !v.trim()))) errors.push("definition.stopConditions: expected a list of nonempty strings");
  } else if (item.kind === "dynamic") {
    const bindings = d.bindings as Record<string, unknown> | undefined;
    const checks = bindings?.checks;
    if (!Array.isArray(checks) || checks.some(key => typeof key !== "string")) errors.push("definition.bindings.checks: expected check keys");
    else try { validatePortableProgram(d.program as Program, checks as string[]); }
    catch (error) { errors.push(String(error)); }
  } else if (item.kind === "template" && !verifiedTemplateValue(d, item.revision)) errors.push("definition: invalid template content or revision digest");
  return { id: item.id, kind: item.kind, path: ref.path, digest: ref.digest, revision: item.revision, valid: errors.length === 0, errors };
}

export function original(root: string, ref: WorkRef) {
  const files = listProjectWorkflowFiles(root, projectFileKind(ref.path));
  let row = files.find(f => f.path === ref.path);
  if (!row) {
    const text = readWorkflowFile(root, ref.path);
    if (text !== undefined) {
      const kind = /^---\r?\nforge-format: 1\r?\ntype: (plan|goal|crew|swarm)\r?\n/.exec(text)?.[1];
      if (kind) row = { path: ref.path, digest: workflowDigestText(text), item: decodeProjectFile(text, kind as "plan" | "goal" | "crew" | "swarm") };
    }
  }
  if (!row?.item || row.digest !== ref.digest) throw Error(`${ref.path}: ${row?.error ?? "missing or changed"}; reread and compare before continuing`);
  const item = row.item;
  if (files.some(f => f !== row && f.item?.kind === item.kind && f.item.id === item.id)) throw Error(`${ref.path}: duplicate identity; resolve paths`);
  return item;
}

function commit(root: string, index: ProjectFileIndexStore | undefined, ref: WorkRef, item: ProjectFile, content: string, before: string) {
  const parsed = decodeProjectFile(content, item.kind);
  if (parsed.id !== item.id || parsed.revision !== item.revision) throw Error(`${ref.path}: identity changed; restore original`);
  atomicWorkflowFile(root, ref.path, content, before);
  try { index?.put(item.kind, item.id, { relative: ref.path, content }); }
  catch { throw Error(`${ref.path}: file saved, index failed; query and reindex this digest without repeating work: ${workflowDigestText(content)}`); }
  return { id: parsed.id, kind: parsed.kind, path: ref.path, digest: workflowDigestText(content), revision: parsed.revision, status: fileStatus(parsed) };
}

export function updateProjectDocument(root: string, index: ProjectFileIndexStore | undefined, ref: WorkRef, patch: ProjectDocumentPatch) {
  const first = original(root, ref);
  if (first.kind === "dynamic" || first.kind === "template") throw Error("Use the dedicated Dynamic operation to revise a program or template");
  return withProjectWriter(root, first, () => {
    const item = original(root, ref), before = readWorkflowFile(root, ref.path);
    if (before === undefined || workflowDigestText(before) !== ref.digest) throw Error(`${ref.path}: stale snapshot; compare and retry`);
    if (item.notes?.archived) throw Error(`${ref.path}: archived; preserve original`);
    const prior = index?.get(item.kind, item.id);
    if (prior && prior.relative !== ref.path && readWorkflowFile(root, prior.relative) !== undefined) throw Error(`Index path ${prior.relative} differs; resolve paths first`);
    if (typeof item.revision !== "number") throw Error("Unknown revision; review before editing");
    const d = item.definition as Record<string, any>, changes = patch.definition ?? {};
    const previousDefinition = structuredClone(d);
    const allowed = item.kind === "plan" ? ["goal", "context", "approach", "risks", "acceptance", "nonGoals", "requirements", "checkPurposes", "tasks"] : item.kind === "goal" ? ["description", "context", "approach", "risks", "acceptance", "maxMinutes", "maxTurns", "stopConditions"] : ["objective", "context", "approach", "risks", "acceptance", "tasks"];
    for (const key of Object.keys(changes)) if (!allowed.includes(key)) throw Error(`Unknown document field ${key}`);
    for (const [key, value] of Object.entries(changes)) {
      if (["goal", "description", "objective", "context", "approach", "risks"].includes(key) && typeof value !== "string") throw Error(`${key}: expected text`);
      if (["acceptance", "nonGoals", "requirements", "checkPurposes", "stopConditions"].includes(key) && (!Array.isArray(value) || value.some(v => typeof v !== "string"))) throw Error(`${key}: expected a list of text`);
    }
    if (patch.title !== undefined) { if (!patch.title.trim() || /[\r\n]/.test(patch.title)) throw Error("title must be a single nonempty line"); item.title = patch.title; }
    const notes = item.notes ??= {};
    if (patch.notes) {
      for (const key of Object.keys(patch.notes)) if (!["stopPoint", "work", "closed", "results"].includes(key)) throw Error(`Unknown notes field ${key}`);
      if (patch.notes.work) notes.work = { ...notes.work, ...patch.notes.work };
      if (patch.notes.stopPoint !== undefined) notes.stopPoint = patch.notes.stopPoint;
      if (patch.notes.results !== undefined && (!Array.isArray(patch.notes.results) || patch.notes.results.some(value => typeof value !== "string" || !value.trim()))) throw Error("results must contain nonempty evidence strings");
    }
    const scopeChanged = item.kind === "plan" && ["goal", "requirements", "nonGoals", "checkPurposes", "acceptance"].some(key => key in changes && !isDeepStrictEqual(d[key], changes[key]));
    if (scopeChanged && notes.marks) {
      (notes.history ??= []).push(...notes.marks.map(mark => ({ ...mark, evidence: [...mark.evidence] })));
      for (const mark of notes.marks) { mark.done = false; mark.evidence = []; mark.source = "document update"; }
    }
    const tasks = changes.tasks;
    if (tasks !== undefined) {
      if (!Array.isArray(tasks)) throw Error("tasks must be a list of patches");
      const permitted = item.kind === "plan" ? ["id", "text", "done", "evidence", "remove"] : ["id", "description", "agent", "dependencies", "wave", "acceptance", "done", "evidence", "remove"];
      for (const task of tasks) {
        if (!task || typeof task !== "object" || Array.isArray(task)) throw Error("tasks: expected task objects");
        for (const key of Object.keys(task)) if (!permitted.includes(key)) throw Error(`task ${task.id ?? "new"}: unknown field ${key}`);
        for (const key of ["id", "text", "description", "agent"]) if (key in task && typeof task[key] !== "string") throw Error(`task ${task.id ?? "new"}.${key}: expected text`);
        for (const key of ["done", "remove"]) if (key in task && typeof task[key] !== "boolean") throw Error(`task ${task.id ?? "new"}.${key}: expected boolean`);
        for (const key of ["evidence", "dependencies", "acceptance"]) if (key in task && (!Array.isArray(task[key]) || task[key].some((v: unknown) => typeof v !== "string"))) throw Error(`task ${task.id ?? "new"}.${key}: expected a list of text`);
        if (task.wave !== undefined && (!Number.isSafeInteger(task.wave) || task.wave < 1)) throw Error(`task ${task.id ?? "new"}.wave: expected positive integer`);
      }
      if (item.kind === "goal") throw Error("Goal has no tasks");
      if (item.kind === "plan") {
        const marks = notes.marks;
        if (!marks) throw Error("Legacy Plan: stable task IDs unavailable");
        for (const update of tasks) {
          const mark = marks.find(m => m.id === update.id);
          if (update.id && !mark) throw Error(`task ${update.id}: not found`);
          if (update.remove) { if (!mark) throw Error("task remove requires id"); if (d.checks?.some((c: any) => c.task === mark.id)) throw Error(`task ${mark.id}: linked check must be revised`); (notes.history ??= []).push({ ...mark }); marks.splice(marks.indexOf(mark), 1); continue; }
          if (!mark) { if (typeof update.text !== "string" || !update.text.trim()) throw Error("new task requires text"); marks.push({ id: `task-${randomUUID()}`, text: update.text, done: update.done ?? false, evidence: update.evidence ?? [], source: "document update" }); continue; }
          if (update.text !== undefined && update.text !== mark.text) { if (!update.text.trim()) throw Error(`task ${mark.id}: empty text`); (notes.history ??= []).push({ ...mark }); mark.text = update.text; mark.done = false; mark.evidence = []; mark.source = "document update"; }
          if (update.done !== undefined) mark.done = update.done;
          if (update.evidence !== undefined) mark.evidence = update.evidence;
        }
        d.taskIds = marks.map(m => m.id); d.tasks = marks.map(m => m.text);
        item.progress = marks.filter(m => m.done).map(m => `[x] ${m.text}`); item.pending = marks.filter(m => !m.done).map(m => `[ ] ${m.text}`);
      } else {
        for (const update of tasks) {
          const i = d.tasks.findIndex((task: any) => task.id === update.id);
          if (update.id && i < 0) throw Error(`task ${update.id}: not found`);
          if (update.remove) { if (i < 0) throw Error("task remove requires id"); d.tasks.splice(i, 1); continue; }
          const { remove, ...values } = update;
          if (i < 0) d.tasks.push({ id: `task-${randomUUID()}`, description: "", agent: "", dependencies: [], acceptance: [], ...values });
          else {
            const old = d.tasks[i];
            const changed = cooperationTaskChanged(old, { ...old, ...values });
            d.tasks[i] = { ...old, ...(changed && { done: false, evidence: [] }), ...values };
          }
        }
      }
    }
    if (scopeChanged && tasks === undefined && notes.marks) {
      item.progress = []; item.pending = notes.marks.map(mark => `[ ] ${mark.text}`);
    }
    for (const [key, value] of Object.entries(changes)) if (key !== "tasks") d[key] = value;
    const definitionChanged = !isDeepStrictEqual(previousDefinition, d);
    const definitionScope = (value: Record<string, any>) => Object.fromEntries(Object.entries(value).filter(([key]) => !["context", "approach", "risks"].includes(key)));
    const definitionScopeChanged = !isDeepStrictEqual(definitionScope(previousDefinition), definitionScope(d));
    const planTasksChanged = item.kind === "plan" && (!isDeepStrictEqual(previousDefinition.tasks, d.tasks) || !isDeepStrictEqual(previousDefinition.taskIds, d.taskIds));
    const taskScope = (values: any[]) => values.map(({ done, evidence, ...task }) => task);
    const otherScopeChanged = item.kind !== "plan" && Object.keys(changes).some(key => !["context", "approach", "risks"].includes(key) && !isDeepStrictEqual(key === "tasks" ? taskScope(previousDefinition.tasks ?? []) : previousDefinition[key], key === "tasks" ? taskScope(d.tasks ?? []) : d[key]));
    if (scopeChanged || planTasksChanged || otherScopeChanged) {
      delete notes.closed; delete notes.archived; notes.results = [];
      if (otherScopeChanged) { item.progress = []; item.pending = ["修订后的工作尚未核实完成"]; }
    }
    if (item.kind === "plan" && notes.marks?.some(mark => !mark.done)) delete notes.closed;
    if (patch.notes?.results !== undefined) notes.results = patch.notes.results;
    if (patch.notes?.closed !== undefined) notes.closed = patch.notes.closed;
    if (item.kind !== "plan" && notes.closed && otherScopeChanged) item.pending = [];
    if (item.kind === "plan" && notes.closed && (!notes.marks?.length || notes.marks.some(mark => !mark.done) || !notes.results?.length)) throw Error("Plan closure requires completed tasks and acceptance evidence");
    if (definitionChanged && (item.kind !== "plan" || definitionScopeChanged)) item.revision++;
    const rendered = renderProjectFile(item);
    let content = before;
    const replace = (pattern: RegExp) => { const block = pattern.exec(rendered)?.[0]; if (block === undefined || !pattern.test(content)) throw Error(`${ref.path}: missing document block`); content = content.replace(pattern, () => block); };
    replace(/^revision: .+$/m);
    if (patch.title !== undefined) replace(/^# [^\r\n]*$/m);
    const section = (name: string) => new RegExp(`^## ${name}\\r?\\n[\\s\\S]*?(?=\\r?\\n\\r?\\n(?:## |<!-- forge:definition:start))`, "m");
    const sectionKeys: Record<string, string> = { goal: "目标", description: "目标", objective: "目标", context: "背景与方案", approach: "背景与方案", risks: "风险", acceptance: "验收", tasks: "任务、角色与依赖", nonGoals: "非目标", requirements: "指定方式与范围", checkPurposes: "检查意图（需重新绑定）" };
    for (const name of new Set(Object.keys(changes).map(key => sectionKeys[key]).filter(Boolean))) replace(section(name));
    replace(/<!-- forge:definition:start -->[\s\S]*?<!-- forge:definition:end -->/);
    replace(/<!-- forge:progress:start -->[\s\S]*?<!-- forge:progress:end -->/);
    if (item.kind === "plan" && notes.marks) content = syncPlanMarks(content, notes.marks);
    const parsed = decodeProjectFile(content, item.kind);
    if (!isDeepStrictEqual(parsed.definition, publicProjectFile(item).definition)) throw Error(`${ref.path}: definition failed round-trip; original unchanged`);
    return { ...commit(root, index, ref, item, content, before), previousDigest: ref.digest, dispatched: false };
  });
}

export function archiveProjectDocuments(root: string, index: ProjectFileIndexStore | undefined, refs: WorkRef[]) {
  if (!Array.isArray(refs) || !refs.length) throw Error("archive requires explicit [{path,digest}] from query");
  return refs.map(ref => {
    try {
      const first = original(root, ref);
      if (first.kind === "plan") return archivePlans(root, index, [ref])[0];
      if (first.kind === "dynamic" || first.kind === "template") throw Error("Dynamic programs and templates use dedicated operations");
      return withProjectWriter(root, first, () => {
        const item = original(root, ref), before = readWorkflowFile(root, ref.path);
        if (before === undefined || workflowDigestText(before) !== ref.digest) throw Error(`${ref.path}: stale snapshot; compare and retry`);
        if (fileStatus(item) === "archived") return { path: ref.path, status: "archived", unchanged: true };
        if (fileStatus(item) !== "completed") throw Error("not completed; preserve original until work is complete");
        const prior = index?.get(item.kind, item.id);
        if (prior && ((prior.relative !== ref.path && readWorkflowFile(root, prior.relative) !== undefined) || prior.content !== before)) throw Error("index mismatch; review original before archiving");
        item.notes ??= {}; item.notes.archived = true;
        const rendered = renderProjectFile(item), block = /<!-- forge:progress:start -->[\s\S]*?<!-- forge:progress:end -->/;
        const replacement = block.exec(rendered)?.[0];
        if (!replacement || !block.test(before)) throw Error("missing progress markers");
        return commit(root, index, ref, item, before.replace(block, () => replacement), before);
      });
    } catch (error) { return { path: ref?.path, error: String(error) }; }
  });
}

export function archivePlans(root: string, index: ProjectFileIndexStore | undefined, refs: WorkRef[]) {
  if (!Array.isArray(refs) || !refs.length) throw Error("archive requires explicit [{path,digest}] from query");
  return refs.map(ref => {
    try {
      const text = readWorkflowFile(root, ref.path);
      if (text === undefined) throw Error("Plan missing or damaged; restore before retry");
      const first = decodeProjectFile(text, "plan");
      return withProjectWriter(root, first, () => {
        const before = readWorkflowFile(root, ref.path)!;
        const current = decodeProjectFile(before, "plan");
        if (fileStatus(current) === "archived") return { path: ref.path, status: "archived", unchanged: true };
        const item = original(root, ref);
        if (item.id !== first.id || workflowDigestText(before) !== ref.digest) throw Error("changed; reread before retry");
        if (fileStatus(item) !== "completed") throw Error("not closed: check remaining tasks and acceptance evidence");
        const prior = index?.get("plan", item.id);
        if (prior && ((prior.relative !== ref.path && readWorkflowFile(root, prior.relative) !== undefined) || prior.content !== before)) throw Error("index mismatch; review original before archiving");
        item.notes!.archived = true;
        const content = before.replace(/(<!-- forge:progress:start -->[\s\S]*?## 工作记录（不授予执行权）[\s\S]*?)(停点：)/, "$1归档状态：已归档\n\n$2").replace(/<!-- forge:notes:start -->[\s\S]*?<!-- forge:notes:end -->/, () =>
          `<!-- forge:notes:start -->
${JSON.stringify(item.notes, null, 2)}
<!-- forge:notes:end -->`);
        return commit(root, index, ref, item, content, before);
      });
    } catch (error) { return { path: ref?.path, error: String(error) }; }
  });
}

export type OriginalPatch = WorkRef & { remove?: boolean; suggestion?: string; stopPoint?: string; task?: string; done?: boolean; evidence?: string; text?: string; add?: string[]; check?: string; reason?: string; changes?: Array<{ id: string; done: boolean }> };
const single = (value: string) => {
  if (typeof value !== "string" || !value.trim() || /[\r\n]|<!--/.test(value)) throw Error("Expected a nonempty single line without markers");
  return value.trim();
};

/** Patch only the selected machine blocks; unrelated prose, heading order and examples stay byte-for-byte. */
export function patchOriginal(root: string, index: ProjectFileIndexStore | undefined, request: OriginalPatch, reindex = false) {
  const initialText = readWorkflowFile(root, request.path);
  if (!initialText || workflowDigestText(initialText) !== request.digest) throw Error(`${request.path}: missing or changed; reread and compare before continuing`);
  const kind = projectFileKind(request.path) ?? /^---\r?\nforge-format: 1\r?\ntype: (plan|goal|crew|swarm)\r?\n/.exec(initialText)?.[1];
  if (!kind) throw Error("Unrecognized project document");
  const initial = decodeProjectFile(initialText, kind as ProjectFile["kind"]);
  return withProjectWriter(root, initial, () => {
    const item = original(root, request), before = readWorkflowFile(root, request.path);
    if (initial.kind !== item.kind || item.id !== initial.id) throw Error(`${request.path}: identity changed; reread`);
    if (!before || workflowDigestText(before) !== request.digest || initial.id !== item.id) throw Error(`${request.path}: stale snapshot; compare and retry`);
    const prior = index?.get(item.kind, item.id);
    if (prior && prior.relative !== request.path && readWorkflowFile(root, prior.relative) !== undefined) throw Error(`Index path ${prior.relative} differs; resolve paths first`);
    if (reindex) {
      if (prior) {
        const previous = decodeProjectFile(prior.content, item.kind);
        if (previous.id !== item.id || (typeof previous.revision === "number" && typeof item.revision === "number" && previous.revision > item.revision))
          throw Error(`${request.path}: incompatible index; restore the selected identity and revision`);
      }
      if (item.kind === "dynamic" || item.kind === "template") throw Error("Retry the exact program/template revision through its dedicated save operation");
      return commit(root, index, request, item, before, before);
    }
    if (item.kind !== "plan" || !item.notes?.marks || item.notes.archived) throw Error("Select an active Plan with stable task records");
    if (Object.keys(request).some(k => !["path", "digest", "remove", "suggestion", "task", "stopPoint", "text", "done", "evidence", "add", "check", "reason", "changes"].includes(k))) throw Error("Unknown patch field; progress cannot grant authority or close work");
    const notes = item.notes, marks = item.notes.marks, d = item.definition as any;
    if (prior) {
      const previous = decodeProjectFile(prior.content, "plan");
      for (const mark of previous.notes?.marks ?? []) if (!marks.some(m => m.id === mark.id))
        throw Error(`${request.path}: missing task ${mark.id}; progress not saved, restore task or review changed scope`);
      if (previous.id !== item.id || Number(previous.revision) > Number(item.revision)) throw Error(`${request.path}: stale Plan identity/revision; restore original`);
    }
    if (request.changes !== undefined) {
      if (!Array.isArray(request.changes) || !request.changes.length || Object.keys(request).some(k => !["path", "digest", "changes"].includes(k)) ||
          request.changes.some(c => !c || typeof c.id !== "string" || typeof c.done !== "boolean" || Object.keys(c).some(k => !["id", "done"].includes(k))) ||
          new Set(request.changes.map(c => c.id)).size !== request.changes.length || request.changes.some(c => !marks.some(m => m.id === c.id)))
        throw Error("Invalid progress batch; original unchanged");
    }
    const mark = marks.find(m => m.id === request.task);
    if (!mark && (request.task !== undefined || request.done !== undefined || request.evidence !== undefined || request.text !== undefined))
      throw Error(`Task ${request.task} missing; select an exact task id from query detail`);
    const changed: string[] = [];
    if (request.remove !== undefined && (request.remove !== true || !mark || request.text !== undefined || request.check !== undefined || (marks.length === 1 && !request.add)))
      throw Error("Remove one exact task, retaining at least one task; revise checks separately");
    const semantic = request.remove || request.text !== undefined || request.add !== undefined || request.check !== undefined;
    if (request.suggestion !== undefined) {
      if (semantic || request.done !== undefined || request.evidence !== undefined) throw Error("A suggestion cannot change active requirements or results");
      (notes.revisions ??= []).push(`Candidate only · ${mark?.id ?? item.id}: ${single(request.suggestion)}`);
      changed.push("suggestion");
    }
    if (semantic && (request.done !== undefined || request.evidence !== undefined)) throw Error("Review new requirements before recording progress");
    if (request.stopPoint !== undefined) { notes.stopPoint = single(request.stopPoint); changed.push("stopPoint"); }
    if (request.changes) for (const change of request.changes) {
      const target = marks.find(m => m.id === change.id)!;
      target.done = change.done; target.source = "document update"; changed.push(target.id);
      if (!target.done) delete notes.closed;
    }
    if (request.done !== undefined && mark) {
      if (typeof request.done !== "boolean") throw Error("done must be boolean");
      mark.done = request.done; mark.source = "document update"; changed.push(mark.id);
      if (!mark.done) delete notes.closed;
    }
    if (request.evidence !== undefined && mark) {
      const evidence = single(request.evidence);
      if (!mark.evidence.includes(evidence)) mark.evidence.push(evidence);
      changed.push(`${mark.id}:evidence`);
    }
    if (semantic) {
      if (typeof item.revision !== "number") throw Error("Unknown Plan revision; review before editing");
      (notes.revisions ??= []).push(`${item.revision} → ${item.revision + 1}: ${single(request.reason ?? "Plan revision")} · ${JSON.stringify(d)}`);
      if (notes.results?.length) notes.revisions.push(`Prior checks: ${notes.results.join("; ")}`);
      notes.results = []; delete notes.closed;
      notes.revisions.push(`Affected: ${mark?.id ?? item.id} · ${JSON.stringify({ text: request.text, remove: request.remove, add: request.add, check: request.check })} · source ${request.digest}`);
      item.revision++;
      if (request.remove && mark) {
        if (d.checks?.some((c: any) => c.task === mark.id)) throw Error("Revise the linked check before removing this task");
        (notes.history ??= []).push({ ...mark });
        marks.splice(marks.indexOf(mark), 1);
        changed.push(`removed:${mark.id}`);
      }
      if (request.text !== undefined && mark) {
        (notes.history ??= []).push({ ...mark });
        mark.text = single(request.text); mark.done = false; mark.evidence = []; mark.source = "revision";
        changed.push(mark.id);
      }
      if (request.add !== undefined) {
        if (!Array.isArray(request.add) || !request.add.length) throw Error("add requires a nonempty task list");
        for (const text of request.add) {
          const id = `task-${randomUUID()}`;
          marks.push({ id, text: single(text), done: false, source: "revision", evidence: [] }); changed.push(id);
        }
      }
      if (request.check !== undefined) {
        const purpose = single(request.check);
        d.checkPurposes.push(purpose); changed.push("checkPurposes");
        (d.checks ??= []).push({ purpose, rebind: true, ...(mark && { task: mark.id }) });
      }
    }
    if (!changed.length) throw Error("Specify a patch field");
    d.taskIds = marks.map(m => m.id); d.tasks = marks.map(m => m.text);
    item.progress = marks.filter(m => m.done).map(m => `[x] ${m.text}`);
    item.pending = marks.filter(m => !m.done).map(m => `[ ] ${m.text}`);
    notes.originalEdit = request.digest;
    const rendered = renderProjectFile(item);
    let content = before;
    const replace = (pattern: RegExp) => {
      const value = pattern.exec(rendered)?.[0];
      if (!value || !pattern.test(content)) throw Error(`${request.path}: missing block ${pattern}; restore markers`);
      content = content.replace(pattern, () => value);
    };
    // A hand edit can change the decoded agreement even on a notes-only patch.
    // Persist its new baseline and invalidated checkboxes together, exactly once.
    replace(/<!-- forge:definition:start -->[\s\S]*?<!-- forge:definition:end -->/);
    if (semantic) {
      replace(/^revision: .+$/m);
      if (request.check) replace(/^## 检查意图（需重新绑定）\r?\n[\s\S]*?(?=\r?\n\r?\n## )/m);
    }
    if (request.remove || request.text !== undefined || request.add) replace(/^## 任务、角色与依赖\r?\n[\s\S]*?(?=\r?\n\r?\n(?:## |<!-- forge:definition:start))/m);
    replace(/<!-- forge:progress:start -->[\s\S]*?<!-- forge:progress:end -->/);
    content = syncPlanMarks(content, marks);
    const saved = decodeProjectFile(content, "plan"), expected = publicProjectFile(item);
    if (!isDeepStrictEqual(saved.definition, expected.definition) || !isDeepStrictEqual(saved.notes, expected.notes))
      throw Error(`${request.path}: patch failed round-trip verification; original unchanged`);
    return { ...commit(root, index, request, item, content, before), changed, previousDigest: request.digest, ...(semantic && { approval: "review revised source before execution", reason: request.reason }), dispatched: false };
  });
}

/** Compare only the committed scope of this run, never another selected or same-name Plan. */
export function verifyOriginalScope(root: string, index: ProjectFileIndexStore, expected: ProjectFile, options: { readOnly?: boolean } = {}): string | undefined {
  const pinned = index.get("plan", expected.id);
  if (!pinned) return; // Legacy workflows may have no project mirror.
  const rows = listProjectWorkflowFiles(root, "plan");
  if (!rows.some(row => row.path === pinned.relative)) {
    const text = readWorkflowFile(root, pinned.relative);
    if (text !== undefined) {
      try { rows.push({ path: pinned.relative, digest: workflowDigestText(text), item: decodeProjectFile(text, "plan") }); }
      catch (error) { rows.push({ path: pinned.relative, error: String(error) }); }
    }
  }
  const matches = rows.filter(r => r.item?.kind === "plan" && r.item.id === expected.id);
  const row = matches.length === 1 ? matches[0] : undefined;
  const fail = (why: string) => Error(`${pinned.relative}: ${why}; Plan acceptance and Goal completion unchanged. Restore the original scope or explicitly revise it.`);
  if (!row?.item || (row.path !== pinned.relative && readWorkflowFile(root, pinned.relative) !== undefined))
    throw fail("missing or ambiguous Plan");
  const followMove = () => {
    if (row.path === pinned.relative || options.readOnly) return;
    withProjectWriter(root, row.item!, () => {
      const current = index.get("plan", expected.id);
      const content = readWorkflowFile(root, row.path);
      if (!current || current.relative !== pinned.relative || current.content !== pinned.content || content === undefined || workflowDigestText(content) !== row.digest || readWorkflowFile(root, pinned.relative) !== undefined)
        throw fail("moved Plan or index changed; reread and resolve");
      const identities = listProjectWorkflowFiles(root, "plan").filter(r => r.item?.id === expected.id);
      if (identities.length !== 1 || identities[0].path !== row.path) throw fail("missing or ambiguous Plan");
      index.put("plan", expected.id, { ...pinned, relative: row.path, content });
    });
  };
  const wanted = publicProjectFile(expected), actual = row.item;
  const marks = actual.notes?.marks;
  if (!marks && !(actual.definition as any).taskIds) {
    if (!isDeepStrictEqual((actual.definition as any).tasks, (wanted.definition as any).tasks)) throw fail("legacy task list changed");
    followMove();
    return row.path;
  }
  for (const mark of wanted.notes?.marks ?? []) {
    const found = marks?.find(current => current.id === mark.id);
    if (!found || found.text !== mark.text) throw fail(`missing or changed task ${mark.id}`);
  }
  const scope = (file: ProjectFile) => {
    const { tasks, taskIds, context, approach, risks, ...other } = file.definition as any;
    return other;
  };
  if (marks?.length !== wanted.notes?.marks?.length || !isDeepStrictEqual(scope(actual), scope(wanted))) throw fail("requirements/checks or task set changed");
  followMove();
  return row.path;
}
