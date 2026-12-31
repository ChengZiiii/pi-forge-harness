import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { canonicalClaimPath } from "../forge/ledger.js";
import { t } from "../i18n.js";
import { currentTrust } from "../current-trust.js";
import { readWorkflowDelivery } from "../forge/workflows/markdown-delivery.js";
import { workNotesDigest, missingBindings, verifiedTemplateValue, portableProjectDefinition, listProjectWorkflowFiles, publicProjectFile, type ProjectFile, type ProjectFileKind } from "../forge/workflows/project-workflow-files.js";
import { fileStatus } from "../forge/workflows/project-work.js";
import { workflowPath } from "../forge/workflows/workflow-files.js";
import type { registerWorkflows } from "../forge/workflows/index.js";
import { matchesKey, visibleWidth, wrapTextWithAnsi, type TUI } from "./tui-shim.js";
import { supportsCustomUi } from "./host-capability.js";
import { workflowFrame } from "./workflow-panel.js";

export type WorkflowProjectKind = "plan" | "goal" | "crew" | "swarm" | "dynamic";
type Workflows = ReturnType<typeof registerWorkflows>;
type ProjectEntry = { identity?: string; content?: unknown; id: string; title: string; summary: string; detail: string[] };

export const WORKFLOW_PROJECT_WIDGET = "pi-forge-workflow-project";
const widgetOptions = { placement: "aboveEditor" as const };
let current: (() => void) | undefined;

function clean(value: unknown): string {
  return stripVTControlCharacters(typeof value === "string" ? value : String(value ?? ""))
    .replace(/(?:[a-z]:[\\/]|\\\\|\/(?:home|Users|root|private|var|tmp)\/)[^\s"'`]+/gi, "[private-path]")
    .replace(/\b(?:bearer\s+|(?:password|token|api[_-]?key|secret)\s*[:=]\s*)[^\s,;]+/gi, "[redacted]")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, " ");
}
function record(value: unknown): Record<string, any> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : {};
}
function strings(value: unknown): string[] { return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []; }
function displayProjectFile(item: ProjectFile): ProjectFile {
  const safe = publicProjectFile(item);
  const stripSource = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(stripSource);
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .filter(([name]) => !/^sourceDraft$/i.test(name))
      .map(([name, child]) => [name, stripSource(child)]));
  };
  return { ...safe, definition: stripSource(safe.definition) };
}
function jsonLines(value: unknown): string[] {
  try { return clean(JSON.stringify(value, null, 2)).split("\n"); }
  catch { return [t("Definition is unavailable", "定义不可读取")]; }
}
function key(kind: string, id: string, revision: unknown): string { return `${kind}\0${id}\0${String(revision ?? "")}`; }
function selectedKind(kind: ProjectFileKind, requested: WorkflowProjectKind): boolean {
  return kind === requested || kind === "template" && requested === "dynamic";
}
function baseDetail(source: string, location?: string): string[] {
  return [
    `${t("Source", "来源")}: ${source}`,
    ...(location ? [`${t("Location", "位置")}: ${clean(location)}`] : []),
  ];
}

const unknown = () => t("unknown", "未知");
const historical = () => t("Last record only · current status unverified", "仅最后记录 · 当前状态待核实");
function comparable(item?: ProjectFile, notesDigest?: string) {
  if (!item) return;
  return JSON.parse(JSON.stringify([item.title, item.definition, item.progress ?? [], item.pending ?? [], notesDigest ?? workNotesDigest(item.notes)]));
}
function fileEntry(raw: ProjectFile, location?: string, note?: string): ProjectEntry {
  if (raw.kind === "template" && !verifiedTemplateValue(raw.definition, raw.revision)) {
    return unavailable(`${t("Project template", "项目模板")} · ${clean(raw.title)} · ${clean(raw.revision)} · ${location ?? t("ledger", "账本")}`);
  }
  const identity = key(raw.kind, raw.id, raw.revision);
  const source = location ? t("Project file", "项目文件") : t("Project ledger", "项目账本");
  const scope = raw.kind === "template" ? t("Project template", "项目模板") : raw.kind;
  const title = clean(raw.title || raw.id);
  const summary = clean(`${scope} · ${source} · ${t("revision", "版本")} ${raw.revision} · ${raw.id} · ${location ?? note}`);
  return { identity, content: comparable(raw), id: `${identity}:${location ?? "ledger"}`, title, summary,
    get detail() {
      const item = displayProjectFile(raw);
      return [...baseDetail(source, location), `${scope} · ${clean(item.id)} · ${t("Revision", "版本")}: ${clean(item.revision)}`,
        ...(item.kind === "plan" ? [
          ...((item.notes?.marks ?? []).flatMap(m => [ `${m.done ? "[x]" : "[ ]"} ${clean(m.id)} · ${clean(m.text)}`,
            ...m.evidence.map(value => `${t("Task evidence", "任务证据")}: ${clean(value)}`) ])),
          `${t("Recorded acceptance", "文档验收记录")}: ${fileStatus(item) === "open" ? t("not verified", "未核实") : strings(item.notes?.results).map(clean).join("; ")}`,
          ...(location ? [t("Continue the original: ask to select this path and its current digest. For an independent draft use", "继续原件：请指定此路径并选用当前摘要。另作独立草稿用") + ` /workflow files derive plan ${clean(item.id)} <new-id>`] : []),
        ] : []),
        `${t("Stop point", "停点")}: ${clean(item.notes?.stopPoint || item.notes?.work?.stopPoint || unknown())}`,
        `${t("Tentative · not dispatched", "暂定 · 未派发")}: ${strings(item.notes?.work?.tentative).map(clean).join("; ") || unknown()}`,
        ...strings(item.notes?.revisions).map(value => `${t("Revision note", "修订说明")}: ${clean(value)}`),
        note ?? `${t("Session / record time / relation", "会话／记录时间／关联")}: ${unknown()}`, historical(),
        `${t("Missing items / pending", "缺失项／未决")}: ${strings(item.pending).map(clean).join("; ") || unknown()}`,
        `${t("Rebind", "重绑")}: ${missingBindings(item).map(clean).join("; ")}`,
        t("Reuse: explicit workflow command or allowed ordinary chat only. Rebind the source; no prior execution decision is inherited.", "复用须通过明确工作流命令或允许的普通对话，重新绑定来源，不继承执行决定。"),
        `${t("Recorded progress (not proof of completion)", "记录进度（不证明完成）")}: ${strings(item.progress).map(clean).join("; ") || unknown()}`,
        `${t("Definition", "定义")}:`, ...jsonLines(item.definition)];
    } };
}
function unavailable(id: string): ProjectEntry {
  return { id, title: t("Unavailable source", "来源不可用"), summary: clean(id), detail: [clean(id), historical()] };
}
function projectFileEntries(project: string, kind: WorkflowProjectKind, workflows: Workflows, session: string): ProjectEntry[] {
  const result: ProjectEntry[] = [];
  const folders = kind === "dynamic" ? ["dynamic", "templates"] : [`${kind}s`];
  if (workflows.projectOriginals) {
    let offset: number | undefined = 0;
    const unavailablePaths = new Set<string>();
    do {
      const page = workflows.projectOriginals(session, { offset, limit: 100, status: "all", detail: true }, true);
      for (const row of page.items) {
        if (!row.path || !row.item || !selectedKind(row.item.kind, kind)) continue;
        const entry = fileEntry(row.item, row.path);
        const warnings = page.issues.filter(issue => issue.path === row.path).map(issue => clean(issue.error));
        entry.summary = [entry.summary, row.status, ...warnings].join(" · ");
        result.push(entry);
      }
      for (const issue of page.issues) {
        if (!issue.path) unavailablePaths.add(issue.error);
        else if (folders.includes(issue.path.replaceAll("\\", "/").split("/")[2]) && issue.error.includes("unavailable for dependent work")) unavailablePaths.add(`${issue.path} · ${issue.error}`);
      }
      offset = page.nextOffset;
    } while (offset !== undefined);
    return [...result, ...Array.from(unavailablePaths, unavailable)];
  }
  for (const row of listProjectWorkflowFiles(project)) {
    if (row.item && selectedKind(row.item.kind, kind)) result.push(fileEntry(row.item, row.path));
    else if (row.error && folders.includes(row.path.replaceAll("\\", "/").split("/")[2])) result.push(unavailable(row.path));
  }
  return result;
}
function lastRecord(last?: Record<string, any>) {
  if (!last) return unknown();
  const tag = typeof last.session === "string" ? createHash("sha256").update(last.session).digest("hex").slice(0, 10) : unknown();
  return clean([`${t("Session tag", "会话短标识")}: ${tag}`, last.updatedAt ?? unknown(), last.state, last.lastStatus,
    Number.isInteger(last.accepted) ? `${last.accepted}/${last.total ?? "?"}` : ""].filter(Boolean).join(" · "));
}

function projectDefinitionEntries(workflows: Workflows, project: string, kind: WorkflowProjectKind): ProjectEntry[] {
  project = canonicalClaimPath(project);
  const service = workflows.getLaunchService();
  if (!service) return [{ id: "definitions-unavailable", title: t("Project definitions unavailable", "项目定义不可用"),
    summary: t("Read service is not attached", "只读服务未连接"), detail: [t("No project definition data was read.", "未读取项目定义数据。") ] }];
  const result: ProjectEntry[] = [], seen = new Set<string>();
  let cursor: string | undefined;
  const visited = new Set<string | undefined>();
  while (!visited.has(cursor)) {
    visited.add(cursor);
    const page = service.listProject(project, cursor, 100);
    for (const raw of page.items) {
      const row = record(raw);
      const id = typeof row.definitionId === "string" ? row.definitionId : "";
      if (!id) continue;
      let value: unknown = row.value;
      if (typeof value === "string") { try { value = JSON.parse(value); } catch {
        result.push({ id: key("invalid", id, row.revision), title: clean(id), summary: t("Definition unreadable", "定义无法读取"),
          detail: [...baseDetail(t("Project definition store", "项目定义库")), t("Missing item: valid project definition.", "缺失项：有效的项目定义。") ] });
        continue;
      } }
      const envelope = record(value), proposal = record(envelope.proposal);
      const dynamic = typeof proposal.adapterId === "string" && proposal.adapterId.startsWith("dynamic.");
      const type: WorkflowProjectKind | undefined = dynamic ? "dynamic"
        : proposal.mode === "crew" || proposal.mode === "swarm" ? proposal.mode : undefined;
      if (type !== kind) continue;
      const revision = row.revision;
      const portable = dynamic ? undefined : portableProjectDefinition(id, revision, envelope);
      const identity = key(type, portable?.id ?? id, revision);
      if (seen.has(identity)) continue;
      seen.add(identity);
      if (envelope.protocolVersion !== 1 || !proposal || Object.keys(proposal).length === 0) {
        result.push({ id: identity, title: clean(id), summary: t("Definition unreadable", "定义无法读取"),
          detail: [...baseDetail(t("Project definition store", "项目定义库")), t("Missing item: a valid versioned definition.", "缺失项：有效的版本化定义。") ] });
        continue;
      }
      let objective = typeof proposal.objective === "string" ? proposal.objective : id;
      if (dynamic) {
        try {
          const metadata = record(JSON.parse(objective));
          objective = typeof metadata.objective === "string" && metadata.objective.trim() ? metadata.objective : id;
        } catch { objective = id; }
      }
      const definition = () => displayProjectFile({ v: 1, kind: type, id, revision: Number.isSafeInteger(revision) ? revision : 0,
        title: objective,
        definition: { basis: envelope.basis, proposal: { ...proposal, objective } }, pending: ["new execution decision", "recheck source, roles, claims and checks"] } satisfies ProjectFile);
      const execution = record(row.lastExecution);
      const last = Object.keys(execution).length ? execution : undefined;
      if (portable && last && Array.isArray(last.progress) && Array.isArray(last.pending)) {
        portable.progress = strings(last.progress);
        portable.pending = strings(last.pending);
      }
      result.push({ id: `store:${identity}`, identity, content: last && !portable?.progress ? undefined : comparable(portable, typeof last?.notesDigest === "string" ? last.notesDigest : undefined), title: clean(objective),
        summary: clean(`${type} · ${t("Project definition store", "项目定义库")} · ${t("revision", "版本")} ${String(revision)} · ${id}${last?.state ? ` · ${last.state}` : ""}`),
        get detail() {
          const item = definition();
          return [...baseDetail(t("Project definition store", "项目定义库")),
          `${t("Revision", "版本")}: ${String(revision)} · ${clean(id)}`,
          `${t("Last record", "最后记录")}: ${lastRecord(last)}`,
          ...(portable?.progress ? [`${t("Recorded progress", "记录进度")}: ${portable.progress.map(clean).join("; ") || "—"}`,
            `${t("Pending", "未决")}: ${portable.pending?.map(clean).join("; ") || "—"}`] : []),
          historical(),
          `${t("Rebind on reuse", "复用时重绑")}: ${strings(item.pending).map(clean).join("; ")}`,
          `${t("Reuse", "复用")}: ${t("Explicit command or allowed ordinary chat only; creates an independent draft. This view never derives, starts, resumes, or takes over a run.", "只能通过明确命令或允许的普通对话复用，并创建独立草稿。此页不会派生、启动、恢复或接管运行。")}`,
          `${t("Definition", "定义")}:`, ...jsonLines(item.definition),
        ]; } });
    }
    if (!page.nextCursor) break;
    if (page.nextCursor === cursor) break;
    cursor = page.nextCursor;
  }
  return result;
}

function personalEntries(workflows: Workflows, session: string): ProjectEntry[] {
  const rows = workflows.personalTemplateIndex?.(session) ?? workflows.projectFileAction(session, "templates");
  if (!Array.isArray(rows)) return [];
  return rows.filter(row => row.scope === "personal").map(row => {
    const relative = `templates/${clean(row.revision)}.json`;
    if (row.error) return unavailable(`${t("Personal template", "个人模板")} · ${relative}`);
    const scope = t("Personal template", "个人模板");
    return { id: `personal:${row.revision}`, title: clean(row.name), summary: `${scope} · ${clean(row.revision)}`,
      detail: [...baseDetail(scope, relative), t("Body not exposed; source and bindings must be supplied on reuse.", "正文不可见，复用需提供来源和绑定。") ] };
  });
}

function reportEntries(project: string): ProjectEntry[] {
  const folder = ".pi/forge/reports";
  let dir: string;
  try { dir = path.dirname(workflowPath(project, `${folder}/probe.md`)); }
  catch { return [{ id: "reports-unavailable", title: t("Reports unavailable", "报告不可用"),
    summary: t("Report directory cannot be read safely", "无法安全读取报告目录"), detail: [] }]; }
  if (!existsSync(dir)) return [];
  const result: ProjectEntry[] = [];
  let names: string[];
  try { names = readdirSync(dir).filter(name => /^[A-Za-z0-9_-]{1,128}\.md$/.test(name)); }
  catch { return [{ id: "reports-unavailable", title: t("Reports unavailable", "报告不可用"), summary: t("Report directory cannot be read", "报告目录不可读"),
    detail: [t("No report contents were exposed.", "未暴露报告内容。") ] }]; }
  for (const name of names) {
    const chain = name.slice(0, -3), relative = `${folder}/${name}`;
    let detail: string[] | undefined;
    result.push({ id: `report:${chain}`, title: clean(`${t("Report", "报告")} · ${chain}`),
      summary: clean(`${t("Managed delivery report", "受管交付报告")} · ${relative}`),
      get detail() {
        if (!detail) {
          const report = readWorkflowDelivery(project, chain, relative);
          detail = [...baseDetail(t("Project report", "项目报告"), relative), historical(),
            ...(report.status === "available" ? clean(report.text).split(String.fromCharCode(10))
              : [t("Missing item: valid managed delivery section.", "缺失项：有效的受管交付区块。")])];
        }
        return detail;
      } });
  }
  return result;
}

function readEntries(ctx: ExtensionContext, kind: WorkflowProjectKind, workflows: Workflows, session: string): ProjectEntry[] {
  const project = canonicalClaimPath(ctx.cwd);
  const result: ProjectEntry[] = [];
  const read = (name: string, source: () => ProjectEntry[]) => {
    try { result.push(...source()); } catch { result.push(unavailable(name)); }
  };
  if (kind !== "goal" && kind !== "plan") read("definitions", () => projectDefinitionEntries(workflows, project, kind));
  if (kind === "goal" || kind === "plan" || kind === "dynamic") read("ledger", () =>
    (workflows.projectViewRecords?.(session, kind) ?? []).map(row => row.item ? fileEntry(row.item, undefined,
      [row.sessionTag ?? unknown(), row.relation, row.updatedAt ?? unknown(), row.turns].filter(Boolean).join(" · ")) : unavailable(`ledger:${row.error}`)));
  read("files", () => projectFileEntries(project, kind, workflows, session));
  if (kind === "dynamic") read("templates", () => personalEntries(workflows, session));
  read("reports", () => reportEntries(project));
  const first = new Map<string, ProjectEntry>();
  for (const entry of result) {
    if (!entry.identity) continue;
    const prior = first.get(entry.identity);
    if (!prior) { first.set(entry.identity, entry); continue; }
    // Keep both addresses even for equal content: each has different provenance.
    const label = !prior.content || !entry.content ? t("progress unverified", "进度待核实")
      : isDeepStrictEqual(prior.content, entry.content)
      ? t("same content", "内容相同") : t("different definition or progress", "定义或进度有差异");
    for (const row of [prior, entry]) row.summary = `${label} · ${row.summary}`;
  }
  return result;
}

const PAGE = 20;
class ProjectList {
  entries: ProjectEntry[] = [];
  selected = 0;
  query = "";
  private all: ProjectEntry[] = [];
  constructor(private readonly load: () => ProjectEntry[]) { this.refresh(); }
  refresh() { this.all = this.load(); this.filter(this.query); }
  filter(query: string) {
    const focus = this.entries[this.selected]?.id;
    this.query = query;
    const needle = query.trim().toLowerCase();
    this.entries = this.all.filter(item => `${item.title} ${item.summary}`.toLowerCase().includes(needle));
    this.selected = Math.max(0, this.entries.findIndex(item => item.id === focus));
  }
  move(delta: number) { this.selected = Math.max(0, Math.min(this.entries.length - 1, this.selected + delta)); }
  get start() { return Math.floor(this.selected / PAGE) * PAGE; }
  get page() { return this.entries.slice(this.start, this.start + PAGE); }
  get position() { return `${this.entries.length ? this.selected + 1 : 0}/${this.entries.length} ${clean(this.query)}`; }
}

class WorkflowProjectComponent {
  private search?: string;
  private detail = false;
  private offset = 0;
  private maxOffset = 0;
  constructor(private readonly tui: TUI, private readonly list: ProjectList, private readonly alive: () => boolean,
    private readonly accent: (text: string) => string, private readonly done: () => void) {}
  invalidate() {}
  handleInput(data: string) {
    if (!this.alive()) return this.done();
    const delta = matchesKey(data, "up") || matchesKey(data, "k") ? -1 : matchesKey(data, "down") || matchesKey(data, "j") ? 1
      : matchesKey(data, "pageup") ? -PAGE : matchesKey(data, "pagedown") ? PAGE : 0;
    if (this.search !== undefined) {
      if (matchesKey(data, "escape")) this.search = undefined;
      else if (matchesKey(data, "enter")) { this.list.filter(this.search); this.search = undefined; }
      else if (matchesKey(data, "backspace")) this.search = Array.from(this.search).slice(0, -1).join("");
      else if (!/[\p{Cc}\p{Cf}]/u.test(data)) this.search += data;
    } else if (matchesKey(data, "escape") || matchesKey(data, "q")) {
      if (!this.detail) return this.done();
      this.detail = false;
    } else if (matchesKey(data, "enter") && this.list.entries.length) { this.detail = !this.detail; this.offset = 0; }
    else if (matchesKey(data, "r")) { this.list.refresh(); this.detail = false; }
    else if (this.detail) this.offset = Math.max(0, Math.min(this.maxOffset, this.offset + delta));
    else if (matchesKey(data, "/")) this.search = "";
    else this.list.move(matchesKey(data, "end") ? Infinity : matchesKey(data, "home") ? -Infinity : delta);
    this.tui.requestRender();
  }
  render(width: number): string[] {
    if (!this.alive() || width < 1) return [];
    const hint = this.search !== undefined ? '/ ' + Array.from(this.search).slice(-Math.max(1, Math.floor((width - 20) / 2))).join('') + ' · Enter · Esc'
      : this.detail ? t("↑↓ PgUp/PgDn scroll · Esc back", "↑↓ PgUp/PgDn 滚动 · Esc 返回")
      : t("↑↓ PgUp/PgDn · / filter · r refresh · Enter details · Esc back", "↑↓ 翻页 PgUp/PgDn · / 筛选 · r 刷新 · Enter 详情 · Esc 返回");
    const { header, footer, height } = workflowFrame(`${t("Project workflow library · read only", "项目工作流库 · 只读")} · ${this.list.position}`, hint, this.tui.terminal.rows, width, this.accent);
    const narrow = width < 88;
    const detailWidth = narrow ? width : Math.max(1, Math.floor(width / 2) - 2);
    const lines = this.list.page.map((entry, index) => wrapTextWithAnsi(`${index + this.list.start === this.list.selected ? "> " : "  "}${entry.title} · ${entry.summary}`, this.detail ? detailWidth : width));
    const start = lines.slice(0, this.list.selected - this.list.start).flat().length;
    const list = lines.flat().slice(start, start + height);
    if (!this.detail) return [...header, ...list, ...footer];
    const entry = this.list.entries[this.list.selected]!;
    const detail = entry.detail.flatMap(line => wrapTextWithAnsi(line, detailWidth));
    this.maxOffset = Math.max(0, detail.length - height);
    const shown = detail.slice(Math.min(this.offset, this.maxOffset), Math.min(this.offset, this.maxOffset) + height);
    const body = narrow ? shown : Array.from({ length: Math.max(shown.length, Math.min(height, list.length)) }, (_, i) => {
      const left = list[i] ?? "";
      return `${left}${" ".repeat(Math.max(0, detailWidth - visibleWidth(left)))} │ ${shown[i] ?? ""}`;
    });
    return [...header, ...body, ...footer];
  }
}

/** Browse project-owned definitions, templates and managed reports without deriving or controlling work. */
export async function showWorkflowProject(ctx: ExtensionContext, kind: WorkflowProjectKind, workflows: Workflows,
  alive: () => boolean): Promise<void> {
  if (!ctx.hasUI || !ctx.ui || !alive()) return;
  const session = (() => { try { return ctx.sessionManager?.getSessionId?.(); } catch { return undefined; } })();
  try {
    if (workflows.getDynamicHost()?.isWorker()) {
      ctx.ui.notify(t("Project workflow browsing is available only from the trusted main session.", "项目工作流浏览仅允许受信任主会话使用。"), "warning");
      return;
    }
    if (!session || !ctx.isProjectTrusted()) {
      ctx.ui.notify(t("Trusted project access is unavailable; nothing was read.", "可信项目访问不可用；未读取任何内容。"), "warning");
      return;
    }
  } catch {
    ctx.ui.notify(t("Trusted project access is unavailable; nothing was read.", "可信项目访问不可用；未读取任何内容。"), "warning");
    return;
  }
  disposeWorkflowProject();
  const controller = new AbortController();
  let mounted = false, close: (() => void) | undefined;
  const release = () => {
    if (current !== release) return;
    current = undefined;
    clearInterval(watch);
    controller.abort();
    try { close?.(); } catch { /* host closed */ }
    if (mounted) try { ctx.ui.setWidget(WORKFLOW_PROJECT_WIDGET, undefined, widgetOptions); } catch { /* detached */ }
  };
  current = release;
  let project: string;
  try { project = canonicalClaimPath(ctx.cwd); } catch { current = undefined; return; }
  const valid = () => {
    try {
      return current === release && alive() && ctx.sessionManager.getSessionId() === session && currentTrust(ctx)
        && canonicalClaimPath(ctx.cwd) === project && !workflows.getDynamicHost()?.isWorker();
    } catch { return false; }
  };
  const watch = setInterval(() => { if (!valid()) release(); }, 500);
  watch.unref?.();
  const publish = (lines: string[]) => {
    if (!valid()) return;
    if (typeof ctx.ui.setWidget === "function") {
      mounted = true;
      try { ctx.ui.setWidget(WORKFLOW_PROJECT_WIDGET, lines, widgetOptions); return; } catch { /* Fall back to plain RPC text. */ }
    }
    // Standard RPC hosts may offer selection without widget frames; keep the same plain text readable.
    try { ctx.ui.notify?.(lines.join("\n"), "info"); } catch { /* display is optional */ }
  };
  try {
    if (!valid()) return;
    const list = new ProjectList(() => valid() ? readEntries(ctx, kind, workflows, session) : []);
    if (!valid()) return;
    if (!list.entries.length) {
      ctx.ui.notify(t("No accessible definitions, templates or managed reports here; not a complete run history.", "此目录未找到可读定义、模板或受管报告；这里不是完整运行历史。"), "info");
      return;
    }
    if (supportsCustomUi(ctx)) {
      await ctx.ui.custom<undefined>((tui, theme, _keys, done) => {
        close = () => done(undefined);
        return new WorkflowProjectComponent(tui, list, valid, text => theme.fg("accent", text), close);
      });
      close = undefined;
      return;
    }
    const next = t("Next page", "下一页"), previous = t("Previous page", "上一页");
    const filter = t("Filter title / ID", "筛选标题／标识"), refresh = t("Refresh", "刷新");
    while (valid()) {
      const labels = list.page.map((entry, i) => clean(`${i + list.start + 1}. ${entry.title} · ${entry.summary}`));
      const options = [...labels, ...(list.start ? [previous] : []), ...(list.start + PAGE < list.entries.length ? [next] : []),
        ...(typeof ctx.ui.input === "function" ? [filter] : []), refresh];
      publish([t("Project workflow library · read only", "项目工作流库 · 只读"),
        t("Use an explicit command or allowed ordinary chat to reuse an item; this view never creates or starts work.", "请通过明确命令或允许的普通对话复用；此视图不会创建或启动工作。"),
        ...labels]);
      const choice = await ctx.ui.select(`${t("Project workflow items", "项目工作流项目")} · ${list.position}`, options, { signal: controller.signal });
      if (!valid() || !choice) break;
      if (choice === refresh) { list.refresh(); continue; }
      if (choice === filter) {
        const value = await ctx.ui.input(filter, list.query, { signal: controller.signal });
        if (valid() && value !== undefined) list.filter(value);
        continue;
      }
      if (choice === next || choice === previous) { list.selected = list.start + (choice === next ? PAGE : -PAGE); continue; }
      const index = labels.indexOf(choice);
      if (index < 0) break;
      list.selected = list.start + index;
      const entry = list.entries[list.selected]!;
      publish([entry.title, ...entry.detail,
        t("Report index note: only reports in .pi/forge/reports are enumerated; configured custom paths cannot be listed by the current read API.", "报告索引说明：这里只枚举 .pi/forge/reports 下的报告；当前只读 API 无法列出自定义配置路径。")]);
      const back = await ctx.ui.select(entry.title, [t("Back", "返回")], { signal: controller.signal });
      if (!valid() || !back) break;
    }
  } catch { /* Read-only browsing is optional and never changes workflow state. */ }
  finally { release(); }
}

export function disposeWorkflowProject() { current?.(); }
