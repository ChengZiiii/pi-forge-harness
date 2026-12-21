/**
 * External extensions panel: saved selection vs. effective scope.
 *
 * The panel offers three explicit modes (inherit allowed, none, specify
 * trusted), shows the effective value and restriction reasons, and returns
 * undefined on Esc/cancel so callers never mutate the draft. Native TUI uses
 * a custom single-panel component; RPC/minimal hosts use standard select and
 * input dialogs without invoking custom(), preserving explicit confirmation.
 */
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { DraftPermission } from "../forge/pool/role-draft.js";
import { type RoleExternalExtensionView } from "../forge/pool/role-effective.js";
export interface ExternalExtensionsPickerInput {
    initial: DraftPermission;
    title?: string;
    /** Evaluate the effective view for a candidate selection in the current role context. */
    evaluate: (permission: DraftPermission) => RoleExternalExtensionView;
}
export interface ExternalExtensionsPickerState {
    permission: DraftPermission;
    focusIndex: number;
    scrollOffset: number;
}
export interface ExternalExtensionsPickerRow {
    key: string;
    kind: "mode" | "entry" | "action" | "info";
    label: string;
    selectable: boolean;
    checked: boolean;
    detail?: string;
}
export declare function createExternalExtensionsPickerState(initial: DraftPermission): ExternalExtensionsPickerState;
export declare function externalExtensionsPanelTitle(): string;
export declare function externalExtensionsStatusLines(view: RoleExternalExtensionView): string[];
export declare function externalExtensionsPickerRows(state: ExternalExtensionsPickerState, evaluate: ExternalExtensionsPickerInput["evaluate"]): ExternalExtensionsPickerRow[];
export declare function externalExtensionsPickerSelectableIndexes(rows: readonly ExternalExtensionsPickerRow[]): number[];
export declare function moveExternalExtensionsFocus(state: ExternalExtensionsPickerState, rows: readonly ExternalExtensionsPickerRow[], delta: number): ExternalExtensionsPickerState;
export declare function toggleExternalExtensionsRow(state: ExternalExtensionsPickerState, row: ExternalExtensionsPickerRow | undefined, evaluate: ExternalExtensionsPickerInput["evaluate"]): {
    state: ExternalExtensionsPickerState;
    addRequested?: boolean;
};
export declare function runExternalExtensionsPicker(ctx: ExtensionCommandContext, input: ExternalExtensionsPickerInput): Promise<DraftPermission | undefined>;
/** Test/inspection helper: pure text width bound for a rendered line. */
export declare function externalExtensionsLineWidth(line: string): number;
