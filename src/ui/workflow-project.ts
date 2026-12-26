import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { canonicalClaimPath } from "../forge/ledger.js";
import { t } from "../i18n.js";
import { readWorkflowDelivery } from "../forge/workflows/markdown-delivery.js";
import { listProjectWorkflowFiles, publicProjectFile, type ProjectFile, type ProjectFileKind } from "../forge/workflows/project-workflow-files.js";
import { workflowPath } from "../forge/workflows/workflow-files.js";
import type { registerWorkflows } from "../forge/workflows/index.js";
import { matchesKey, visibleWidth, wrapTextWithAnsi, type TUI } from "./tui-shim.js";
import { supportsCustomUi } from "./host-capability.js";

export type WorkflowProjectKind = "crew" | "swarm" | "dynamic";
type Workflows = ReturnType<typeof registerWorkflows>;
type ProjectEntry = { id: string; title: string; summary: string; detail: string[] };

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
  return kind === requested;
}
function baseDetail(source: string, location?: string): string[] {
  return [
    `${t("Source", "来源")}: ${source}`,
    ...(location ? [`${t("Location", "位置")}: ${clean(location)}`] : []),
  ];
}

function projectFileEntries(project: string, kind: WorkflowProjectKind): ProjectEntry[] {
  project = canonicalClaimPath(project);
  const result: ProjectEntry[] = [];
  try {
    const probe = workflowPath(project, ".pi/forge/probe");
    if (!existsSync(path.dirname(probe))) return [];
  } catch {
    return [{ id: "project-files-unavailable", title: t("Project files unavailable", "项目文件不可用"),
      summary: t("The workflow directory cannot be read safely", "无法安全读取工作流目录"),
      detail: [t("No project files were changed.", "项目文件未被更改。") ] }];
  }
  for (const row of listProjectWorkflowFiles(project)) {
      if (!row.item || !selectedKind(row.item.kind, kind)) {
        const folder = kind === "crew" ? "crews" : kind === "swarm" ? "swarms" : "dynamic";
        const relative = row.path.replaceAll("\\", "/");
        if (row.error && (relative === `.pi/forge/${folder}` || relative.startsWith(`.pi/forge/${folder}/`))) {
          result.push({ id: `unreadable:${row.path}`, title: t("Unreadable project file", "项目文件不可读"),
            summary: t("The source could not be decoded", "来源无法解析"), detail: [...baseDetail(t("Project file", "项目文件"), row.path),
              t("Missing or invalid definition; inspect the source file directly.", "定义缺失或无效；请直接检查源文件。") ] });
        }
      continue;
    }
    const item = displayProjectFile(row.item);
    result.push({ id: key(item.kind, item.id, item.revision), title: clean(item.title || item.id),
      summary: clean(`${item.kind} · ${t("revision", "版本")} ${String(item.revision)} · ${item.id}`),
      detail: [...baseDetail(item.kind === "template" ? t("Project template", "项目模板") : t("Project file", "项目文件"), row.path),
        `${t("Missing items", "缺失项")}: ${item.pending?.length ? item.pending.map(clean).join("; ") : t("none recorded", "未记录")}`,
        `${t("Reuse", "复用")}: ${t("Creates a separate draft only after an explicit command or allowed ordinary chat; rebind source and review current permissions. No prior decision or run is carried over.", "只有通过明确命令或允许的普通对话才会另建草稿；需重新绑定来源并核对当前权限，不继承旧决定或运行。")}`,
        `${t("Definition", "定义")}:`, ...jsonLines(item.definition),
        ...(item.progress?.length ? [`${t("Verified progress", "已核实进度")}: ${item.progress.map(clean).join("; ")}`] : []),
        ...(item.pending?.length ? [`${t("Pending", "未决")}: ${item.pending.map(clean).join("; ")}`] : []),
      ] });
  }
  return result;
}

function projectDefinitionEntries(workflows: Workflows, project: string, kind: WorkflowProjectKind): ProjectEntry[] {
  project = canonicalClaimPath(project);
  const service = workflows.getLaunchService();
  if (!service) return [{ id: "definitions-unavailable", title: t("Project definitions unavailable", "项目定义不可用"),
    summary: t("Read service is not attached", "只读服务未连接"), detail: [t("No project definition data was read.", "未读取项目定义数据。") ] }];
  const result: ProjectEntry[] = [], seen = new Set<string>();
  let cursor: string | undefined;
  for (let pageNo = 0; pageNo < 50; pageNo++) {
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
      const identity = key(type, id, revision);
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
      const definition = publicProjectFile({ v: 1, kind: type, id, revision: Number.isSafeInteger(revision) ? revision : 0,
        title: objective,
        definition: { basis: envelope.basis, proposal: { ...proposal, objective } }, pending: ["new execution decision", "recheck source, roles, claims and checks"] } satisfies ProjectFile);
      const execution = record(row.lastExecution);
      const last = Object.keys(execution).length ? execution : undefined;
      result.push({ id: identity, title: clean(definition.title),
        summary: clean(`${type} · ${t("revision", "版本")} ${String(revision)} · ${id}${last?.state ? ` · ${last.state}` : ""}`),
        detail: [...baseDetail(t("Project definition store", "项目定义库")),
          `${t("Revision", "版本")}: ${String(revision)}`,
          `${t("Last record", "最后记录")}: ${last ? clean(JSON.stringify(last)) : t("none recorded", "未记录")}`,
          `${t("Rebind on reuse", "复用时重绑")}: ${strings(definition.pending).map(clean).join("; ")}`,
          `${t("Reuse", "复用")}: ${t("Explicit command or allowed ordinary chat only; creates an independent draft. This view never derives, starts, resumes, or takes over a run.", "只能通过明确命令或允许的普通对话复用，并创建独立草稿。此页不会派生、启动、恢复或接管运行。")}`,
          `${t("Definition", "定义")}:`, ...jsonLines(definition.definition),
        ] });
    }
    if (!page.nextCursor) break;
    if (page.nextCursor === cursor) break;
    cursor = page.nextCursor;
  }
  return result;
}

function templateEntries(workflows: Workflows, project: string, session: string, kind: WorkflowProjectKind): ProjectEntry[] {
  if (kind !== "dynamic") return [];
  let rows: unknown;
  try { rows = workflows.projectFileAction(session, "templates"); }
  catch { return [{ id: "templates-unavailable", title: t("Templates unavailable", "模板不可用"),
    summary: t("Current project read interface is unavailable", "当前项目只读接口不可用"), detail: [t("Template sources were not changed.", "模板来源未被修改。") ] }]; }
  if (!Array.isArray(rows)) return [];
    return rows.flatMap((raw): ProjectEntry[] => {
      const item = record(raw);
      const revision = typeof item.revision === "string" ? item.revision : "";
      if (!revision) return [];
      const isPersonal = item.scope === "personal";
      const scope = isPersonal ? t("Personal template", "个人模板") : t("Project template", "项目模板");
      const name = typeof item.name === "string" ? clean(item.name) : revision;
      let definition: ProjectFile | undefined;
      if (!isPersonal) {
        const row = listProjectWorkflowFiles(canonicalClaimPath(project)).find(entry => entry.item?.kind === "template" && entry.item.revision === revision);
        if (row?.item) definition = displayProjectFile(row.item);
      }
      return [{ id: key("template", revision, scope), title: clean(definition?.title || name),
        summary: clean(`${scope} · ${revision}`),
        detail: [...baseDetail(scope, definition ? ".pi/forge/templates" : undefined), `${t("Revision", "版本")}: ${revision}`,
          `${t("Missing items", "缺失项")}: ${definition?.pending?.length ? definition.pending.map(clean).join("; ") : t("new source and execution decision; parameters and bindings may need to be supplied", "需提供新来源和执行决定；可能需要重新提供参数与绑定")}`,
          `${t("Reuse", "复用")}: ${t("Use the explicit workflow command or allowed ordinary chat. Browsing this item does not load it into a draft.", "通过明确工作流命令或允许的普通对话复用；浏览不会把模板载入草稿。")}`,
          ...(definition ? [`${t("Definition", "定义")}:`, ...jsonLines(definition.definition)] : [...baseDetail(t("Project template", "项目模板"), ".pi/forge/templates")]),
          ...(definition?.pending?.length ? [`${t("Pending", "未决")}: ${definition.pending.map(clean).join("; ")}`] : []),
          ...(isPersonal ? [t("Personal template body is not exposed by the current read-only interface.", "当前只读接口不提供个人模板正文。") ] : []),
        ] }];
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
    const report = readWorkflowDelivery(project, chain, relative);
    if (report.status === "available") {
      result.push({ id: `report:${chain}`, title: clean(`${t("Report", "报告")} · ${chain}`),
        summary: clean(`${t("Managed delivery report", "受管交付报告")} · ${relative}`),
        detail: [...baseDetail(t("Project report", "项目报告"), relative),
          t("Read-only report; it does not resume or control the associated run.", "只读报告；不会恢复或控制关联运行。"),
          `${t("Content", "内容")}:`, ...clean(report.text).split("\n"),
        ] });
    } else {
      result.push({ id: `report:${chain}`, title: clean(`${t("Unavailable report", "报告不可用")} · ${chain}`),
        summary: t("Identity or managed section could not be verified", "无法验证身份或受管区块"),
        detail: [...baseDetail(t("Project report", "项目报告"), relative), t("Missing item: valid managed delivery section.", "缺失项：有效的受管交付区块。") ] });
    }
  }
  return result;
}

function readEntries(ctx: ExtensionContext, kind: WorkflowProjectKind, workflows: Workflows, session: string): ProjectEntry[] {
  const project = canonicalClaimPath(ctx.cwd);
  const files = projectFileEntries(project, kind);
  const definitions = projectDefinitionEntries(workflows, project, kind);
  // Project file mirrors are useful locations, but do not duplicate a matching database definition.
  const definitionKeys = new Set(definitions.map(item => item.id));
  const uniqueFiles = files.filter(item => !definitionKeys.has(item.id));
  return [...definitions, ...uniqueFiles, ...templateEntries(workflows, project, session, kind), ...reportEntries(project)];
}

class WorkflowProjectComponent {
  private selected = 0;
  private detail = false;
  private offset = 0;
  private maxOffset = 0;
  constructor(private readonly tui: TUI, private readonly entries: readonly ProjectEntry[], private readonly alive: () => boolean,
    private readonly accent: (text: string) => string, private readonly done: () => void) {}
  invalidate() {}
  handleInput(data: string) {
    if (!this.alive()) return this.done();
    const delta = matchesKey(data, "up") || matchesKey(data, "k") ? -1 : matchesKey(data, "down") || matchesKey(data, "j") ? 1 : 0;
    if (matchesKey(data, "escape") || matchesKey(data, "q")) {
      if (!this.detail) return this.done();
      this.detail = false;
    } else if (matchesKey(data, "enter")) { this.detail = !this.detail; this.offset = 0; }
    else if (this.detail) this.offset = Math.max(0, Math.min(this.maxOffset, this.offset + delta));
    else this.selected = Math.max(0, Math.min(this.entries.length - 1, this.selected + delta));
    this.tui.requestRender();
  }
  render(width: number): string[] {
    if (!this.alive() || width < 1) return [];
    const header = wrapTextWithAnsi(t("Project workflow library · read only", "项目工作流库 · 只读"), width).map(this.accent);
    const help = wrapTextWithAnsi(t("↑↓ select/scroll · Enter details · Esc back", "↑↓ 选择/滚动 · Enter 详情 · Esc 返回"), width);
    const height = Math.max(1, this.tui.terminal.rows - header.length - help.length - 1);
    const narrow = width < 88;
    const lines = this.entries.map((entry, index) => wrapTextWithAnsi(`${index === this.selected ? "> " : "  "}${entry.title} · ${entry.summary}`, width));
    const list = lines.flat();
    if (!this.detail) {
      const start = Math.max(0, Math.min(Math.max(0, list.length - height), lines.slice(0, this.selected).flat().length));
      return [...header, ...list.slice(start, start + height), ...help.map(this.accent)];
    }
    const entry = this.entries[this.selected]!;
    const detailWidth = narrow ? width : Math.max(1, Math.floor(width / 2) - 2);
    const detail = entry.detail.flatMap(line => wrapTextWithAnsi(line, detailWidth));
    this.maxOffset = Math.max(0, detail.length - height);
    const shown = detail.slice(Math.min(this.offset, this.maxOffset), Math.min(this.offset, this.maxOffset) + height);
    const body = narrow ? shown : Array.from({ length: Math.max(shown.length, Math.min(height, list.length)) }, (_, i) => {
      const left = list[i] ?? "";
      return `${left}${" ".repeat(Math.max(0, detailWidth - visibleWidth(left)))} │ ${shown[i] ?? ""}`;
    });
    return [...header, ...body, ...help.map(this.accent)];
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
    controller.abort();
    try { close?.(); } catch { /* host closed */ }
    if (mounted) try { ctx.ui.setWidget(WORKFLOW_PROJECT_WIDGET, undefined, widgetOptions); } catch { /* detached */ }
  };
  current = release;
  const valid = () => current === release && alive();
  const publish = (lines: string[]) => {
    if (!valid()) return;
    if (typeof ctx.ui.setWidget === "function") {
      mounted = true;
      ctx.ui.setWidget(WORKFLOW_PROJECT_WIDGET, lines, widgetOptions);
      return;
    }
    // Standard RPC hosts may offer selection without widget frames; keep the same plain text readable.
    try { ctx.ui.notify?.(lines.join("\n"), "info"); } catch { /* display is optional */ }
  };
  try {
    let entries: ProjectEntry[];
    try { entries = readEntries(ctx, kind, workflows, session); }
    catch { entries = [{ id: "project-read-unavailable", title: t("Project library unavailable", "项目库不可用"),
      summary: t("A read source could not be accessed", "某个只读来源不可访问"),
      detail: [t("The view did not change project files or workflow state.", "此视图未更改项目文件或工作流状态。") ] }]; }
    if (!valid()) return;
    if (!entries.length) {
      ctx.ui.notify(t("No project definitions, templates, or managed reports were found.", "未找到项目定义、模板或受管报告。"), "info");
      return;
    }
    if (supportsCustomUi(ctx)) {
      await ctx.ui.custom<undefined>((tui, theme, _keys, done) => {
        close = () => done(undefined);
        return new WorkflowProjectComponent(tui, entries, valid, text => theme.fg("accent", text), close);
      }, { overlay: true, overlayOptions: { anchor: "top-left", width: "100%", maxHeight: "100%" } });
      close = undefined;
      return;
    }
      const labels = entries.map((entry, index) => clean(`${index + 1}. ${entry.title} · ${entry.summary}`));
      while (valid()) {
        publish([t("Project workflow library · read only", "项目工作流库 · 只读"),
          t("Use an explicit command or allowed ordinary chat to reuse an item; this view never creates or starts work.", "请通过明确命令或允许的普通对话复用；此视图不会创建或启动工作。"),
          ...labels]);
      const choice = await ctx.ui.select(t("Project workflow items", "项目工作流项目"), labels, { signal: controller.signal });
      if (!valid() || !choice) break;
      const index = labels.indexOf(choice);
      if (index < 0) break;
      const entry = entries[index]!;
      publish([entry.title, ...entry.detail,
        t("Report index note: only reports in .pi/forge/reports are enumerated; configured custom paths cannot be listed by the current read API.", "报告索引说明：这里只枚举 .pi/forge/reports 下的报告；当前只读 API 无法列出自定义配置路径。")]);
      const back = await ctx.ui.select(entry.title, [t("Back", "返回")], { signal: controller.signal });
      if (!valid() || !back) break;
    }
  } catch { /* Read-only browsing is optional and never changes workflow state. */ }
  finally { release(); }
}

export function disposeWorkflowProject() { current?.(); }
