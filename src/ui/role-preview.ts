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
      `Detailed line diff omitted (resource limit: ${oldLines.length} old lines × ${newLines.length} new lines).`,
      "Full baseline and candidate content follow below for manual review:",
      "",
      "--- baseline content ---",
      ...(oldText ? oldText.split(/\r?\n/) : ["(no previous file)"]),
      "",
      "+++ candidate content +++",
      ...(newText ? newText.split(/\r?\n/) : ["(file will be deleted)"]),
    ];
    return {
      lines,
      fallback: true,
      fallbackReason: "Diff exceeds line/DP resource bounds; showing complete old/new content instead.",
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
  if (!lines.length) lines.push("(no textual difference)");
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
    `Operation: ${model.operation}`,
    `Role: ${model.roleName}`,
    `Target: ${model.targetLabel}`,
    ...model.summaryLines,
    ...(model.blockingErrors.length
      ? ["", "BLOCKING ERRORS:", ...model.blockingErrors.map((line) => `ERROR: ${line}`)]
      : []),
    ...(model.warnings.length
      ? ["", "WARNINGS / UNVERIFIED:", ...model.warnings.map((line) => `WARNING: ${line}`)]
      : []),
    ...(model.canSave
      ? [
          "",
          model.requiresUnverifiedConfirm
            ? "Unverified configuration: press u to explicitly confirm and save, Esc to return."
            : "Press Enter to confirm and save, Esc to return and edit.",
        ]
      : ["", "Saving is blocked; fix the errors above and return to the editor."]),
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

  constructor(
    private tui: TUI,
    private model: PreviewModel,
    private onResult: (result: PreviewResult | undefined) => void,
  ) {}

  private contentLines(): string[] {
    if (this.tab === "summary") return previewSummaryText(this.model);
    if (this.tab === "diff") return this.model.diff?.lines ?? ["(no diff available)"];
    if (this.model.newContent !== undefined) return this.model.newContent.split(/\r?\n/);
    if (this.model.deleted) return ["(file will be deleted; no candidate content)"];
    return ["(no candidate content)"];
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
        this.notice = `Cannot save: ${this.model.blockingErrors.join("; ") || "validation errors"}`;
        this.tui.requestRender();
        return;
      }
      if (this.model.requiresUnverifiedConfirm && !matchesKey(data, "u")) {
        this.notice = "Unverified configuration: press u to explicitly confirm saving unverified settings, or Esc to return.";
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
      ? `Preview — ${this.model.operation} ${this.model.roleName} — UNVERIFIED (u to confirm)`
      : `Preview — ${this.model.operation} ${this.model.roleName}`;
    const tabs = `[${this.tab === "summary" ? "*" : " "} Summary s] [${this.tab === "diff" ? "*" : " "} Diff d] [${this.tab === "full" ? "*" : " "} Full content f]`;
    const range = wrapped.length
      ? `${this.scrollOffset + 1}-${Math.min(wrapped.length, this.scrollOffset + this.viewport())}/${wrapped.length}`
      : "";
    const rangePrefix = range ? `${range} · ` : "";
    const blockedNotice = this.notice.startsWith("Cannot save");
    const unverifiedNotice = this.notice.startsWith("Unverified");
    const footerCandidates = blockedNotice
      ? [
          `Cannot save (${this.model.blockingErrors.length || 1} blocking ${this.model.blockingErrors.length === 1 ? "error" : "errors"}) · Esc back · s/d/f · ↑↓ PgDn`,
          `Cannot save (${this.model.blockingErrors.length || 1}) · Esc back · ↑↓ PgDn`,
          "Cannot save · Esc back",
        ]
      : unverifiedNotice
        ? [
            "Unverified — press u to explicitly confirm · Esc back · s/d/f · ↑↓ PgDn",
            "Unverified — press u to explicitly confirm · Esc back",
            "Unverified — u confirm · Esc back",
          ]
        : this.model.canSave
      ? [
          `${rangePrefix}${this.model.requiresUnverifiedConfirm ? "u confirm unverified" : "Enter confirm"}  Esc back  s/d/f tabs  ↑/↓/PgUp/PgDn scroll`,
          `${rangePrefix}${this.model.requiresUnverifiedConfirm ? "u confirm" : "Enter confirm"} · Esc back · s/d/f · ↑↓ PgUp/PgDn`,
          `${rangePrefix}${this.model.requiresUnverifiedConfirm ? "u confirm" : "Enter confirm"} · Esc · s/d/f · ↑↓ PgDn`,
          "Esc back · ↑↓ PgUp/PgDn",
        ]
      : [
          `${rangePrefix}Saving blocked — Esc back  s/d/f  ↑/↓/PgUp/PgDn`,
          `${rangePrefix}Blocked · Esc back · s/d/f · ↑↓ PgUp/PgDn`,
          `${rangePrefix}Blocked · Esc · ↑↓ PgDn`,
          "Esc back · ↑↓ PgUp/PgDn",
        ];
    const footer = footerCandidates.find((line) => visibleWidth(line) <= safeWidth) ?? footerCandidates[footerCandidates.length - 1];
    const lines: string[] = [
      truncateToWidth(header, safeWidth),
      truncateToWidth(tabs, safeWidth),
      ...(this.tab === "diff" && this.model.diff?.fallback
        ? [truncateToWidth(this.model.diff.fallbackReason ?? "Diff fallback", safeWidth)]
        : []),
    ];
    const body = wrapped.slice(this.scrollOffset, this.scrollOffset + this.viewport());
    while (body.length < this.viewport()) body.push("");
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
  if (isExplicitNonTui(ctx)) {
    notifyNativeTuiOnly(ctx, "完整预览与保存确认");
    return undefined;
  }
  if (typeof ctx.ui.custom === "function") {
    return await ctx.ui.custom<PreviewResult | undefined>(
      (tui, _theme, _kb, done) => new PreviewComponent(tui as TUI, model, done),
      { overlay: true, overlayOptions: previewOverlayOptions() },
    );
  }
  // Fallback for minimal contexts: explicit select preserves confirmation intent.
  const title = `Preview — confirm before save\n\n${previewSummaryText(model).join("\n")}\n\n${model.newContent ?? ""}`;
  const options = model.canSave
    ? [model.requiresUnverifiedConfirm ? "Confirm unverified save" : "Confirm save", "Back to editor"]
    : ["Back to editor"];
  const choice = await ctx.ui.select(title, options);
  if (choice === "Confirm save" || choice === "Confirm unverified save") {
    return { action: "confirm", unverifiedConfirmed: choice === "Confirm unverified save" };
  }
  return choice ? { action: "back" } : undefined;
}
