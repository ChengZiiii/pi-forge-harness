export declare const DRIVER_CMD_ENV = "OPENCODE_CUA_DRIVER_CMD";
export type ResolveInput = {
    env?: Record<string, string | undefined>;
    platform?: NodeJS.Platform;
    which?: (cmd: string) => string | undefined;
    exists?: (path: string) => boolean;
};
export type ResolveResult = {
    cmd: string;
    source: "override" | "path" | "canonical";
} | {
    cmd: null;
    reason: string;
    override?: string;
};
/** Candidate absolute paths the cua installers own, per platform. */
export declare function canonicalCandidates(platform: NodeJS.Platform, home?: string, localAppData?: string | undefined): string[];
export declare function resolveDriverCmd(input?: ResolveInput): ResolveResult;
/** The exact user-run install/upgrade commands, per platform, for guide output. */
export declare function userInstallHint(platform?: NodeJS.Platform): string;
