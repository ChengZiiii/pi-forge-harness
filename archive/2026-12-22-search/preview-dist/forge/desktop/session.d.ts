import { type CallResult, type McpTransport } from "./mcp-client.js";
import { type StickyTarget } from "./safety.js";
import type { SharedDriverPort } from "./shared-driver-port.js";
export declare const TELEMETRY_ENV: {
    CUA_DRIVER_RS_TELEMETRY_ENABLED: string;
};
export declare const SESSION_ENDED = "session_ended";
/**
 * The driver's message of a `session_ended` refusal, or null. The code is
 * read wherever the driver may put it: the structured `refusal.code`, a
 * JSON document in the text content, or the driver's own "session_ended:
 * this session has ended …" line. ONLY that code qualifies — a revocation
 * (`authorization_revoked`, `authorization_suspended`) is the user's
 * decision and never heals. A prose mention of the code (e.g. on-screen
 * text that comes back inside a capture) is deliberately not a match.
 */
export declare function sessionEndedRefusal(res: CallResult | null | undefined): string | null;
export declare const REQUIRED_TOOLS: string[];
export type WindowSnapshot = {
    snapshotId: string;
    tokens: Map<number, string>;
};
export type ScreenshotDedup = {
    hash: string;
    omittedStreak: number;
};
export type SessionDeps = {
    spawnTransport?: (command: string, args: string[], env: Record<string, string>) => McpTransport;
    now?: () => number;
    log?: (line: string) => void;
};
export type SessionOptions = {
    /** Agent-cursor visualization (driver-side); default off. */
    agentCursor?: boolean;
};
export declare class ComputerSession {
    private client;
    private startPromise;
    private queue;
    private closed;
    private closePromise;
    private invocation;
    private sessionId;
    private deps;
    private opts;
    shared?: SharedDriverPort<ComputerSession>;
    ownerID?: string;
    lifecycleActive: boolean;
    revision: number;
    private target;
    get sticky(): StickyTarget;
    set sticky(value: StickyTarget);
    restarted: boolean;
    /** Why the next result carries the restart disclosure. */
    restartReason: "crash" | "session-ended";
    private snapshots;
    private dedup;
    private lastZoom;
    constructor(invocation: {
        command: string;
        args: string[];
    }, sessionId: string, deps?: SessionDeps, opts?: SessionOptions);
    private driverPid;
    private spawn;
    /** Pid of the MCP subprocess THIS session spawned (crash drills only). */
    currentDriverPid(): number | undefined;
    /** First use: start the MCP child, handshake, and check the tool surface. */
    private ensureStarted;
    /**
     * Serialized driver call. Timeouts and crashes fail THIS call; a crash
     * invalidates the sticky target (element refs minted by the dead transport
     * are worthless) and the next call lazily respawns.
     */
    call(tool: string, args: Record<string, unknown>, timeoutMs?: number): Promise<CallResult>;
    private doCall;
    invalidateTarget(): void;
    /** Record a capture's snapshot identity + element tokens for a window. */
    recordSnapshot(windowId: number, snapshotId: unknown, elements: Array<{
        element_index?: number;
        element_token?: string;
    }> | undefined): void;
    /** Snapshot identity + token for an element, or null when unaddressable. */
    tokenFor(windowId: number, elementIndex: number): {
        snapshotId: string;
        elementToken: string;
    } | null;
    /**
     * If-changed policy for one window's screenshot bytes: identical to the
     * last attached image -> omit (bounded streak); the cap forces a re-attach
     * so a hung screen cannot hide behind "unchanged" forever.
     */
    shouldAttachScreenshot(windowId: number, imageData: string): {
        attach: boolean;
        unchanged: boolean;
    };
    noteScreenshotOmitted(windowId?: number): void;
    recordZoom(windowId: number, region: {
        x: number;
        y: number;
        w: number;
        h: number;
    }): void;
    zoomContextFor(windowId: number): {
        x: number;
        y: number;
        w: number;
        h: number;
    } | null;
    /** Ordered shutdown: driver end_session (bounded) FIRST, then kill. */
    dispose(): Promise<void>;
}
/** Sticky-target mismatch refusal text, or null when the call may proceed. */
export declare function targetRefusal(sticky: StickyTarget, requestedApp: string | undefined): string | null;
