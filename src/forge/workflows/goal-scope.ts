import { isDeepStrictEqual } from "node:util";
import type { ForgeLedger } from "../ledger.js";
import { listProjectWorkflowFiles, publicProjectFile, type ProjectFile } from "./project-workflow-files.js";
import { fileStatus } from "./project-work.js";
import type { GoalState, GoalSelection, GoalScope } from "./workflow-types.js";
import { goalAuthorized, goalDigest } from "./workflow-state.js";

export type { GoalSelection, GoalScope } from "./workflow-types.js";

function terms(item: ProjectFile) {
  const { context, approach, risks, ...scope } = item.definition as Record<string, unknown>;
  return scope;
}

export function freezeScope(root: string, selections: GoalSelection[], version = 1): GoalScope {
  if (!Array.isArray(selections) || !selections.length) throw Error("Select Plan paths, digests and stop conditions");
  const files = listProjectWorkflowFiles(root), seen = new Set<string>();
  const plans = selections.map(({ path, digest, stop }) => {
    const row = files.find(r => r.path === path), item = row?.item;
    if (!digest || row?.digest !== digest || item?.kind !== "plan" || !item.notes?.marks?.length ||
        !["accepted", "checked"].includes(stop) || seen.has(path) ||
        files.filter(r => r.item?.kind === "plan" && r.item.id === item.id).length !== 1)
      throw Error(path + ": missing, stale or duplicate Plan or invalid condition; reread originals");
    seen.add(path);
    return { path, digest, stop, id: item.id, terms: terms(item) };
  });
  return { version, plans };
}

// Progress and archive metadata can change. A document cannot mint acceptance.
export function inspectScope(root: string, ledger: ForgeLedger, scope: GoalScope) {
  const files = listProjectWorkflowFiles(root), records = ledger.projectViewRecords(root, "plan");
  const failures: string[] = [], evidence: string[] = [], progress: string[] = [];
  for (const plan of scope.plans) {
    const row = files.find(f => f.path === plan.path), item = row?.item;
    const label = plan.path + " (" + plan.stop + "): ";
    if (!item || item.kind !== "plan" || item.id !== plan.id || !item.notes?.marks?.length ||
        files.filter(f => f.item?.kind === "plan" && f.item.id === plan.id).length !== 1) {
      failures.push(label + (row?.error ?? "missing, replaced or duplicate identity") + "; restore original"); continue;
    }
    const actual = terms(item);
    const changes = [...new Set([...Object.keys(plan.terms), ...Object.keys(actual)])].filter(k => !isDeepStrictEqual(plan.terms[k], actual[k]));
    if (changes.length) {
      failures.push(label + changes.map(k => k + ": " + JSON.stringify(plan.terms[k]) + " → " + JSON.stringify(actual[k])).join("; ") + "; restore or revise Goal"); continue;
    }
    const missing = item.notes.marks.filter(m => !m.done).map(m => m.id);
    progress.push(label + (item.notes.marks.length - missing.length) + "/" + item.notes.marks.length);
    if (missing.length) { failures.push(label + "unchecked " + missing.join(", ")); continue; }
    if (plan.stop === "checked") { evidence.push(label + "all checked (not acceptance)"); continue; }
    const verified = records.some(({ item: source }) => source?.id === plan.id && source.revision === item.revision &&
      fileStatus(source) !== "open" && isDeepStrictEqual(terms(publicProjectFile(source)), actual) &&
      isDeepStrictEqual(publicProjectFile(source).notes?.results, item.notes?.results));
    if (!verified || fileStatus(item) === "open") failures.push(label + "verified Plan acceptance missing, stale or failed");
    else evidence.push(label + item.notes.results!.join("; "));
  }
  return { failures, evidence, progress };
}

export function reviseScope(goal: GoalState, next: GoalScope, reason: string) {
  if (!goal.scope || !goalAuthorized(goal) || goal.completed || goal.activity || goal.activeSince !== undefined || goal.completionRequested ||
      !reason?.trim() || next.version !== goal.scope.version + 1) throw Error("Current scoped Goal, settled activity, version and reason required");
  (goal.scopeHistory ??= []).push({ scope: goal.scope, reason, failures: goal.completionFailures });
  goal.scope = next;
  goal.authorization = goalDigest(goal);
  if (!goal.supervisionPaused) delete goal.completionFailures;
  delete goal.scopeObservation;
}
