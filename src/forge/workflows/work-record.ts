import { createHash } from "node:crypto";
import { bindWorkflowSourceSnapshot } from "./basis-adapter.js";
import { listProjectWorkflowFiles } from "./project-workflow-files.js";

import type { WorkRecord, WorkReference } from "./work-record-types.js";
export type { WorkRecord, WorkReference } from "./work-record-types.js";

/** References describe the work. They are neither approval nor a transferable session basis. */
export function resolveWorkRecord(root: string, tasks: readonly { id: string }[], record: WorkRecord): WorkRecord {
  const plans = record.sources?.some(ref => ref.kind === "plan") ? listProjectWorkflowFiles(root) : [];
  const sources = record.sources?.map(({ kind, id, task, entry, revision, digest }) => {
    if (!id || (task && !tasks.some(t => t.id === task))) throw new Error(`Unknown work source or task: ${id}/${task}`);
    let version: number | string, hash: string;
    if (kind === "plan") {
      const matches = plans.filter(p => p.item?.kind === "plan" && p.item.id === id);
      const plan = matches[0]?.item;
      const ids = (plan?.definition as { taskIds?: string[] })?.taskIds;
      if (matches.length !== 1 || !plan || (entry && !ids?.includes(entry))) throw new Error(`Missing or ambiguous Plan reference: ${id}/${entry ?? ""}`);
      version = plan.revision;
      hash = createHash("sha256").update(JSON.stringify(plan.definition)).digest("hex");
    } else {
      if (entry || (kind !== "file" && kind !== "openspec")) throw new Error(`Invalid source: ${id}`);
      const basis = bindWorkflowSourceSnapshot({ kind, project: root, trustedProject: root, path: id, changeId: id });
      hash = basis.digest;
      version = `sha256:${hash}`;
    }
    if ((revision !== undefined && revision !== version) || (digest !== undefined && digest !== hash)) throw new Error(`Source ${id} changed; review current version`);
    return { kind, id, task, entry, revision: version, digest: hash };
  });
  const { agreement, tentative, feedback, reason, stopPoint } = record;
  return { agreement, tentative, feedback, reason, stopPoint, sources };
}
