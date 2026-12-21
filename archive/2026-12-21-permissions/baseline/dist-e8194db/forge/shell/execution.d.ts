export interface ShellOutcome {
    exitCode: number | null;
    reason?: "timeout" | "cancelled" | "failed";
    unknown?: boolean;
    degraded?: boolean;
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
