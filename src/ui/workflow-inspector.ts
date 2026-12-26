import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, visibleWidth, wrapTextWithAnsi, type TUI } from "./tui-shim.js";
import { supportsCustomUi } from "./host-capability.js";
import { t } from "../i18n.js";
import type { Inspection } from "../forge/workflows/inspector.js";

export const WORKFLOW_INSPECTOR_WIDGET = "pi-forge-workflow-inspector";
const title = () => t("Workflow inspector", "工作流检视");
const details = (view: Inspection, index: number) => {
  const n = view.nodes[index];
  return [`${t("Details", "详情")} ${n.id}`, n.summary, ...n.detail];
};
const list = (view: Inspection, narrow: boolean, index = -1) => view.nodes.map((n, i) =>
  `${index === i ? "> " : "  "}${"  ".repeat(Math.min(5, n.depth))}${narrow ? "" : "├─ "}${n.summary}`);

class InspectorComponent {
  private selected = 0;
  private detail = false;
  private offset = 0;
  private maxOffset = 0;
  constructor(private readonly tui: TUI, private readonly view: Inspection, private readonly alive: () => boolean,
    private readonly accent: (text: string) => string, private readonly done: () => void) {}
  invalidate() {}
  handleInput(data: string) {
    if (!this.alive()) return this.done();
    const delta = matchesKey(data, "up") || matchesKey(data, "k") ? -1 : matchesKey(data, "down") || matchesKey(data, "j") ? 1 : 0;
    if (matchesKey(data, "escape") || matchesKey(data, "q")) {
      if (!this.detail) return this.done();
      this.detail = false;
    } else if (matchesKey(data, "enter")) {
      this.detail = !this.detail;
      this.offset = 0;
    } else if (this.detail) this.offset = Math.min(this.maxOffset, Math.max(0, this.offset + delta));
    else this.selected = Math.max(0, Math.min(this.view.nodes.length - 1, this.selected + delta));
    this.tui.requestRender();
  }
  render(width: number) {
    if (!this.alive() || width < 1) return [];
    const wrap = (s: string) => wrapTextWithAnsi(s, width);
    const header = wrap(`${title()} · ${this.view.title}`).map(this.accent);
    const help = wrap(t("↑↓ select/scroll · Enter details · Esc back", "↑↓ 选择/滚动 · Enter 详情 · Esc 返回"));
    const height = Math.max(1, this.tui.terminal.rows - header.length - help.length - 1);
    const narrow = width < 88;
    const side = !narrow && this.detail;
    const left = side ? Math.floor(width / 2) - 2 : width;
    const groups = list(this.view, narrow, this.selected).map(s => wrapTextWithAnsi(s, left));
    const start = Math.max(0, groups.slice(0, this.selected).flat().length - Math.floor(height / 3));
    let body = groups.flat().slice(start, start + height);
    if (this.detail) {
      const full = details(this.view, this.selected).flatMap(s => wrapTextWithAnsi(s, side ? width - left - 3 : width));
      this.maxOffset = Math.max(0, full.length - height);
      const right = full.slice(Math.min(this.offset, this.maxOffset), Math.min(this.offset, this.maxOffset) + height);
      body = side ? Array.from({ length: Math.max(body.length, right.length) }, (_, i) => {
        const text = body[i] ?? "";
        return text + " ".repeat(Math.max(0, left - visibleWidth(text))) + " │ " + (right[i] ?? "");
      }) : right;
    }
    return [...header, ...body, ...help.map(this.accent)];
  }
}

/** One explicit read per opening. Never let an older menu clear the next session's widget. */
let current: (() => void) | undefined;
export function disposeWorkflowInspector() { current?.(); }
export async function showWorkflowInspector(ctx: ExtensionCommandContext, read: (() => Inspection[]) | undefined,
  alive: () => boolean): Promise<void> {
  if (!ctx.hasUI || !ctx.ui || !alive()) return;
  disposeWorkflowInspector();
  const controller = new AbortController();
  let mounted = false, close: (() => void) | undefined;
  const release = () => {
    if (current !== release) return;
    current = undefined;
    controller.abort();
    try { close?.(); } catch { /* host closed */ }
    if (mounted) try { ctx.ui.setWidget(WORKFLOW_INSPECTOR_WIDGET, undefined, { placement: "aboveEditor" }); } catch { /* detached */ }
  };
  current = release;
  const valid = () => current === release && alive();
  const select = (prompt: string, options: string[]) => ctx.ui.select(prompt, options, { signal: controller.signal });
  const publish = (lines: string[]) => {
    if (!valid() || typeof ctx.ui.setWidget !== "function") return;
    mounted = true;
    ctx.ui.setWidget(WORKFLOW_INSPECTOR_WIDGET, lines, { placement: "aboveEditor" });
  };
  try {
    const views = read?.().filter(v => v?.nodes?.length) ?? [];
    if (!valid()) return;
    if (!views.length) {
      if (ctx.mode === "rpc") mounted = true;
      ctx.ui.notify(t("No workflow to inspect", "暂无可检视的工作流"), "info");
      return;
    }
    const labels = views.map((v, i) => `${i + 1}. ${v.title}`);
    const view = views.length === 1 ? views[0] : views[labels.indexOf(await select(title(), labels) ?? "")];
    if (!valid() || !view) return;
    if (supportsCustomUi(ctx)) {
      await ctx.ui.custom<undefined>((tui, theme, _keys, done) => {
        close = () => done(undefined);
        return new InspectorComponent(tui, view, valid, s => theme.fg("accent", s), close);
      }, { overlay: true, overlayOptions: { anchor: "top-left", width: "100%", maxHeight: "100%" } });
      close = undefined;
      return;
    }
    const nodes = view.nodes.map((n, i) => `${i + 1}. ${n.id}`);
    const lines = [view.title, ...list(view, true)];
    while (valid()) {
      publish(lines);
      const index = nodes.indexOf(await select(title(), nodes) ?? "");
      if (!valid() || index < 0) break;
      const text = details(view, index);
      publish([...lines, ...text]);
      await select(mounted ? text[0] : text.join("\n"), [t("Back", "返回")]);
    }
  } catch { /* Optional display. Never change workflow control or surface raw errors. */ }
  finally { release(); }
}
