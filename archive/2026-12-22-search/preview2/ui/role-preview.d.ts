import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { type Component, type TUI } from "./tui-shim.js";
export interface BoundedDiffResult {
    lines: string[];
    fallback: boolean;
    fallbackReason?: string;
    added: number;
    removed: number;
}
export declare function buildBoundedDiff(oldText: string | undefined, newText: string | undefined, limits?: {
    maxLinesPerSide: number;
    maxCells: number;
}): BoundedDiffResult;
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
export declare function buildPreviewFingerprint(parts: Record<string, unknown>): string;
export declare function createPreviewModel(input: Omit<PreviewModel, "diff"> & {
    diff?: BoundedDiffResult;
}): PreviewModel;
export declare function previewSummaryText(model: PreviewModel): string[];
export type PreviewTab = "summary" | "diff" | "full";
export type PreviewResult = {
    action: "confirm";
    unverifiedConfirmed: boolean;
} | {
    action: "back";
};
export declare class PreviewComponent implements Component {
    private tui;
    private model;
    private onResult;
    private tab;
    private scrollOffset;
    private wrappedCache;
    private closed;
    private notice;
    private noticeKind;
    constructor(tui: TUI, model: PreviewModel, onResult: (result: PreviewResult | undefined) => void);
    private contentLines;
    private wrapped;
    private switchTab;
    handleInput(data: string): void;
    private viewport;
    private maxScroll;
    render(width: number): string[];
    invalidate(): void;
}
export declare function previewOverlayOptions(): {
    width: `${number}%`;
    maxHeight: `${number}%`;
    anchor: "top-left";
};
export declare function showRolePreview(ctx: ExtensionCommandContext, model: PreviewModel): Promise<PreviewResult | undefined>;
