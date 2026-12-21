/**
 * Project trust tracking. Shared by settings, custom-agent loading, and
 * debug-capture gating. Hosts without a reliable trust signal fail closed:
 * only global settings/roles are applied.
 */
export declare function setTrustedProjectRoot(root: string | undefined): void;
export declare function clearTrustedProjectRoot(): void;
export declare function getTrustedProjectRoot(): string | undefined;
export declare function isProjectRootTrusted(cwd: string): boolean;
export declare function resolveProjectTrust(ctx: unknown): boolean;
