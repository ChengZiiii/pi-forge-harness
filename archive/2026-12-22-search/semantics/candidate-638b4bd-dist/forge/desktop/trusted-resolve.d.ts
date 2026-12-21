/**
 * Trusted desktop driver resolution.
 *
 * Resolves only absolute, existing, real-path-verified executables. The current
 * project directory can never supply the driver, Windows `where` output is
 * never accepted by taking its first line, and non-standard locations require
 * explicit user confirmation. The resolved identity is re-checked before use.
 */
export interface DriverIdentity {
    realPath: string;
    size: number;
    mtimeMs: number;
    ino: number;
    dev: number;
}
export type TrustedDriverResolution = {
    ok: true;
    cmd: string;
    source: "override" | "path" | "canonical";
    canonical: boolean;
    requiresConfirmation: boolean;
    identity: DriverIdentity;
    reason?: string;
} | {
    ok: false;
    reason: string;
    override?: string;
};
export interface TrustedResolveInput {
    env?: Record<string, string | undefined>;
    platform?: NodeJS.Platform;
    cwd?: string;
    home?: string;
    localAppData?: string;
    exists?: (file: string) => boolean;
    stat?: (file: string) => {
        size: number;
        mtimeMs: number;
        ino: number;
        dev: number;
        isFile(): boolean;
    };
    realpath?: (file: string) => string;
    whichAll?: (cmd: string) => string[];
}
export declare function resolveTrustedDriver(input?: TrustedResolveInput): TrustedDriverResolution;
export declare function verifyDriverIdentity(resolution: Extract<TrustedDriverResolution, {
    ok: true;
}>, input?: Pick<TrustedResolveInput, "platform" | "exists" | "stat" | "realpath">): {
    ok: true;
} | {
    ok: false;
    reason: string;
};
