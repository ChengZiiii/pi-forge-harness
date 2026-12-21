/** Host interaction capability checks shared by menu/list views. */
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
export declare function hostMode(ctx: Pick<ExtensionCommandContext, "mode"> | {
    mode?: string;
}): string | undefined;
/** True when the host explicitly reports a non-TUI mode (RPC/print/json). */
export declare function isExplicitNonTui(ctx: Pick<ExtensionCommandContext, "mode"> | {
    mode?: string;
}): boolean;
export declare function isNonInteractiveHost(ctx: Pick<ExtensionCommandContext, "mode" | "hasUI"> & {
    ui?: unknown;
}): boolean;
/** Custom terminal components only exist when the host exposes the custom renderer. */
export declare function supportsCustomUi(ctx: Pick<ExtensionCommandContext, "mode"> & {
    ui?: any;
}): boolean;
export declare function notifyNativeTuiOnly(ctx: {
    ui?: {
        notify?: (message: string, level?: "error" | "info" | "warning") => void;
    };
}, feature: string): void;
