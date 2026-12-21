/**
 * Interactive role configuration controller (native menus/inputs + custom
 * list/multi-select/preview/conflict components). All writes go through the
 * draft/store plan submission in role-operations.ts.
 */
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { ModelRegistry } from "../model-resolver.js";
import { type RoleEnvironment, type RoleTarget } from "../forge/pool/role-target.js";
import { evaluateDraft, type DraftPermission, type DraftTools, type RoleDraft } from "../forge/pool/role-draft.js";
import { type RoleEffectiveView, type RoleExternalExtensionView } from "../forge/pool/role-effective.js";
import { type RoleSaveReceipt } from "../forge/pool/role-receipt.js";
export type RoleConfigExit = {
    action: "back";
} | {
    action: "discard";
} | {
    action: "open-effective";
    target: RoleTarget;
};
export interface RoleConfigOptions {
    modelRegistry?: ModelRegistry;
    /** Override environment resolver for tests/embedding (defaults to host ctx). */
    resolveEnv?: () => RoleEnvironment;
}
export declare function toolsLabel(tools: DraftTools): string;
export declare function permissionLabel(permission: DraftPermission): string;
export interface TerminalDimensions {
    columns?: number;
    rows?: number;
}
export declare function getTerminalDimensions(): TerminalDimensions;
export declare function isNarrowTerminal(dimensions?: TerminalDimensions): boolean;
export declare function isShortTerminal(dimensions?: TerminalDimensions): boolean;
export declare function isShortHeaderTerminal(dimensions?: TerminalDimensions): boolean;
export declare function configHeaderLines(draft: RoleDraft, evaluation: ReturnType<typeof evaluateDraft>, selectedView?: RoleEffectiveView, activeView?: RoleEffectiveView, compact?: boolean, dimensions?: TerminalDimensions): string[];
export declare const CONFIG_OPTION: {
    readonly name: "Identity · Name";
    readonly description: "Identity · Description";
    readonly displayName: "Identity · Display name";
    readonly model: "Model and reasoning · Model";
    readonly thinking: "Model and reasoning · Thinking";
    readonly tools: "Permissions · Tools";
    readonly extensions: "Permissions · External Extensions";
    readonly skills: "Permissions · Skills";
    readonly readOnlyPreset: "Permissions · Apply Read-only preset (read, grep; extensions off)";
    readonly promptMode: "Instructions · Prompt mode";
    readonly prompt: "Instructions · System prompt";
    readonly maxTurns: "Instructions · Max turns";
    readonly advanced: "Advanced · Raw Markdown";
    readonly preview: "Preview & save";
    readonly toggle: "Enable / Disable this copy";
    readonly deleteReset: "Delete / Reset this copy";
    readonly back: "Back";
};
export interface ConfigOptionEntry {
    key: string;
    label: string;
}
export interface ConfigOptionLayout {
    compact?: boolean;
    maxWidth?: number;
    currentExtensions?: RoleExternalExtensionView;
}
export declare function buildConfigOptionEntries(draft: RoleDraft, evaluation: ReturnType<typeof evaluateDraft>, enabled: boolean, layout?: ConfigOptionLayout): ConfigOptionEntry[];
export declare function buildConfigOptions(draft: RoleDraft, evaluation: ReturnType<typeof evaluateDraft>, enabled: boolean): string[];
export interface PreviewStep {
    status: "continue";
    draft: RoleDraft;
    autoPreview: boolean;
    exit?: RoleConfigExit;
}
export type ReceiptMenuResult = {
    action: "back";
    receipt: RoleSaveReceipt;
} | {
    action: "edit";
    receipt: RoleSaveReceipt;
} | {
    action: "view";
    receipt: RoleSaveReceipt;
    target: RoleTarget;
};
export declare function showReceiptMenu(ctx: ExtensionCommandContext, initial: RoleSaveReceipt, resolveEnv: () => RoleEnvironment, registry?: ModelRegistry): Promise<ReceiptMenuResult>;
export declare function runRoleConfigurator(ctx: ExtensionCommandContext, initialDraft: RoleDraft, registry?: ModelRegistry, options?: RoleConfigOptions): Promise<RoleConfigExit>;
export declare function openRoleTarget(ctx: ExtensionCommandContext, env: RoleEnvironment, target: RoleTarget, registry?: ModelRegistry, resolveEnv?: () => RoleEnvironment): Promise<{
    nextTarget?: RoleTarget;
}>;
export declare function runNewRoleFlow(ctx: ExtensionCommandContext, registry?: ModelRegistry, options?: RoleConfigOptions & {
    initialScope?: "project" | "global";
}): Promise<{
    nextTarget?: RoleTarget;
}>;
export interface PoolRunOptions {
    title?: string;
    resolveEnv?: () => RoleEnvironment;
}
export declare function runRolePool(ctx: ExtensionCommandContext, registry?: ModelRegistry, options?: PoolRunOptions): Promise<void>;
/** Shared preview component helper used by tests and fallback dialogs. */
export declare function showTextPreview(ctx: ExtensionCommandContext, input: {
    title: string;
    lines: string[];
}): Promise<void>;
export declare function previewDraftForTests(draft: RoleDraft, registry?: ModelRegistry): Promise<ReturnType<typeof evaluateDraft>>;
