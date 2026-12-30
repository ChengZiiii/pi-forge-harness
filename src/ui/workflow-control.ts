import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, type TUI } from "./tui-shim.js";
import { supportsCustomUi } from "./host-capability.js";
import { WorkflowPage } from "./workflow-panel.js";
import { confirmWorkflowScope } from "./workflow-preview.js";
import { t } from "../i18n.js";

export type RunLimit = number | "unlimited" | undefined;
export type ProgressTask = { id: string; text: string; done: boolean };
export type ProgressSnapshot = { version: string; tasks: ProgressTask[]; editable: boolean };
export interface ProgressCallbacks {
  read(): Promise<ProgressSnapshot>;
  /** Must atomically recheck authorization and version while persisting all changes. */
  save(version: string, changes: ReadonlyArray<{ id: string; done: boolean }>): Promise<void>;
  alive(): boolean;
}
export interface RunControls {
  alive(): boolean;
  read(): Promise<{ title: string; details: string[]; actions: Array<{ id: string; label: string }>; limit: string }>;
  execute(id: string): Promise<void>;
  setLimit(value: RunLimit): Promise<void>;
}

/** Approves only the displayed version; caller must recheck the captured version after return. */
export const confirmPlanVersion = (ctx: ExtensionContext, title: string, fullPlanAndVersion: string, alive: () => boolean) =>
  confirmWorkflowScope(ctx, title, fullPlanAndVersion, alive);

export function progressChanges(original: ProgressSnapshot, edited: ReadonlyArray<ProgressTask>) {
  if (!original.editable) throw new Error("Plan is read-only");
  if (edited.length !== original.tasks.length || new Set(edited.map(x => x.id)).size !== edited.length) throw new Error("Invalid progress draft");
  return original.tasks.flatMap(task => {
    const next = edited.find(x => x.id === task.id);
    if (!next || next.text !== task.text) throw new Error("Invalid progress draft");
    return next.done === task.done ? [] : [{ id: task.id, done: next.done }];
  });
}

class ProgressEditor extends WorkflowPage {
  selected = 0;
  draft: ProgressTask[];
  constructor(private tui: TUI, private snapshot: ProgressSnapshot, private alive: () => boolean, private done: (draft?: ProgressTask[]) => void) {
    super(); this.draft = snapshot.tasks.map(x => ({ ...x }));
  }
  invalidate() {}
  handleInput(data: string) {
    if (!this.alive() || matchesKey(data, "escape")) return this.done();
    if (matchesKey(data, "up")) this.selected = Math.max(0, this.selected - 1);
    else if (matchesKey(data, "down")) this.selected = Math.min(this.draft.length - 1, this.selected + 1);
    else if (matchesKey(data, "pageUp")) this.selected = Math.max(0, this.selected - this.pageSize);
    else if (matchesKey(data, "pageDown")) this.selected = Math.min(this.draft.length - 1, this.selected + this.pageSize);
    else if (data === " " && this.snapshot.editable && this.draft[this.selected]) this.draft[this.selected]!.done = !this.draft[this.selected]!.done;
    else if (matchesKey(data, "enter") && this.snapshot.editable) return this.done(this.draft);
    this.tui.requestRender();
  }
  render(width: number) {
    return this.layout(this.tui.terminal.rows || 24, Math.max(1, width - 1), `${t("Plan progress · project file", "计划进度 · 项目原文")} · ${this.snapshot.version}`,
      this.draft.map((x, i) => `${i === this.selected ? ">" : " "} [${x.done ? "x" : " "}] ${x.text}`),
      [this.snapshot.editable ? t("Enter: save · Esc: discard", "Enter 保存 · Esc 放弃") : t("Read-only · Esc: back", "只读 · Esc 返回")],
      [t("↑↓/Page: select · Space: toggle", "↑↓/翻页 选择 · 空格 切换")], this.selected);
  }
}

export async function editPlanProgress(ctx: ExtensionContext, callbacks: ProgressCallbacks): Promise<"saved" | "cancelled"> {
  if (!ctx.hasUI || !callbacks.alive()) return "cancelled";
  const snapshot = await callbacks.read();
  if (!callbacks.alive()) return "cancelled";
  let draft: ProgressTask[] | undefined;
  if (supportsCustomUi(ctx)) {
    draft = await ctx.ui.custom<ProgressTask[] | undefined>((tui, _theme, _keys, done) => new ProgressEditor(tui, snapshot, callbacks.alive, done) );
  } else {
    draft = snapshot.tasks.map(x => ({ ...x }));
    while (callbacks.alive()) {
      const options = draft.map((x, i) => `${i + 1}. [${x.done ? "x" : " "}] ${x.text}`);
      const save = t("Save", "保存"), cancel = t("Cancel", "取消");
      const chosen = await ctx.ui.select(`${t("Plan progress · project file", "计划进度 · 项目原文")} · ${snapshot.version}`, [...options, ...(snapshot.editable ? [save] : []), cancel]);
      if (!chosen || chosen === cancel) return "cancelled";
      if (chosen === save && snapshot.editable) break;
      const index = options.indexOf(chosen);
      if (index >= 0 && snapshot.editable) draft[index]!.done = !draft[index]!.done;
    }
  }
  if (!draft || !callbacks.alive() || !snapshot.editable) return "cancelled";
  const changes = progressChanges(snapshot, draft);
  if (changes.length) await callbacks.save(snapshot.version, changes);
  return "saved";
}

export function parseRunLimit(input: string): Exclude<RunLimit, undefined> {
  if (input.trim().toLowerCase() === "unlimited") return "unlimited";
  if (!/^[1-9]\d*$/.test(input.trim())) throw new Error("Expected a positive integer or unlimited");
  const value = Number(input.trim());
  if (!Number.isSafeInteger(value)) throw new Error("Limit is not a safe integer");
  return value;
}

/** Explicit selection only; callbacks own session, authorization and atomic persistence. */
export async function showRunControls(ctx: ExtensionContext, callbacks: RunControls): Promise<void> {
  if (!ctx.hasUI) return;
  while (callbacks.alive()) {
    const view = await callbacks.read();
    if (!callbacks.alive()) return;
    const set = t("Adjust this run limit", "调整本次运行上限"), clear = t("Clear this run limit", "清除本次运行上限"), back = t("Back", "返回");
    const labels = view.actions.map(x => x.label);
    const action = await ctx.ui.select(`${view.title}\n${view.details.join("\n")}\n${view.limit}`, [...labels, set, clear, back]);
    if (!action || action === back || !callbacks.alive()) return;
    if (action === set) {
      const input = await ctx.ui.input(t("Positive integer or unlimited", "正整数或 unlimited"));
      if (input === undefined || !callbacks.alive()) continue;
      const limit = parseRunLimit(input);
      if (await ctx.ui.confirm(set, `${view.title}: ${limit}`) && callbacks.alive()) await callbacks.setLimit(limit);
    } else if (action === clear) {
      if (await ctx.ui.confirm(clear, view.title) && callbacks.alive()) await callbacks.setLimit(undefined);
    } else {
      const selected = view.actions[labels.indexOf(action)];
      if (selected && await ctx.ui.confirm(selected.label, view.title) && callbacks.alive()) await callbacks.execute(selected.id);
    }
  }
}
