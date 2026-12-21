/**
 * win-serial.ts — isolated, default-off Windows Bash serial compatibility.
 *
 * Windows keeps normal launch concurrency by default. When the user opts in
 * with `PI_FORGE_WINDOWS_BASH_SERIAL=startup|host`, launches in this host
 * process share one FIFO gate:
 *
 *   startup  one shell launch may be in its startup phase (spawn + real
 *            startup receipt) at a time; commands then run concurrently.
 *   host     one shell lifetime per host process at a time (foreground,
 *            background, parent and child workers all share this gate).
 *
 * Queue wait counts against the caller's absolute deadline; a pre-aborted
 * request or one whose deadline expires while queued never spawns a process.
 * The gate never retries a failed launch and never inspects output/stderr.
 */
export declare const WINDOWS_BASH_SERIAL_ENV = "PI_FORGE_WINDOWS_BASH_SERIAL";
export type WindowsBashSerialMode = "off" | "startup" | "host";
export type WindowsBashSerialEnabledMode = Exclude<WindowsBashSerialMode, "off">;
export declare function parseWindowsBashSerialMode(value: string | undefined): WindowsBashSerialMode;
/** Resolve the isolated option. It only applies on Windows; default is off. */
export declare function resolveWindowsBashSerialMode(env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform): WindowsBashSerialMode;
export declare class WindowsBashSerialTimeoutError extends Error {
    readonly serialMode: WindowsBashSerialEnabledMode;
    readonly queueWaitMs: number;
    constructor(mode: WindowsBashSerialEnabledMode, queueWaitMs: number);
}
export interface WindowsBashSerialSlot {
    mode: WindowsBashSerialEnabledMode;
    queueWaitMs: number;
    release(): void;
}
/** Acquire the shared per-host-process slot for an enabled serial mode. */
export declare function acquireWindowsShellSerialSlot(mode: WindowsBashSerialEnabledMode, options: {
    signal?: AbortSignal;
    deadline: number;
}): Promise<WindowsBashSerialSlot>;
/** Test hook: clear both gates without touching any shell process. */
export declare function __resetWindowsShellSerialForTests(): void;
