/**
 * permission-settings.ts — user-facing write side of the global permission mode.
 *
 * Read side lives in permission-mode.ts (fail-closed; used by permission-policy
 * for automatic approvals). This module owns:
 * - saving the mode to the user-level forgeharness.json with the same atomic,
 *   unknown-field-preserving patch pipeline as every other global setting;
 * - the bilingual /agents → Settings submenu (mode picker with impact notes
 *   plus a clear-session-grants entry);
 * - grant lifecycle on mode change: invalidatePermissionGrants() after a
 *   successful save, clearSessionGrants(sessionId) from the clear entry.
 *
 * The mode is global-only: project files and model input can never override it
 * (filterProjectRaw strips the key), and an invalid stored value falls back to
 * standard on read without being repaired on disk.
 */
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { readPermissionMode, type PermissionMode } from "./permission-mode.js";
export { readPermissionMode, type PermissionMode };
export declare const PERMISSION_MODES: readonly ["standard", "session", "readOnly", "yolo"];
/** Validate a candidate mode value; anything else means standard. */
export declare function isPermissionMode(value: unknown): value is PermissionMode;
/**
 * Persist one permission mode in the global settings file. Only the mode is
 * stored — never granted paths. Returns false when persistence failed, in
 * which case callers must not invalidate grants (the effective mode is
 * unchanged).
 */
export declare function savePermissionMode(mode: PermissionMode): boolean;
type MenuCtx = Pick<ExtensionCommandContext, "sessionManager"> & {
    ui: Pick<ExtensionCommandContext["ui"], "select" | "notify">;
};
/**
 * /agents → Settings → Permission mode submenu.
 *
 * Loop semantics mirror the coordination and compression submenus: cancel
 * exits, an unknown option warns without mutating, re-selecting the current
 * mode is a no-op, and a successful save invalidates every session grant
 * (design decision 2: switching clears authorizations and cancels pending
 * old approvals). A failed save leaves the effective mode and grants
 * unchanged.
 */
export declare function showPermissionModeMenu(ctx: MenuCtx): Promise<void>;
