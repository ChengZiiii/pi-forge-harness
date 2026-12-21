import { type ToolContext } from "./tool-shim.js";
import { type ComputerSession } from "./session.js";
export declare const ACTIONS: readonly ["capture", "zoom", "verify", "click", "double_click", "right_click", "drag", "scroll", "type", "key", "set_value", "invoke_menu", "launch_app", "wait", "list_apps", "list_windows", "focus_app"];
export type Action = (typeof ACTIONS)[number];
export type InputReceipt = {
    action: Action;
    ok: boolean;
    decision: "done" | "verify_fresh_state" | "escalate";
    recognized: boolean;
};
export type ToolDeps = {
    session: ComputerSession;
    sessionFor?: (sessionID: string | undefined) => ComputerSession;
    operation?: <T>(session: ComputerSession, action: Action, work: () => Promise<T>, valid: () => boolean, receipt: () => InputReceipt | undefined) => Promise<T>;
    driverVersion: () => string | null;
    probeLine?: (text: string) => void;
    /** Policy: automatic post-input capture ("off" | "som" | "ax"). */
    captureAfter?: "off" | "som" | "ax";
    /** Driver-side element walk bound (default 200). */
    maxElements?: number;
};
/**
 * App-name resolution ladder (spec): list_apps exact name/bundle match, then
 * substring match, then list_windows title match. Multiple hits -> the
 * candidate list; zero hits -> the running apps list for context.
 */
export declare function resolveApp(s: ComputerSession, name: string): Promise<{
    pid: number;
    app: string;
} | {
    candidates: string[];
} | {
    miss: string;
    running: string[];
}>;
export declare const ACTION_DESC = "Which action to perform. capture (side-effect free) returns screen state: mode=som (screenshot + numbered element list \u2014 click by [index]), mode=vision (plain screenshot), mode=ax (element list only, cheapest). zoom returns a native-resolution crop (\u2264500px) for reading dense UI; coordinates read off it go into the next input with from_zoom=true. verify evaluates deterministic predicates against the current window (three-state: passed/failed/unknown \u2014 unknown is never success). Input actions (click/double_click/right_click/drag/scroll/type/key/set_value/invoke_menu/launch_app) act on the sticky target set by the last capture/focus_app and require computer use to be enabled in settings. set_value selects options/sliders directly; invoke_menu drives native menus by path (no pixel fallback); launch_app starts an app (hidden by default, auto-selects its window). wait sleeps locally. list_apps/list_windows are read-only. focus_app SELECTS a target without touching the foreground; raise=true (foreground intent) brings it to the front.";
export declare const COMPUTER_TOOL_DESCRIPTION = "Desktop computer use for real app windows and OS UI tasks. Enable Computer use in /agents -> Settings (off by default); once enabled, desktop actions work in every session without per-session or per-action approval. Preparing the local cua-driver happens only on the first qualified request; every action is checked for the global setting, session eligibility, session mode, driver identity, and the exclusive desktop lock. Use only when a dedicated file, shell, or web tool cannot finish the task. Load the `computer-use` skill first for the full operating manual and when-to-use scope. Workflow: capture -> act by element index -> capture/verify to check. Verdicts classify every input (done / verify_fresh_state / escalate); never re-issue input on an escalation recommendation alone \u2014 re-capture first. The USER installs and upgrades cua-driver; this plugin never installs or upgrades it.";
export declare const STATUS_TOOL_DESCRIPTION = "Desktop readiness, driver version, health, computer-use setting guidance, and remediation. Reading this status never resolves the driver override, launches a probe or driver process, creates a lock, or prompts. The plugin never installs or upgrades cua-driver; when missing or rejected it prints the exact command the USER must run in their own terminal.";
export declare function computerToolArgs(): {
    action: import("@sinclair/typebox").TSchema & {
        describe(text: string): import("@sinclair/typebox").TSchema & /*elided*/ any;
        optional(): import("@sinclair/typebox").TSchema & /*elided*/ any;
    };
    mode: import("@sinclair/typebox").TSchema & {
        describe(text: string): import("@sinclair/typebox").TSchema & any;
        optional(): import("@sinclair/typebox").TSchema & any;
    };
    app: import("@sinclair/typebox").TSchema & {
        describe(text: string): import("@sinclair/typebox").TSchema & any;
        optional(): import("@sinclair/typebox").TSchema & any;
    };
    pid: import("@sinclair/typebox").TSchema & {
        describe(text: string): import("@sinclair/typebox").TSchema & any;
        optional(): import("@sinclair/typebox").TSchema & any;
    };
    window_id: import("@sinclair/typebox").TSchema & {
        describe(text: string): import("@sinclair/typebox").TSchema & any;
        optional(): import("@sinclair/typebox").TSchema & any;
    };
    query: import("@sinclair/typebox").TSchema & {
        describe(text: string): import("@sinclair/typebox").TSchema & any;
        optional(): import("@sinclair/typebox").TSchema & any;
    };
    element_index: import("@sinclair/typebox").TSchema & {
        describe(text: string): import("@sinclair/typebox").TSchema & any;
        optional(): import("@sinclair/typebox").TSchema & any;
    };
    x: import("@sinclair/typebox").TSchema & {
        describe(text: string): import("@sinclair/typebox").TSchema & any;
        optional(): import("@sinclair/typebox").TSchema & any;
    };
    y: import("@sinclair/typebox").TSchema & {
        describe(text: string): import("@sinclair/typebox").TSchema & any;
        optional(): import("@sinclair/typebox").TSchema & any;
    };
    w: import("@sinclair/typebox").TSchema & {
        describe(text: string): import("@sinclair/typebox").TSchema & any;
        optional(): import("@sinclair/typebox").TSchema & any;
    };
    h: import("@sinclair/typebox").TSchema & {
        describe(text: string): import("@sinclair/typebox").TSchema & any;
        optional(): import("@sinclair/typebox").TSchema & any;
    };
    button: import("@sinclair/typebox").TSchema & {
        describe(text: string): import("@sinclair/typebox").TSchema & any;
        optional(): import("@sinclair/typebox").TSchema & any;
    };
    delivery_mode: import("@sinclair/typebox").TSchema & {
        describe(text: string): import("@sinclair/typebox").TSchema & any;
        optional(): import("@sinclair/typebox").TSchema & any;
    };
    raise: import("@sinclair/typebox").TSchema & {
        describe(text: string): import("@sinclair/typebox").TSchema & any;
        optional(): import("@sinclair/typebox").TSchema & any;
    };
    from_zoom: import("@sinclair/typebox").TSchema & {
        describe(text: string): import("@sinclair/typebox").TSchema & any;
        optional(): import("@sinclair/typebox").TSchema & any;
    };
    from_x: import("@sinclair/typebox").TSchema & {
        describe(text: string): import("@sinclair/typebox").TSchema & any;
        optional(): import("@sinclair/typebox").TSchema & any;
    };
    from_y: import("@sinclair/typebox").TSchema & {
        describe(text: string): import("@sinclair/typebox").TSchema & any;
        optional(): import("@sinclair/typebox").TSchema & any;
    };
    to_x: import("@sinclair/typebox").TSchema & {
        describe(text: string): import("@sinclair/typebox").TSchema & any;
        optional(): import("@sinclair/typebox").TSchema & any;
    };
    to_y: import("@sinclair/typebox").TSchema & {
        describe(text: string): import("@sinclair/typebox").TSchema & any;
        optional(): import("@sinclair/typebox").TSchema & any;
    };
    direction: import("@sinclair/typebox").TSchema & {
        describe(text: string): import("@sinclair/typebox").TSchema & any;
        optional(): import("@sinclair/typebox").TSchema & any;
    };
    amount: import("@sinclair/typebox").TSchema & {
        describe(text: string): import("@sinclair/typebox").TSchema & any;
        optional(): import("@sinclair/typebox").TSchema & any;
    };
    text: import("@sinclair/typebox").TSchema & {
        describe(text: string): import("@sinclair/typebox").TSchema & any;
        optional(): import("@sinclair/typebox").TSchema & any;
    };
    keys: import("@sinclair/typebox").TSchema & {
        describe(text: string): import("@sinclair/typebox").TSchema & any;
        optional(): import("@sinclair/typebox").TSchema & any;
    };
    value: import("@sinclair/typebox").TSchema & {
        describe(text: string): import("@sinclair/typebox").TSchema & any;
        optional(): import("@sinclair/typebox").TSchema & any;
    };
    path: import("@sinclair/typebox").TSchema & {
        describe(text: string): import("@sinclair/typebox").TSchema & any;
        optional(): import("@sinclair/typebox").TSchema & any;
    };
    launch_path: import("@sinclair/typebox").TSchema & {
        describe(text: string): import("@sinclair/typebox").TSchema & any;
        optional(): import("@sinclair/typebox").TSchema & any;
    };
    start_minimized: import("@sinclair/typebox").TSchema & {
        describe(text: string): import("@sinclair/typebox").TSchema & any;
        optional(): import("@sinclair/typebox").TSchema & any;
    };
    predicates: import("@sinclair/typebox").TSchema & {
        describe(text: string): import("@sinclair/typebox").TSchema & any;
        optional(): import("@sinclair/typebox").TSchema & any;
    };
    waitMs: import("@sinclair/typebox").TSchema & {
        describe(text: string): import("@sinclair/typebox").TSchema & any;
        optional(): import("@sinclair/typebox").TSchema & any;
    };
    capture_after: import("@sinclair/typebox").TSchema & {
        describe(text: string): import("@sinclair/typebox").TSchema & any;
        optional(): import("@sinclair/typebox").TSchema & any;
    };
};
export declare function validateComputerAction(action: string): string | undefined;
export declare function makeComputerTool(deps: ToolDeps): {
    description: string;
    args: Record<string, import("@sinclair/typebox").TSchema & {
        describe(text: string): import("@sinclair/typebox").TSchema & /*elided*/ any;
        optional(): import("@sinclair/typebox").TSchema & /*elided*/ any;
    }>;
    execute(args: Record<string, any>, ctx: ToolContext): Promise<any>;
};
export declare function makeStatusTool(deps: {
    ready: boolean;
    reason: string;
    resolved: string | null;
    version: string | null;
    installHint: string;
    sessionId: string;
    /** Live health probe: returns the driver's health_report (or throws). */
    healthFetch?: (sessionID?: string) => Promise<Record<string, unknown>>;
}): {
    description: string;
    args: Record<string, import("@sinclair/typebox").TSchema & {
        describe(text: string): import("@sinclair/typebox").TSchema & /*elided*/ any;
        optional(): import("@sinclair/typebox").TSchema & /*elided*/ any;
    }>;
    execute(args: Record<string, any>, ctx: ToolContext): Promise<any>;
};
