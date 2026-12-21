export type ShellFamily = "ps" | "cmd" | "posix";
export type ResolvedShell = {
    /** Executable path or name to spawn directly. */
    bin: string;
    family: ShellFamily;
    /** Login-style invocation (POSIX bash/zsh) — argv gains -l. */
    login: boolean;
};
export type ShellSelectDeps = {
    platform?: string;
    env?: Record<string, string | undefined>;
    which?: (bin: string) => string | undefined;
    stat?: (file: string) => {
        isFile(): boolean;
    } | undefined;
};
export declare function setHostShell(shell: string | undefined): void;
/**
 * Resolve the plugin's shell interpreter. Production call sites use
 * `resolveShell()` (memoized, real probes); tests pass explicit `deps` which
 * always recompute and never touch the memo.
 */
export declare function resolveShell(deps?: ShellSelectDeps): ResolvedShell;
/** Test hygiene: drop the memoized resolution. */
export declare function resetShellMemo(): void;
