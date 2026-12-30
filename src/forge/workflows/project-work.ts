import { randomUUID } from "node:crypto";
import type { ForgeLedger } from "../ledger.js";
import { isDeepStrictEqual } from "node:util";
import { syncPlanMarks, workNotesDigest, listProjectWorkflowFiles, publicProjectFile, portableProjectDefinition, decodeProjectFile, withProjectWriter, renderProjectFile, type ProjectFile, type ProjectFileIndexStore } from "./project-workflow-files.ts";
import { readWorkflowFile, atomicWorkflowFile, workflowDigestText } from "./workflow-files.ts";

export type ProjectQuery = { search?: string; status?: "open" | "completed" | "archived" | "all"; kind?: string; path?: string; offset?: number; limit?: number; detail?: boolean };
export type WorkRef = { path: string; digest: string };
export function fileStatus(item: ProjectFile) {
  if (item.kind === "plan") {
    if (item.notes?.closed && item.notes.results?.length && item.notes.marks?.length && item.notes.marks.every(m => m.done)) return item.notes.archived ? "archived" : "completed";
    return "open";
  }
  if ((item.kind === "crew" || item.kind === "swarm") && item.notes && !item.notes.closed) return "open";
  return item.progress?.length && !item.pending?.length ? "completed" : "open";
}

function historical(ledger: ForgeLedger, root: string) {
  const records: Array<{ item?: ProjectFile; relation?: string; error?: string; notesDigest?: string }> = (["plan", "goal", "dynamic"] as const).flatMap(kind => ledger.projectViewRecords(root, kind));
  let cursor: string | undefined;
  do {
    const page = ledger.listProjectDefinitions(root, cursor, 100);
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
export function queryProject(root: string, ledger: ForgeLedger, query: ProjectQuery = {}, fullView = false) {
  const { search = "", offset = 0, limit = 25, status = "open" } = query;
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100 || typeof search !== "string" ||
      !["all", "completed", "open", "archived"].includes(status)) throw Error("Use offset >= 0, limit 1..100 and status open/completed/archived/all");
  const files = listProjectWorkflowFiles(root), history = historical(ledger, root), index = ledger.workflowFileIndex(root);
  const issues: { path?: string; error: string }[] = [];
  const rows = [];
  for (const { path, digest, item: raw, error } of files) {
    if (!raw) { issues.push({ path, error: `${error}; unavailable for dependent work; repair and reread` }); continue; }
    const item = publicProjectFile(raw), { id, kind, title, revision } = item;
    const matches = history.filter(h => h.item?.kind === kind && h.item.id === id);
    const previous = index.get(kind, id);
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
    rows.push({ id, kind, title, revision, path, digest, status: fileStatus(item), records, stopPoint: item.notes?.stopPoint, pending: item.pending?.length, ...(query.detail && { item }) });
  }
  for (const h of history) {
    if (!h.item) { issues.push({ error: `Unreadable ledger record ${h.error}` }); continue; }
    const item = publicProjectFile(h.item), { kind, id, title, revision } = item;
    if (files.some(f => f.item?.kind === kind && f.item.id === id)) continue;
    issues.push({ error: `${kind} ${id}: ledger only; locate or restore original` });
    rows.push({ id, kind, title, revision, status: fileStatus(item), path: undefined, digest: undefined, ...(query.detail && { item }) });
  }
  const found = rows.filter(row => (!query.kind || query.kind === row.kind) && (!query.path || query.path === row.path) &&
    (status === "all" || row.status === status) && `${row.title} ${row.path ?? ""} ${row.id}`.toLowerCase().includes(search.toLowerCase()));
  return { items: fullView ? found : found.slice(offset, offset + limit), total: found.length, issues, nextOffset: !fullView && offset + limit < found.length ? offset + limit : undefined };
}

export function original(root: string, ref: WorkRef) {
  const files = listProjectWorkflowFiles(root);
  const row = files.find(f => f.path === ref.path);
  if (!row?.item || row.digest !== ref.digest) throw Error(`${ref.path}: ${row?.error ?? "missing or changed"}; reread and compare before continuing`);
  const item = row.item;
  if (item.kind === "plan" && item.notes?.marks && !item.notes.marks.length) throw Error(`${ref.path}: missing tasks; restore scope`);
  if (files.some(f => f !== row && f.item?.kind === item.kind && f.item.id === item.id)) throw Error(`${ref.path}: duplicate identity; resolve paths`);
  return item;
}

function commit(root: string, index: ProjectFileIndexStore, ref: WorkRef, item: ProjectFile, content: string, before: string) {
  const parsed = decodeProjectFile(content, item.kind);
  if (parsed.id !== item.id || parsed.revision !== item.revision) throw Error(`${ref.path}: identity changed; restore original`);
  atomicWorkflowFile(root, ref.path, content, before);
  try { index.put(item.kind, item.id, { relative: ref.path, content }); }
  catch { throw Error(`${ref.path}: file saved, index failed; query and reindex this digest without repeating work: ${workflowDigestText(content)}`); }
  return { path: ref.path, digest: workflowDigestText(content), revision: parsed.revision, status: fileStatus(parsed) };
}

export function archivePlans(root: string, index: ProjectFileIndexStore, refs: WorkRef[]) {
  if (!Array.isArray(refs) || !refs.length) throw Error("archive requires explicit [{path,digest}] from query");
  return refs.map(ref => {
    try {
      const first = listProjectWorkflowFiles(root).find(f => f.path === ref.path)?.item;
      if (!first || first.kind !== "plan") throw Error("Plan missing or damaged; restore before retry");
      return withProjectWriter(root, first, () => {
        const before = readWorkflowFile(root, ref.path)!;
        const current = decodeProjectFile(before, "plan");
        if (fileStatus(current) === "archived") return { path: ref.path, status: "archived", unchanged: true };
        const item = original(root, ref);
        if (item.id !== first.id || workflowDigestText(before) !== ref.digest) throw Error("changed; reread before retry");
        if (fileStatus(item) !== "completed") throw Error("not closed: check remaining tasks and acceptance evidence");
        const prior = index.get("plan", item.id);
        if (prior && (prior.relative !== ref.path || prior.content !== before)) throw Error("index mismatch; review original before archiving");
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
export function patchOriginal(root: string, index: ProjectFileIndexStore, request: OriginalPatch, reindex = false) {
  const initial = original(root, request);
  return withProjectWriter(root, initial, () => {
    const item = original(root, request), before = readWorkflowFile(root, request.path);
    if (initial.kind !== item.kind || item.id !== initial.id) throw Error(`${request.path}: identity changed; reread`);
    if (!before || workflowDigestText(before) !== request.digest || initial.id !== item.id) throw Error(`${request.path}: stale snapshot; compare and retry`);
    const prior = index.get(item.kind, item.id);
    if (prior && prior.relative !== request.path) throw Error(`Index path ${prior.relative} differs; resolve paths first`);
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
export function verifyOriginalScope(root: string, index: ProjectFileIndexStore, expected: ProjectFile) {
  const pinned = index.get("plan", expected.id);
  if (!pinned) return; // Legacy workflows may have no project mirror.
  const rows = listProjectWorkflowFiles(root);
  const row = rows.find(entry => entry.path === pinned.relative);
  const fail = (why: string) => Error(`${pinned.relative}: ${why}; Plan acceptance and Goal completion unchanged. Restore the original scope or explicitly revise it.`);
  if (!row?.item || row.item.id !== expected.id || rows.filter(r => r.item?.kind === "plan" && r.item.id === expected.id).length !== 1)
    throw fail(row?.error ?? "missing or ambiguous Plan");
  const wanted = publicProjectFile(expected), actual = row.item;
  const marks = actual.notes?.marks;
  if (!marks && !(actual.definition as any).taskIds) {
    if (!isDeepStrictEqual((actual.definition as any).tasks, (wanted.definition as any).tasks)) throw fail("legacy task list changed");
    return;
  }
  for (const mark of wanted.notes?.marks ?? []) {
    const found = marks?.find(current => current.id === mark.id);
    if (!found || found.text !== mark.text || found.done !== mark.done) throw fail(`missing or changed task ${mark.id}`);
  }
  const scope = (file: ProjectFile) => {
    const { tasks, taskIds, context, approach, risks, ...other } = file.definition as any;
    return other;
  };
  if (marks?.length !== wanted.notes?.marks?.length || !isDeepStrictEqual(scope(actual), scope(wanted))) throw fail("requirements/checks or task set changed");
}
