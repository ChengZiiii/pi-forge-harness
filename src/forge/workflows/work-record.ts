import { createHash } from "node:crypto";
import { bindWorkflowSourceSnapshot } from "./basis-adapter.js";
import { listProjectWorkflowFiles } from "./project-workflow-files.js";

import type { WorkRecord, WorkReference } from "./work-record-types.js";
export type { WorkRecord, WorkReference } from "./work-record-types.js";

/** References describe the work. They are neither approval nor a transferable session basis. */
export function resolveWorkRecord(root: string, tasks: readonly { id: string }[], record: WorkRecord): WorkRecord {
  const resolve = sourceResolver(root, record.sources ?? []);
  const sources = record.sources?.map(ref => {
    const { id, task } = ref;
    if (!id || (task && !tasks.some(t => t.id === task))) throw new Error(`Unknown work source or task: ${id}/${task}`);
    return resolve(ref);
  });
  const { agreement, tentative, feedback, reason, stopPoint } = record;
  return { agreement, tentative, feedback, reason, stopPoint, sources };
}

/** Drafts may retain unresolved references. Pin the rest independently, never refresh an omitted patch. */
export function bindDocumentSources(root: string, work?: WorkRecord) {
  if (!work?.sources?.length) return;
  const resolve = sourceResolver(root, work.sources);
  const issues: string[] = [];
  work.sources = work.sources.map(ref => {
    try { return resolve(ref, true); }
    catch (error) {
      issues.push(`${ref.kind} ${ref.id}: ${String(error)}; not bound, review and update sources before use`);
      return ref;
    }
  });
  return issues.length ? issues : undefined;
}

/** Inspect each saved binding without converting unresolved references to current versions. */
export function documentSourceIssues(root: string, refs: WorkReference[]) {
  const resolve = sourceResolver(root, refs);
  const issues: string[] = [];
  for (const ref of refs) {
    try {
      resolve(ref);
      if (!ref.digest || ref.revision === undefined) issues.push(`${ref.id}: reference not pinned; review and update sources before use`);
    } catch (error) { issues.push(`${ref.id}: ${String(error)}; source not confirmed; reread and rebind before execution`); }
  }
  return issues;
}

function sourceResolver(root: string, refs: WorkReference[]) {
  const plans = refs.some(ref => ref.kind === "plan") ? listProjectWorkflowFiles(root, "plan") : [];
  return ({ kind, id, task, entry, revision, digest }: WorkReference, acceptFileDigest = false): WorkReference => {
    let version: number | string, hash: string;
    if (kind === "plan") {
      const matches = plans.filter(p => p.item?.kind === "plan" && p.item.id === id);
      const plan = matches[0]?.item;
      const ids = (plan?.definition as { taskIds?: string[] })?.taskIds;
      if (matches.length !== 1 || !plan || (entry && !ids?.includes(entry))) throw new Error(`Missing or ambiguous Plan reference: ${id}/${entry ?? ""}`);
      version = plan.revision;
      hash = createHash("sha256").update(JSON.stringify(plan.definition)).digest("hex");
      // workflow_show identifies the file bytes. Saved references pin definition scope instead.
      if (acceptFileDigest && digest === matches[0].digest) digest = hash;
    } else {
      if (entry || (kind !== "file" && kind !== "openspec")) throw new Error(`Invalid source: ${id}`);
      const basis = bindWorkflowSourceSnapshot({ kind, project: root, trustedProject: root, path: id, changeId: id });
      hash = basis.digest;
      version = `sha256:${hash}`;
    }
    if ((revision !== undefined && revision !== version) || (digest !== undefined && digest !== hash)) throw new Error(`Source ${id} changed; review current version`);
    return { kind, id, task, entry, revision: version, digest: hash };
  };
}
