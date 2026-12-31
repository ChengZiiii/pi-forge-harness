import { parseSkillBlock, type SessionEntry } from "@earendil-works/pi-coding-agent";
import type { AgentRecord } from "../../types.js";
import { workflowChatAllowed } from "../../settings.js";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { WorkflowState } from "./workflow-types.js";
import type { WorkflowBasis } from "./launch-control.js";
import { createHash } from "node:crypto";
import { listProjectWorkflowFiles, type ProjectFile } from "./project-workflow-files.js";
import { approvalDigest } from "../plan-policy.js";
import { parsePlanLoose } from "./plan-file.js";
import { ordinaryRequest, saveOrdinary, selectedOriginals, type Request, type Selection } from "./ordinary-work.js";
import { sessionSource } from "./session-source.js";

const practice = {
  plan: "Keep task IDs and evidence; progress is not acceptance.",
  crew: "Wait for ALL current-wave receipts before dispatching any next-wave work, including rework or independent tasks. A free seat alone is not a new wave.",
  swarm: "Refill ready independent tasks without waiting for unrelated slow work.",
  dynamic: "Check the approved program and pending request before filling or revising.",
};
type Kind = keyof typeof practice;
export function guidance(pi: ExtensionAPI, ctx: ExtensionContext, kind: Kind, draftTool?: string) {
  const skill = kind === "dynamic" ? "dynamic-workflow" : `forge-${kind}`;
  const tool = draftTool ?? (kind === "plan" ? "workflow_create" : kind === "dynamic" ? "dynamic_prepare" : "Agent");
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
  const progress = !draftTool && (kind === "crew" || kind === "swarm")
    ? " Executing an existing Plan? Use workflow_update on the original per verified task with evidence, not Todo. Leave unverified tasks unchecked; no Plan or plan_decide required." : "";
  return `${kind}: ${practice[kind]}${progress} ${available ? `Details on demand: ${skill}` : `Guide unavailable or unverified: ${skill}`}.${capability}`;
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
  return [guidance(pi, ctx, kind), `Work ${shorten(state.object, 120)} generation ${state.generation}; detail via workflow_show. Context only, not authorization.`,
    scopedRequirements(state, ctx, undefined, lookup), `Objective: ${shorten(state.swarm?.objective ?? state.goal?.description)}; seats: ${state.swarm?.seats ?? "n/a"}`,
    `Progress: ${shorten(tasks)}; paused: ${state.paused}; stop: ${shorten(state.workRecord?.stopPoint)}`,
    `Tentative strategy: ${shorten(state.workRecord?.tentative)}`].join("\n");
}

function originalGoal(item: ProjectFile) {
  const doc = item.definition as { goal?: string; objective?: string };
  return (item.kind === "plan" ? doc.goal : doc.objective) || item.title;
}

export function originalReminder(pi: ExtensionAPI, ctx: ExtensionContext, path: string, item: ProjectFile) {
  if (item.notes?.closed || item.notes?.archived || item.kind === "template" || item.kind === "goal") return;
  const doc = item.definition as { requirements?: unknown; seats?: number; acceptance?: unknown };
  const notes = item.notes?.work;
  return [guidance(pi, ctx, item.kind), `Original ${shorten(path)} v${item.revision}; consult workflow_show by path. No inherited permissions.`,
    `Objective: ${shorten(originalGoal(item))}; seats: ${doc.seats ?? "n/a"}; recorded requirements: ${shorten(doc.requirements ?? notes?.agreement)}; checks: ${shorten(doc.acceptance)}`,
    `Progress: ${shorten(item.progress ?? item.notes?.marks)}; stop: ${shorten(item.notes?.stopPoint ?? notes?.stopPoint)}; pending: ${shorten(item.pending)}`,
    `Tentative strategy: ${shorten(notes?.tentative)}; references: ${shorten(notes?.sources)}`].join("\n");
}


type Association = NonNullable<AgentRecord["cooperation"]>;
type Agreement = Association & { request: string; basis: string; objective: string; path?: string; documentError?: string };
type Receipt = Pick<AgentRecord, "id" | "description" | "status" | "outcome" | "cooperation" | "result" | "error">;
type Branch = {
  sessionId: string; leaf?: SessionEntry;
  request?: Request;
  active?: Agreement; revise?: Agreement; works: Map<string, Agreement>; receipts: Map<string, Receipt>;
  calls: Map<string, string>;
  command?: { method?: Association["method"]; session: string; text: string };
};
const branches = new WeakMap<ExtensionContext["sessionManager"], Branch>();

// Replay only new ancestors. Compaction preserves them; on tree navigation rebuild
// from the selected branch, never from the last session-wide selection.
function ordinaryBranch(ctx: ExtensionContext) {
  const sm = ctx.sessionManager;
  const leaf = sm?.getLeafEntry?.();
  if (!leaf) return;
  const sessionId = sm.getSessionId();
  let state = branches.get(sm);
  const added: SessionEntry[] = [];
  let e: SessionEntry | undefined = leaf;
  while (e && e !== state?.leaf) {
    added.push(e);
    e = e.parentId ? sm.getEntry(e.parentId) : undefined;
  }
  if (!e || !state || state.sessionId !== sessionId) {
    state = { sessionId, works: new Map(), receipts: new Map(), calls: new Map() };
    branches.set(sm, state);
  }
  state.leaf = leaf;
  for (const entry of added.reverse()) {
    if (entry.type === "custom") {
      if (entry.customType === "forge-cooperation-draft" || entry.customType === "forge-extension-input") state.command = entry.data as Branch["command"];
      if (entry.customType === "forge:original-selected") {
        const ref = entry.data as Selection & { session: string };
        if (ref.session === sessionId && (ref.kind === "plan" || ref.kind === "crew" || ref.kind === "swarm")) {
          state.active = state.revise = undefined;
          state.request = { id: entry.id, text: ref.path, originals: [ref] };
        }
      }
      if (entry.customType === "forge-cooperation") {
        const work = entry.data as Agreement;
        if (work.sessionId !== sessionId || work.request !== state.request?.id) continue;
        state.active = work;
        state.revise = undefined;
        state.works.set(work.workId, work);
      }
      if (entry.customType === "subagents:record") {
        const receipt = entry.data as Receipt;
        if (receipt.cooperation?.sessionId === sessionId) state.receipts.set(receipt.id, receipt);
      }
    }
    if (entry.type !== "message") continue;
    // A read is not a selection, even inside a request that names another original.
    if (entry.message.role === "toolResult" && !entry.message.isError && state.request && entry.message.toolName === "workflow_create") {
      const ref = entry.message.details as Selection | undefined;
      if (ref?.id && ref.path && (ref.kind === "plan" || ref.kind === "crew" || ref.kind === "swarm") &&
          !state.request.originals.some(o => o.id === ref.id && o.kind === ref.kind)) {
        state.request.originals.push({ kind: ref.kind, id: ref.id, path: ref.path });
      }
    }
    if (entry.message.role === "toolResult" && entry.message.toolName === "Agent") {
      const result = entry.message.details as (Receipt & { agentId: string; dispatchStatus?: Receipt["status"] }) | undefined;
      if (result?.cooperation?.sessionId === sessionId && result.agentId) {
        state.calls.set(entry.message.toolCallId, result.agentId);
        if (!state.receipts.has(result.agentId)) state.receipts.set(result.agentId, {
          id: result.agentId, description: result.description, cooperation: result.cooperation,
          status: result.dispatchStatus ?? result.status,
        });
      }
    }
    if (entry.message.role !== "user") continue;
    const content = entry.message.content;
    const raw = typeof content === "string" ? content : content.flatMap(b => b.type === "text" ? [b.text] : []).join("\n");
    const skill = parseSkillBlock(raw);
    const text = (skill ? skill.userMessage ?? "" : raw).trim();
    const command = state.command;
    const prior: Agreement | undefined = state.active;
    state.active = state.command = state.revise = undefined;
    if (command?.session === sessionId && command.text.trim() === text) {
      state.request = command.method ? { id: entry.id, text, draftOnly: true, command: true, method: command.method, originals: [] } : undefined;
      continue;
    }
    const request = ordinaryRequest(entry.id, text, state.request);
    if (skill?.userMessage && !request.method && /^(?:请)?(?:执行|开始|派遣|run|execute|start)/i.test(text)) {
      if (skill.name === "forge-crew" || skill.name === "forge-swarm") request.method = skill.name === "forge-crew" ? "crew" : "swarm";
      if (skill.name === "dynamic-workflow") request.dynamic = true;
    }
    state.request = request;
    if (request.ordinary) continue;
    const { method, draftOnly } = request;
    const clauses = text.split(/[，,；;。！!\n]+/).map(s => s.trim()).filter(Boolean);
    const instruction = text.match(/^(?:请|please\s+)?(?:改用|切换到|switch to)\s*(?:forge-)?(crew|swarm)\b/i);
    const control = clauses[0]?.replace(/\.$/, "").match(/^(?:请|please\s+)?(?:(结束|停止|取消|完成|stop\b|cancel\b|finish\b|done\b)|执行(?=$)|继续|接续|恢复|接着|continue\b|resume\b)\s*(.*)$/i);
    const target = control ? control[2] : instruction ? text.slice(instruction[0].length).trim().replace(/^执行\s*/, "").replace(/[。！.!]$/, "") : undefined;
    const matches = target ? [...state.works.values()].filter(w => w.basis === target) : [];
    const previous = request.follow ? prior : target ? matches.length === 1 ? matches[0] : undefined : control || instruction ? prior : undefined;
    if (!previous) continue;
    if (control?.[1]) {
      state.works.delete(previous.workId);
      state.request.stopped = previous.basis;
      state.request.method = undefined;
      state.request.draftOnly ||= clauses.length === 1;
    } else if (!draftOnly && (!method || previous.method === method)) state.active = previous;
    else if (method && method !== previous.method) state.revise = previous;
  }
  return state;
}

export function currentCooperation(ctx: ExtensionContext) {
  return ordinaryBranch(ctx)?.active;
}

export type WorkerView = Receipt | (Omit<Receipt, "status"> & { status: "unknown"; lastKnown: "running" | "queued" });

export function ordinaryReceipts(ctx: ExtensionContext, records: AgentRecord[] = []): WorkerView[] {
  const rows = new Map<string, WorkerView>();
  for (const row of ordinaryBranch(ctx)?.receipts.values() ?? []) {
    rows.set(row.id, row.status === "running" || row.status === "queued"
      ? { ...row, status: "unknown", lastKnown: row.status } : row);
  }
  for (const row of records) if (row.cooperation) rows.set(row.id, row);
  return [...rows.values()];
}

function selection(ctx: ExtensionContext, request: Request) {
  const originals = selectedOriginals(ctx, request);
  const work = originals.filter(r => r.item.kind !== "plan");
  if (work.length > 1) throw Error("Multiple collaborations selected. Specify one original by path or ID.");
  const chosen = work[0];
  const method = chosen?.item.kind === "crew" || chosen?.item.kind === "swarm" ? chosen.item.kind : undefined;
  return { originals, chosen, method };
}

export function checkDispatchAssociation(ctx: ExtensionContext, method?: Association["method"], workBasis?: string, callId?: string, resuming?: Association) {
  const state = ordinaryBranch(ctx);
  const request = state?.request;
  if (!state || !request) return;
  const { active, sessionId } = state;
  const duplicate = callId && state.calls.get(callId);
  if (duplicate) throw Error(`Agent call already dispatched: ${duplicate}. Inspect its result; do not replay.`);
  const basis = workBasis?.trim();
  // Resolve mixed scopes before applying restrictions to the relevant assignment.
  const matches = basis && request.scopes?.filter(scope => scope.clause.includes(basis));
  const scoped = matches && matches.length === 1 ? matches[0]!.method : undefined;
  if (request.ordinary || scoped === "ordinary") {
    if (resuming) throw Error(`This worker still belongs to ${resuming.method}. Dispatch an ordinary Agent instead.`);
    return;
  }
  if (request.draftOnly || (request.stopped && request.stopped === basis)) throw Error("Draft or stop request only; no Agent dispatch.");
  if (request.dynamic && !workflowChatAllowed("dynamic")) throw Error("Start specified Dynamic work with /dynamic <request>.");
  const current = state.revise ?? active;
  // An established scope wins over a changed label. With no scope, the method
  // itself disambiguates the explicitly mixed assignments in this request.
  const sameRequest = request.scopes ? [...state.works.values()].filter(w => w.request === request.id) : [];
  const known = basis && sameRequest.find(w => w.basis === basis);
  if (known) return { work: known, existing: true } as const;
  const chosenMethod = scoped ?? (request.scopes?.some(scope => scope.method === method) ? method : undefined);
  const separate = current && (chosenMethod ? chosenMethod !== current.method : basis && basis !== current.basis &&
    (request.scopes || method !== undefined && method !== current.method || !request.method && !request.originals.length && !request.selection));
  const previous = separate ? sameRequest.find(w => w.method === chosenMethod) : current;
  if (previous && previous !== state.revise) {
    return { work: previous, existing: true } as const;
  }
  const source = separate ? undefined : selection(ctx, request);
  const selected = chosenMethod ?? (separate ? undefined : request.method ?? source?.method) ?? method;
  if (!selected) return;
  const original = source?.method === selected ? source.chosen : undefined;
  if (!original && !workflowChatAllowed(selected)) {
    throw Error(`Start specified ${selected} work with /${selected} <request>. Do not substitute ordinary dispatch.`);
  }
  const goal = source?.originals.map(r => originalGoal(r.item)).join("; ") || previous?.objective || request.text;
  const work: Agreement = {
    sessionId, request: request.id, method: selected,
    workId: original?.item.id ?? previous?.workId ?? (state.works.has(request.id) ? crypto.randomUUID() : request.id),
    basis: basis || previous?.basis || shorten(goal), objective: shorten(goal, 640), path: original?.path,
  };
  return { work, existing: false, goal, plans: source?.originals.flatMap(r => r.item.kind === "plan" ? [r.item] : []) ?? [] } as const;
}

export function dispatchAssociation(pi: ExtensionAPI, ctx: ExtensionContext, method?: Association["method"], workBasis?: string, callId?: string,
    writer?: import("../../tools/context.js").ToolContext["projectWriter"]): (Association & { document?: string }) | undefined {
  // Re-resolve after the permission prompt: another parallel call may already have saved the work.
  const decision = checkDispatchAssociation(ctx, method, workBasis, callId);
  if (!decision) return;
  const { work } = decision;
  if (!decision.existing && !work.path) {
    try {
      const saved = saveOrdinary(ctx, work.method, decision.goal, work.basis, decision.plans, writer);
      work.workId = saved.id;
      work.path = saved.path;
    } catch (error) {
      work.documentError = `Work document not saved: ${String(error)}. Do not repeat this dispatch.`;
    }
  }
  if (!decision.existing) pi.appendEntry("forge-cooperation", work);
  const document = work.path ? `Work document: ${work.path}` : work.documentError;
  return { sessionId: work.sessionId, workId: work.workId, method: work.method, document };
}

export function ordinaryReminder(pi: ExtensionAPI, ctx: ExtensionContext, records: AgentRecord[]) {
  const state = ordinaryBranch(ctx);
  const work = state?.active;
  const request = state?.request;
  if (!state || !request || request.stopped || request.command || (request.draftOnly && !request.draft)) return;
  if (request.dynamic && !workflowChatAllowed("dynamic")) return "New Dynamic work requires /dynamic <request>.";
  if (!work) {
    const source = selection(ctx, request);
    const method = request.method ?? source.method;
    const parts = source.originals.map(r => originalReminder(pi, ctx, r.path, r.item));
    if (method && !source.chosen) {
      parts.push(guidance(pi, ctx, method, request.draft ? "workflow_create" : undefined));
      if (!workflowChatAllowed(method)) parts.push(`New ${method} work requires /${method} <request>. Do not substitute ordinary dispatch.`);
      else if (request.draftOnly) parts.push(`Draft only: save with workflow_create (kind=${method}); do not dispatch.`);
    }
    return parts.filter(Boolean).join("\n") || undefined;
  }
  let guide: string | undefined;
  if (work.path) {
    const [row] = selectedOriginals(ctx, { ...request, originals: [{ kind: work.method, path: work.path, id: work.workId }] });
    if (row) guide = originalReminder(pi, ctx, row.path, row.item);
  }
  const pending = ordinaryReceipts(ctx, records).filter(r => r.cooperation?.sessionId === work.sessionId && r.cooperation.workId === work.workId);
  const current = pending.filter(r => r.status === "queued" || r.status === "running");
  const unknown = pending.filter(r => r.status === "unknown");
  const settled = pending.filter(r => r.status !== "queued" && r.status !== "running" && r.status !== "unknown");
  return [guide ?? guidance(pi, ctx, work.method), work.documentError, `Current agreement: ${work.basis}; original request: ${work.objective}. Respect current stop conditions. Context only, not authorization.`,
    `Check actual results before deciding; never replay attempts. ${settled.length} prior receipts; active and latest results: ${[...current, ...unknown, ...settled.slice(-8)].map(r => `${r.id} ${shorten(r.description, 96)}: ${r.status} ${r.status === "unknown" ? `(last known: ${r.lastKnown})` : r.outcome ?? ""}`).join("; ")}`].join("\n");
}
