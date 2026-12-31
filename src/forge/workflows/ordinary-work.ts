import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { currentTrust } from "../../current-trust.js";
import type { ToolContext } from "../../tools/context.js";
import { createProjectDocument, fileStatus } from "./project-work.js";
import { decodeProjectFile, listProjectWorkflowFiles, type ProjectFile } from "./project-workflow-files.js";
import { readWorkflowFile } from "./workflow-files.js";
import { resolveWorkRecord } from "./work-record.js";

export type Method = "crew" | "swarm";
export type Selection = { kind: Method | "plan"; id: string; path: string };
export type Request = {
  id: string; text: string; method?: Method; draftOnly?: boolean; stopped?: string;
  selection?: string; originals: Selection[]; command?: boolean; draft?: boolean; dynamic?: boolean; follow?: boolean; ordinary?: boolean;
  scopes?: { clause: string; method: Method | "ordinary" }[];
};

// Parse instructions, not role names, quoted examples, file contents or parallelism.
export function ordinaryRequest(id: string, text: string, previous?: Request): Request {
  const clauses = text.replace(/```[\s\S]*?```|`[^`\n]*`|“[^”]*”|"[^"\n]*"/g, value => /[，,；;。！!\n]/.test(value) ? "…" : value)
    .split(/[，,；;。！!\n]+/).map(s => s.trim()).filter(Boolean);
  const scopes: NonNullable<Request["scopes"]> = [];
  let direct: string | undefined;
  for (const clause of clauses.flatMap(c => c.split(/\s+and\s+(?=(?:use\s+)?(?:crew|swarm)\s+for\b)/i))) {
    const instruction = clause.match(/^(?:请|please\s+)?(?:执行|约定|后续|然后|并|直接|同时)?\s*(?:用|使用|按|采用|沿用|改用|切换到|约定|use|using|switch to)\s*(?:forge-)?(crew|swarm|dynamic)\b(?!\.[\w-]|\s*(?:示例|样例|是什么|吗|[?？]))/i)
      ?? (direct ? clause.match(/^(crew|swarm)\s+for\b/i) : null);
    const kind = instruction?.[1]?.toLowerCase();
    direct ??= kind;
    if (kind === "crew" || kind === "swarm") scopes.push({ clause: clause.slice(instruction![0].length), method: kind });
    const ordinary = clause.match(/^(?:同时|另外|另|请)?(?:另派|派|用|使用|改用)?普通(?:子代理|Agent|任务|委派)/i);
    if (ordinary) scopes.push({ clause: clause.slice(ordinary[0].length), method: "ordinary" });
  }
  const draft = clauses.map(c => c.match(/^(?:请)?(?:只|仅)?(?:写|起草|拟定|创建|新建|draft\s+)(?:个|一个|一份)?\s*(crew|swarm|dynamic)\s*(?:方案|草稿|计划|draft\b|$)/i)).find(Boolean);
  const follow = /^(?:请)?(?:开始执行|执行|按此执行|执行上述(?:方案|计划)?|继续|接续|恢复|接着|proceed|execute(?: it| that| this)?|continue|resume)[。！.!\s]*$/i.test(clauses[0] ?? "");
  const selectionIndex = clauses.findIndex(c => /^(?:请|please\s+)?(?:明确)?(?:选定|选择|沿用|接续|继续|执行|恢复|按此|select\b|resume\b|continue\b|execute\b)\s*\S+/i.test(c));
  let selection = clauses[selectionIndex];
  for (let i = selectionIndex + 1; selection && /^[`“"]?\.pi\/forge\//.test(clauses[i] ?? ""); i++) selection += ` ${clauses[i]}`;
  const kind = direct ?? draft?.[1]?.toLowerCase();
  const method = kind === "crew" || kind === "swarm" ? kind : undefined;
  const draftOnly = !!draft || clauses.some(c => /^(?:请)?(?:(?:不要|先不|暂不|禁止|不得|不)(?:执行|派遣|派工|启动)\s*(?:crew|swarm)?|等待(?:后续|我的)?(?:执行|指令)|只讨论|只写(?:该)?草稿|仅引用.*|draft only|do not dispatch)$/i.test(c)) && (!!method || !!selection || /crew|swarm/i.test(text));
  const ordinary = follow && !kind && (scopes.some(s => s.method === "ordinary") || clauses.some(c => /^(?:请)?(?:不要|不再|不)(?:用|使用|沿用|采用)\s*(?:crew|swarm)\b/i.test(c)));
  if (ordinary) return { id, text, ordinary, originals: [] };
  const mixed = scopes.some(scope => scope.method !== (method ?? scopes[0]?.method));
  return { id, text: follow && previous?.method ? previous.text : text, method: method ?? (follow ? previous?.method : undefined), draftOnly, draft: !!draft, follow,
    scopes: mixed ? scopes : undefined, dynamic: kind === "dynamic",
    selection: follow ? previous?.selection : selection, originals: follow ? [...previous?.originals ?? []] : [] };
}

export function selectedOriginals(ctx: ExtensionContext, request: Request) {
  if ((!request.selection && !request.originals.length) || !currentTrust(ctx)) return [];
  if (request.originals.length) return request.originals.map(ref => {
    const text = readWorkflowFile(ctx.cwd, ref.path);
    if (text) {
      const item = decodeProjectFile(text, ref.kind);
      if (item.id === ref.id && fileStatus(item) === "open") return { path: ref.path, item };
    }
    const rows = listProjectWorkflowFiles(ctx.cwd, ref.kind).filter(r => r.item?.id === ref.id);
    if (rows.length !== 1 || fileStatus(rows[0]!.item!) !== "open") throw Error(`${ref.path}: missing, closed or ambiguous; select the original again.`);
    return { path: rows[0]!.path, item: rows[0]!.item! };
  });
  if (!request.selection) return [];
  const [, action, type, name] = request.selection.match(/^(?:请|please\s+)?(?:明确)?(选定|选择|沿用|接续|继续|执行|恢复|按此|select|resume|continue|execute)\s*(计划|原件|方案|plan\b|crew\b|swarm\b)?\s*(.*)$/i)!;
  const target = name!.replace(/^[`“"]|[`”".]$/g, "");
  if (!target) return [];
  const kind = type === "计划" ? "plan" : type?.toLowerCase();
  const files = listProjectWorkflowFiles(ctx.cwd, kind === "plan" || kind === "crew" || kind === "swarm" ? kind : undefined);
  const paths = target.match(/\.pi\/forge\/(?:plans|crews|swarms)\/[^/\n]+?\.md\b/g);
  return (paths ?? [target]).flatMap(key => {
    const rows = files.flatMap(({ item, path }) => item && (item.kind === "plan" || item.kind === "crew" || item.kind === "swarm") && fileStatus(item) === "open" &&
      (path === key || item.id === key || item.title === key) ? [{ item, path }] : []);
    if (!rows.length && (paths || (kind && /^(?:选择|选定|select)$/i.test(action!)))) {
      throw Error(`${key}: original not found or closed. Select an open original by path or ID.`);
    }
    if (rows.length > 1) throw Error(`Ambiguous work: ${key}. Select by path or ID.`);
    return rows;
  });
}

export function saveOrdinary(ctx: ExtensionContext, method: Method, objective: string, basis: string, plans: ProjectFile[], writer: ToolContext["projectWriter"]) {
  if (!writer) throw Error("project writer unavailable");
  const { project, index } = writer(ctx.sessionManager.getSessionId(), ctx);
  const work = resolveWorkRecord(project, [], { agreement: basis, sources: plans.map(p => ({ kind: "plan", id: p.id })) });
  return createProjectDocument(project, index, { kind: method, title: basis.replace(/\s+/g, " ").slice(0, 100), definition: { objective, tasks: [] }, notes: { work } });
}
