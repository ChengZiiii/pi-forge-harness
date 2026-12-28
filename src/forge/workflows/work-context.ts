import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { WorkflowState } from "./workflow-types.js";
import type { WorkflowBasis } from "./launch-control.js";
import { createHash } from "node:crypto";
import { listProjectWorkflowFiles, type ProjectFile } from "./project-workflow-files.js";
import { approvalDigest } from "../plan-policy.js";
import { parsePlanLoose } from "./plan-file.js";
import { sessionSource } from "./session-source.js";

const practice = {
  plan: "Keep task IDs and evidence; progress is not acceptance.",
  crew: "Review this wave’s feedback before deciding the next wave.",
  swarm: "Refill ready independent tasks without waiting for unrelated slow work.",
  dynamic: "Check the approved program and pending request before filling or revising.",
};
type Kind = keyof typeof practice;
export function guidance(pi: ExtensionAPI, ctx: ExtensionContext, kind: Kind) {
  const skill = kind === "dynamic" ? "dynamic-workflow" : `forge-${kind}`;
  const tool = kind === "plan" ? "plan_write" : kind === "dynamic" ? "dynamic_prepare" : `${kind}_begin`;
  const expected = fileURLToPath(new URL(`../../../skills/${skill}/SKILL.md`, import.meta.url));
  let available = false, tools: string[] = [];
  try {
    tools = pi.getActiveTools();
    const matches = pi.getCommands().filter(c => c.name.toLowerCase() === `skill:${skill}`);
    const path = matches[0]?.sourceInfo.path;
    available = !!path && matches.length === 1 && matches[0]?.source === "skill" && resolve(path) === resolve(expected) &&
      tools.some(t => t === "read" || t === "bash") && ctx.getSystemPrompt().includes(`<location>${path}</location>`);
  } catch { /* Partial host: no promise of discovery. */ }
  const capability = tools.includes(tool) ? "" : ` ${tool} not active; ${tools.includes("tool_search") ? "discover if permitted" : "check current capabilities"}. Explain gaps; never substitute silently.`;
  return `${kind}: ${practice[kind]} ${available ? `Details on demand: ${skill}` : `Guide unavailable or unverified: ${skill}`}.${capability}`;
}

function shorten(value: unknown, limit = 360) {
  const text = typeof value === "string" ? value : JSON.stringify(value) ?? "";
  return text.length <= limit ? text : text.slice(0, limit) + "…[omitted; consult reference]";
}

type Lookup = (object: string) => WorkflowState;
export function scopedRequirements(state: WorkflowState, ctx: ExtensionContext, task?: string, lookup?: Lookup) {
  const basis = (state as WorkflowState & { sourceReceipt?: { basis: WorkflowBasis } }).sourceReceipt?.basis;
  let explicit = "";
  if (basis?.kind === "session") {
    try { explicit = `User message ${basis.messageId}: ${shorten(sessionSource(ctx, basis).content, 640)}`; }
    catch { explicit = "User source unavailable or changed; rebind before acting."; }
  }
  const planDoc = state.plan && parsePlanLoose(state.plan);
  const planSummary = planDoc ? `${shorten(planDoc.goal, 160)}; requirements: ${shorten(planDoc.sections.get("Requirements"))}; checks: ${shorten(planDoc.acceptance)}; next: ${shorten(planDoc.tasks.find(t => !t.done))}; ${shorten(state.plan, 180)}` : shorten(state.plan, 480);
  const work = state.workRecord;
  const refs = work?.sources?.filter(r => !task || !r.task || r.task === task);
  const plans = refs?.filter(r => r.kind === "plan") ?? [];
  const details: string[] = [];
  if (!task) for (const plan of state.mappedPlans ?? []) {
    const links = plan.links.map(link => {
      const target = state.swarm?.tasks.find(t => t.id === link.task);
      const status = !target ? "unassigned" : target.intervention?.action === "cancel" ? "cancel requested" : target.state;
      return `${link.task} → #${link.entry} (${status})`;
    });
    details.push(`Mapped Plan ${plan.objectId} v${plan.revision}: ${links.join(", ")}; no evidence transfer across task IDs`);
    if (!lookup) continue;
    try {
      const current = lookup(plan.objectId);
      const doc = current.plan && parsePlanLoose(current.plan);
      if (!doc || current.session !== state.session || current.object !== plan.objectId || current.revision !== plan.revision || approvalDigest(current) !== plan.digest) {
        details.push(`${plan.objectId}: scope changed; review before acting`);
        continue;
      }
      details.push(`Requirements: ${shorten(doc.sections.get("Requirements"), 200)}; mapped tasks: ${shorten(doc.tasks.filter(t => plan.links.some(l => l.entry === t.n)), 300)}; checks: ${shorten(doc.acceptance, 200)}`);
    } catch { details.push(`${plan.objectId}: scope unavailable; review before acting`); }
  }
  if (plans.length) {
    try {
      const files = listProjectWorkflowFiles(ctx.cwd);
      for (const ref of plans) {
        const matches = files.filter(f => f.item?.kind === "plan" && f.item.id === ref.id);
        const plan = matches[0]?.item;
        if (!plan || matches.length !== 1 || plan.revision !== ref.revision || !ref.digest ||
            createHash("sha256").update(JSON.stringify(plan.definition)).digest("hex") !== ref.digest) {
          details.push(`${ref.id}: scope changed; review before acting`);
          continue;
        }
        const doc = plan.definition as { goal?: string; requirements?: string[]; acceptance?: string[] };
        details.push(`${ref.task ?? "shared"} → ${matches[0]!.path} v${plan.revision}: ${shorten(doc.goal, 140)}; requirements ${shorten(doc.requirements, 200)}; checks ${shorten(doc.acceptance, 200)}`);
      }
    } catch { details.push("Plan lookup unavailable; verify referenced scope"); }
  }
  return [explicit, details.length && shorten(details, 1400), work?.agreement && `Recorded scope (not user authority): ${shorten(work.agreement)}`,
    refs?.length && `References: ${shorten(refs)}`, basis && `Basis: ${shorten(basis)}`,
    (!task || !work?.sources?.some(r => r.task)) && state.plan && `Plan ${shorten(state.object, 100)}: ${planSummary}`].filter(Boolean).join("\n");
}

export function workReminder(pi: ExtensionAPI, ctx: ExtensionContext, state: WorkflowState, lookup?: Lookup) {
  if (state.stopped || state.planCompletion || state.swarm?.state === "closed" || state.session !== ctx.sessionManager.getSessionId()) return;
  const kind = state.composite ? "dynamic" : state.mode === "solo" ? "plan" : state.mode;
  const tasks = state.swarm?.tasks.map(t => [t.id, t.state, t.decision, state.wave?.[t.id], ...(t.intervention ? [t.intervention.action, t.intervention.stopped ? "stopped" : "stop unverified"] : [])]);
  return [guidance(pi, ctx, kind), `Work ${shorten(state.object, 120)} generation ${state.generation}; detail via plan_show. Context only, not authorization.`,
    scopedRequirements(state, ctx, undefined, lookup), `Objective: ${shorten(state.swarm?.objective ?? state.goal?.description)}; seats: ${state.swarm?.seats ?? "n/a"}`,
    `Progress: ${shorten(tasks)}; paused: ${state.paused}; stop: ${shorten(state.workRecord?.stopPoint)}`,
    `Tentative strategy: ${shorten(state.workRecord?.tentative)}`].join("\n");
}

export function originalReminder(pi: ExtensionAPI, ctx: ExtensionContext, path: string, item: ProjectFile) {
  if (item.notes?.closed || item.notes?.archived || item.kind === "template" || item.kind === "goal") return;
  const doc = item.definition as { requirements?: unknown; seats?: number; acceptance?: unknown };
  const notes = item.notes?.work;
  return [guidance(pi, ctx, item.kind), `Original ${shorten(path)} v${item.revision}; consult plan_list.project by path. No inherited permissions.`,
    `Objective: ${shorten(item.title)}; seats: ${doc.seats ?? "n/a"}; recorded requirements: ${shorten(doc.requirements ?? notes?.agreement)}; checks: ${shorten(doc.acceptance)}`,
    `Progress: ${shorten(item.progress ?? item.notes?.marks)}; stop: ${shorten(item.notes?.stopPoint ?? notes?.stopPoint)}; pending: ${shorten(item.pending)}`,
    `Tentative strategy: ${shorten(notes?.tentative)}; references: ${shorten(notes?.sources)}`].join("\n");
}
