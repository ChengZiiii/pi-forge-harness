import type { ResolveResult } from "./driver-resolve.js";
export declare const CONTRACT_MIN_VERSION = "0.28.0";
export declare const TESTED_AGAINST = "0.28.2";
export type ManifestRunner = (cmd: string, args: string[], timeoutMs: number) => {
    stdout: string;
    stderr: string;
    code: number;
} | null;
export type McpInvocation = {
    command: string;
    args: string[];
};
export type ContractResult = {
    ready: boolean;
    resolved: string | null;
    version: string | null;
    reason: string;
    mcpInvocation: McpInvocation | null;
};
export declare function runManifest(cmd: string, _args: string[], timeoutMs?: number): {
    stdout: string;
    stderr: string;
    code: number;
} | null;
export declare function parseSemver(raw: string): [number, number, number] | null;
export type ManifestShape = {
    binary_version?: unknown;
    mcp_invocation?: unknown;
    subcommands?: unknown;
};
/** Why a parsed manifest fails the contract; "" when it passes. */
export declare function manifestContractReason(manifest: ManifestShape | null): string;
export declare function contractFromOutput(resolvedCmd: string, out: {
    stdout: string;
    stderr: string;
    code: number;
}): ContractResult;
export declare function checkContract(resolved: ResolveResult, runner?: ManifestRunner, platform?: NodeJS.Platform): ContractResult;
/** Async, cancellable contract probe used by on-demand desktop preparation. */
export declare function probeContractAsync(resolvedCmd: string, options?: {
    signal?: AbortSignal;
    timeoutMs?: number;
}): Promise<ContractResult>;
