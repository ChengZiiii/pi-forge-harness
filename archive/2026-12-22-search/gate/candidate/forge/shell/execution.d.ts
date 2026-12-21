import { type WindowsBashSerialEnabledMode } from "./win-serial.js";
export interface ShellLaunchFailure {
    phase: "spawn";
    code?: string;
    errno?: number;
    syscall?: string;
    message: string;
}
export interface ShellSerialInfo {
    mode: WindowsBashSerialEnabledMode;
    queueWaitMs: number;
}
export interface ShellOutcome {
    exitCode: number | null;
    reason?: "timeout" | "cancelled" | "failed";
    unknown?: boolean;
    degraded?: boolean;
    serial?: ShellSerialInfo;
    launchFailure?: ShellLaunchFailure;
}
export declare function hasUnconfirmedShell(cwd: string): boolean;
export interface ShellRequest {
    command: string;
    cwd: string;
    env: NodeJS.ProcessEnv;
    shellPath?: string;
    deadline: number;
    signal?: AbortSignal;
    requireTree: boolean;
    onData(data: Buffer): void;
}
export declare function launchShell(req: ShellRequest): Promise<{
    done: Promise<ShellOutcome>;
}>;
