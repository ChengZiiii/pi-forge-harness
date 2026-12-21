import { type ChildProcess } from "node:child_process";
export interface ShellProcess {
    child: ChildProcess;
    started: Promise<void>;
    degraded: boolean;
    terminate(): void;
    empty(): boolean;
    dispose(): void;
}
export declare function spawnShell(command: string, cwd: string, env: NodeJS.ProcessEnv, shellPath: string | undefined, requireTree: boolean): ShellProcess;
export declare function shellExitCode(code: number | null, signal: NodeJS.Signals | null): number | null;
