/**
 * Preview, bounded diff, and confirmation-binding helpers.
 *
 * Preview content is pure data; the custom component only scrolls/tabs and
 * returns an intent. Confirmation must be revalidated against the fingerprint
 * (candidate, baseline, target, trust/cwd, capability) before any write.
 */
import { createHash } from "node:crypto";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  matchesKey,
  type TUI,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "./tui-shim.js";
import { isExplicitNonTui, notifyNativeTuiOnly } from "./host-capability.js";
import { t } from "../i18n.js";

export interface BoundedDiffResult {
  lines: string[];
  fallback: boolean;
  fallbackReason?: string;
  added: number;
  removed: number;
}

const DIFF_LIMITS = {
  maxLinesPerSide: 1200,
  maxCells: 1_000_000,
};

function normalizeLines(text: string): string[] {
  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  // A trailing newline is represented as an explicit empty final line by
  // split; remove it so line counts describe actual lines rather than a
  // phantom blank.
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

export function buildBoundedDiff(
  oldText: string | undefined,
  newText: string | undefined,
  limits = DIFF_LIMITS,
): BoundedDiffResult {
  const oldLines = oldText ? normalizeLines(oldText) : [];
  const newLines = newText ? normalizeLines(newText) : [];
  if (
    oldLines.length > limits.maxLinesPerSide ||
    newLines.length > limits.maxLinesPerSide ||
    oldLines.length * newLines.length > limits.maxCells
  ) {
    const lines: string[] = [
      t(`Detailed line diff omitted (resource limit: ${oldLines.length} old lines × ${newLines.length} new lines).`, `详细行差异已省略（资源限制：旧 ${oldLines.length} 行 × 新 ${newLines.length} 行）。`),
      t("Full baseline and candidate content follow below for manual review:", "以下为完整基线与候选项内容，供人工查看："),
      "",
      t("--- baseline content ---", "--- 基线内容 ---"),
      ...(oldText ? oldText.split(/\r?\n/) : [t("(no previous file)", "（无旧文件）")]),
      "",
      t("+++ candidate content +++", "+++ 候选内容 +++"),
      ...(newText ? newText.split(/\r?\n/) : [t("(file will be deleted)", "（文件将被删除）")]),
    ];
    return {
      lines,
      fallback: true,
      fallbackReason: t("Diff exceeds line/DP resource bounds; showing complete old/new content instead.", "差异超出资源边界；改为显示完整旧/新内容。"),
      added: 0,
      removed: 0,
    };
  }
  const n = oldLines.length;
  const m = newLines.length;
  // LCS DP with Uint32Array rows keeps this predictable for bounded inputs.
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    const row = dp[i];
    const nextRow = dp[i + 1];
    for (let j = m - 1; j >= 0; j--) {
      row[j] = oldLines[i] === newLines[j] ? nextRow[j + 1] + 1 : Math.max(nextRow[j], row[j + 1]);
    }
  }
  const ops: Array<{ kind: " " | "-" | "+"; line: string }> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (oldLines[i] === newLines[j]) {
      ops.push({ kind: " ", line: oldLines[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ kind: "-", line: oldLines[i] });
      i++;
    } else {
      ops.push({ kind: "+", line: newLines[j] });
      j++;
    }
  }
  while (i < n) ops.push({ kind: "-", line: oldLines[i++] });
  while (j < m) ops.push({ kind: "+", line: newLines[j++] });
  let added = 0;
  let removed = 0;
  const lines = ops.map((op) => {
    if (op.kind === "+") added++;
    if (op.kind === "-") removed++;
    return `${op.kind}${op.line}`;
  });
  if (!lines.length) lines.push(t("(no textual difference)", "（无文本差异）"));
  return { lines, fallback: false, added, removed };
}

export interface PreviewModel {
  operation: string;
  roleName: string;
  targetLabel: string;
  summaryLines: string[];
  oldContent?: string;
  newContent?: string;
  deleted?: boolean;
  canSave: boolean;
  requiresUnverifiedConfirm: boolean;
  blockingErrors: string[];
  warnings: string[];
  fingerprint: string;
  diff?: BoundedDiffResult;
}

export function buildPreviewFingerprint(parts: Record<string, unknown>): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

export function createPreviewModel(input: Omit<PreviewModel, "diff"> & { diff?: BoundedDiffResult }): PreviewModel {
  return {
    ...input,
    diff: input.diff ?? buildBoundedDiff(input.oldContent, input.newContent),
  };
}

export function previewSummaryText(model: PreviewModel): string[] {
  return [
    t(`Operation: ${model.operation}`, `操作：${model.operation}`),
    t(`Role: ${model.roleName}`, `角色：${model.roleName}`),
    t(`Target: ${model.targetLabel}`, `目标：${model.targetLabel}`),
    ...model.summaryLines,
    ...(model.blockingErrors.length
      ? ["", t("BLOCKING ERRORS:", "阻塞错误："), ...model.blockingErrors.map((line) => t(`ERROR: ${line}`, `错误：${line}`))]
      : []),
    ...(model.warnings.length
      ? ["", t("WARNINGS / UNVERIFIED:", "警告 / 未验证："), ...model.warnings.map((line) => t(`WARNING: ${line}`, `警告：${line}`))]
      : []),
    ...(model.canSave
      ? [
          "",
          model.requiresUnverifiedConfirm
            ? t("Unverified configuration: press u to explicitly confirm and save, Esc to return.", "未验证配置：按 u 明确确认并保存，按 Esc 返回。")
            : t("Press Enter to confirm and save, Esc to return and edit.", "按 Enter 确认并保存，按 Esc 返回编辑。"),
        ]
      : ["", t("Saving is blocked; fix the errors above and return to the editor.", "保存被阻止；请修复上述错误并返回编辑器。")]),
  ];
}

export type PreviewTab = "summary" | "diff" | "full";

export type PreviewResult =
  | { action: "confirm"; unverifiedConfirmed: boolean }
  | { action: "back" };

export class PreviewComponent implements Component {
  private tab: PreviewTab = "summary";
  private scrollOffset = 0;
  private wrappedCache: { width: number; tab: PreviewTab; lines: string[] } | undefined;
  private closed = false;
  private notice = "";
  private noticeKind: "" | "blocked" | "unverified" = "";

  constructor(
    private tui: TUI,
    private model: PreviewModel,
    private onResult: (result: PreviewResult | undefined) => void,
  ) {}

  private contentLines(): string[] {
    if (this.tab === "summary") return previewSummaryText(this.model);
    if (this.tab === "diff") return this.model.diff?.lines ?? [t("(no diff available)", "（无可用差异）")];
    if (this.model.newContent !== undefined) return this.model.newContent.split(/\r?\n/);
    if (this.model.deleted) return [t("(file will be deleted; no candidate content)", "（文件将被删除；无候选内容）")];
    return [t("(no candidate content)", "（无候选内容）")];
  }

  private wrapped(width: number): string[] {
    const safeWidth = Math.max(10, width - 2);
    if (this.wrappedCache && this.wrappedCache.width === safeWidth && this.wrappedCache.tab === this.tab) {
      return this.wrappedCache.lines;
    }
    const content = this.contentLines();
    const lines: string[] = [];
    for (const line of content) {
      if (line.length === 0) {
        lines.push("");
        continue;
      }
      const pieces = wrapTextWithAnsi(line, safeWidth);
      if (pieces.length === 0) lines.push("");
      else for (const piece of pieces) lines.push(truncateToWidth(piece, safeWidth));
    }
    this.wrappedCache = { width: safeWidth, tab: this.tab, lines };
    return lines;
  }

  private switchTab(tab: PreviewTab): void {
    if (this.tab === tab) return;
    this.tab = tab;
    this.scrollOffset = 0;
    this.notice = "";
    this.noticeKind = "";
  }

  handleInput(data: string): void {
    if (this.closed) return;
    if (matchesKey(data, "escape")) {
      this.closed = true;
      this.onResult({ action: "back" });
      return;
    }
    if (matchesKey(data, "tab") || matchesKey(data, "right")) {
      this.switchTab(this.tab === "summary" ? "diff" : this.tab === "diff" ? "full" : "summary");
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, "left")) {
      this.switchTab(this.tab === "summary" ? "full" : this.tab === "diff" ? "summary" : "diff");
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, "s") || matchesKey(data, "1")) {
      this.switchTab("summary");
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, "d") || matchesKey(data, "2")) {
      this.switchTab("diff");
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, "f") || matchesKey(data, "3")) {
      this.switchTab("full");
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, "up") || matchesKey(data, "k")) {
      this.scrollOffset = Math.max(0, this.scrollOffset - 1);
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, "down") || matchesKey(data, "j")) {
      this.scrollOffset = Math.min(this.maxScroll(), this.scrollOffset + 1);
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, "pageUp")) {
      this.scrollOffset = Math.max(0, this.scrollOffset - Math.max(1, this.viewport()));
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, "pageDown")) {
      this.scrollOffset = Math.min(this.maxScroll(), this.scrollOffset + Math.max(1, this.viewport()));
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, "home")) {
      this.scrollOffset = 0;
      this.notice = "";
      this.noticeKind = "";
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, "end")) {
      this.scrollOffset = Math.max(0, this.wrappedCache?.lines.length ? this.maxScroll() : 0);
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, "enter") || matchesKey(data, "return") || matchesKey(data, "u")) {
      if (!this.model.canSave) {
        this.notice = t(
          `Cannot save: ${this.model.blockingErrors.join("; ") || "validation errors"}`,
          `无法保存：${this.model.blockingErrors.join("; ") || "校验错误"}`,
        );
        this.noticeKind = "blocked";
        this.tui.requestRender();
        return;
      }
      if (this.model.requiresUnverifiedConfirm && !matchesKey(data, "u")) {
        this.notice = t(
          "Unverified configuration: press u to explicitly confirm saving unverified settings, or Esc to return.",
          "未验证配置：按 u 明确确认保存未验证设置，或按 Esc 返回。",
        );
        this.noticeKind = "unverified";
        this.tui.requestRender();
        return;
      }
      this.closed = true;
      this.onResult({ action: "confirm", unverifiedConfirmed: matchesKey(data, "u") || !this.model.requiresUnverifiedConfirm });
    }
  }

  private viewport(): number {
    const rows = this.tui?.terminal?.rows ?? 24;
    return Math.max(3, rows - 6);
  }

  private maxScroll(): number {
    const total = this.wrappedCache?.lines.length ?? 0;
    return Math.max(0, total - this.viewport());
  }

  render(width: number): string[] {
    const safeWidth = Math.max(12, width - 2);
    const wrapped = this.wrapped(width);
    const maxScroll = Math.max(0, wrapped.length - this.viewport());
    this.scrollOffset = Math.max(0, Math.min(maxScroll, this.scrollOffset));
    const header = this.model.requiresUnverifiedConfirm
      ? t(`Preview — ${this.model.operation} ${this.model.roleName} — UNVERIFIED (u to confirm)`, `预览 — ${this.model.operation} ${this.model.roleName} — 未验证（按 u 确认）`)
      : t(`Preview — ${this.model.operation} ${this.model.roleName}`, `预览 — ${this.model.operation} ${this.model.roleName}`);
    const tabs = t(
      `[${this.tab === "summary" ? "*" : " "} Summary s] [${this.tab === "diff" ? "*" : " "} Diff d] [${this.tab === "full" ? "*" : " "} Full content f]`,
      `[${this.tab === "summary" ? "*" : " "} 摘要 s] [${this.tab === "diff" ? "*" : " "} 差异 d] [${this.tab === "full" ? "*" : " "} 完整内容 f]`,
    );
    const range = wrapped.length
      ? `${this.scrollOffset + 1}-${Math.min(wrapped.length, this.scrollOffset + this.viewport())}/${wrapped.length}`
      : "";
    const rangePrefix = range ? `${range} · ` : "";
    const blockedNotice = this.noticeKind === "blocked";
    const unverifiedNotice = this.noticeKind === "unverified";
    const footerCandidates = blockedNotice
      ? [
          t(
            `Cannot save (${this.model.blockingErrors.length || 1} blocking ${this.model.blockingErrors.length === 1 ? "error" : "errors"}) · Esc back · s/d/f · ↑↓ PgDn`,
            `无法保存（${this.model.blockingErrors.length || 1} 个阻塞错误）· Esc 返回 · s/d/f · ↑↓ PgDn`,
          ),
          t(`Cannot save (${this.model.blockingErrors.length || 1}) · Esc back · ↑↓ PgDn`, `无法保存（${this.model.blockingErrors.length || 1}）· Esc 返回 · ↑↓ PgDn`),
          t("Cannot save · Esc back", "无法保存 · Esc 返回"),
        ]
      : unverifiedNotice
        ? [
            t("Unverified — press u to explicitly confirm · Esc back · s/d/f · ↑↓ PgDn", "未验证 — 按 u 明确确认 · Esc 返回 · s/d/f · ↑↓ PgDn"),
            t("Unverified — press u to explicitly confirm · Esc back", "未验证 — 按 u 明确确认 · Esc 返回"),
            t("Unverified — u confirm · Esc back", "未验证 — u 确认 · Esc 返回"),
          ]
        : this.model.canSave
      ? [
          t(
            `${rangePrefix}${this.model.requiresUnverifiedConfirm ? "u confirm unverified" : "Enter confirm"}  Esc back  s/d/f tabs  ↑/↓/PgUp/PgDn scroll`,
            `${rangePrefix}${this.model.requiresUnverifiedConfirm ? "u 确认未验证" : "Enter 确认"}  Esc 返回  s/d/f 切换标签  ↑/↓/PgUp/PgDn 滚动`,
          ),
          t(
            `${rangePrefix}${this.model.requiresUnverifiedConfirm ? "u confirm" : "Enter confirm"} · Esc back · s/d/f · ↑↓ PgUp/PgDn`,
            `${rangePrefix}${this.model.requiresUnverifiedConfirm ? "u 确认" : "Enter 确认"} · Esc 返回 · s/d/f · ↑↓ PgUp/PgDn`,
          ),
          t(
            `${rangePrefix}${this.model.requiresUnverifiedConfirm ? "u confirm" : "Enter confirm"} · Esc · s/d/f · ↑↓ PgDn`,
            `${rangePrefix}${this.model.requiresUnverifiedConfirm ? "u 确认" : "Enter 确认"} · Esc · s/d/f · ↑↓ PgDn`,
          ),
          t("Esc back · ↑↓ PgUp/PgDn", "Esc 返回 · ↑↓ PgUp/PgDn"),
        ]
      : [
          t(`${rangePrefix}Saving blocked — Esc back  s/d/f  ↑/↓/PgUp/PgDn`, `${rangePrefix}保存被阻止 — Esc 返回  s/d/f  ↑/↓/PgUp/PgDn`),
          t(`${rangePrefix}Blocked · Esc back · s/d/f · ↑↓ PgUp/PgDn`, `${rangePrefix}已阻止 · Esc 返回 · s/d/f · ↑↓ PgUp/PgDn`),
          t(`${rangePrefix}Blocked · Esc · ↑↓ PgDn`, `${rangePrefix}已阻止 · Esc · ↑↓ PgDn`),
          t("Esc back · ↑↓ PgUp/PgDn", "Esc 返回 · ↑↓ PgUp/PgDn"),
        ];
    const footer = footerCandidates.find((line) => visibleWidth(line) <= safeWidth) ?? footerCandidates[footerCandidates.length - 1];
    const lines: string[] = [
      truncateToWidth(header, safeWidth),
      truncateToWidth(tabs, safeWidth),
      ...(this.tab === "diff" && this.model.diff?.fallback
        ? [truncateToWidth(this.model.diff.fallbackReason ?? t("Diff fallback", "差异降级显示"), safeWidth)]
        : []),
    ];
    const body = wrapped.slice(this.scrollOffset, this.scrollOffset + this.viewport());
    if (!(this.tui as TUI & { forgeDock?: boolean }).forgeDock) while (body.length < this.viewport()) body.push("");
    lines.push(...body);
    lines.push(truncateToWidth(footer, safeWidth));
    return lines.map((line) => ` ${line}`);
  }

  invalidate(): void {
    this.wrappedCache = undefined;
  }
}

export function previewOverlayOptions(): {
  width: `${number}%`;
  maxHeight: `${number}%`;
  anchor: "top-left";
} {
  return { width: "100%", maxHeight: "95%", anchor: "top-left" };
}

export async function showRolePreview(
  ctx: ExtensionCommandContext,
  model: PreviewModel,
): Promise<PreviewResult | undefined> {
  if (!isExplicitNonTui(ctx) && typeof ctx.ui.custom === "function") {
    return await ctx.ui.custom<PreviewResult | undefined>(
      (tui, _theme, _kb, done) => new PreviewComponent(tui as TUI, model, done),
    );
  }
  if (typeof ctx.ui.select !== "function") {
    notifyNativeTuiOnly(ctx, t("Full preview and save confirmation", "完整预览与保存确认"));
    return undefined;
  }
  // Standard select fallback for RPC/minimal contexts: preserves explicit confirmation.
  const title = t(`Preview — confirm before save\n\n${previewSummaryText(model).join("\n")}\n\n${model.newContent ?? ""}`, `预览 — 保存前确认\n\n${previewSummaryText(model).join("\n")}\n\n${model.newContent ?? ""}`);
  const confirmSave = t("Confirm save", "确认保存");
  const confirmUnverified = t("Confirm unverified save", "确认未验证保存");
  const back = t("Back to editor", "返回编辑器");
  const options = model.canSave
    ? [model.requiresUnverifiedConfirm ? confirmUnverified : confirmSave, back]
    : [back];
  const choice = await ctx.ui.select(title, options);
  if (!choice || !options.includes(choice)) return undefined;
  if (choice === confirmSave) return { action: "confirm", unverifiedConfirmed: false };
  if (choice === confirmUnverified) return { action: "confirm", unverifiedConfirmed: true };
  return choice ? { action: "back" } : undefined;
}
