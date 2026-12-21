import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { type ContractResult } from "./contract.js";
import { type TrustedResolveInput } from "./trusted-resolve.js";
import { type SessionDeps } from "./session.js";
export type DesktopOptions = {
    /** Test-injected contract. Trusted resolution and identity binding still run. */
    contract?: ContractResult;
    sessionDeps?: SessionDeps;
    lockPath?: string;
    now?: () => number;
    probe?: (cmd: string, signal: AbortSignal, timeoutMs?: number) => Promise<ContractResult>;
    timeoutMs?: number;
    resolveInput?: TrustedResolveInput;
    /** Host mode lookup (e.g. Forge Plan Mode). Absent means normal. */
    getSessionMode?: (sessionId: string) => string | undefined;
    /** Global computer-use feature switch lookup (defaults to true when omitted in tests). */
    isEnabled?: () => boolean;
};
export type DesktopState = "idle" | "disabled" | "preparing" | "ready" | "failed" | "closed";
export interface DesktopConfirmRequest {
    kind: "path" | "permission";
    permission: string;
    title: string;
    detail: string;
    timeoutMs: number;
    signal?: AbortSignal;
}
export interface DesktopBinding {
    kind: "main" | "worker";
    mainSessionId: string;
    /** Per runtime session/attempt identity used for the driver's isolated ComputerSession. */
    driverSessionId: string;
    /** Trusted project root bound to the session (diagnostic identity). */
    root?: string;
    /** Safe human label for driver path confirmations (worker role/id; absent for main). */
    label?: string;
    checkEligible(): {
        ok: true;
    } | {
        ok: false;
        reason: string;
    };
    confirm(request: DesktopConfirmRequest): Promise<boolean>;
}
export interface DesktopToolDefinition {
    name: string;
    label: string;
    description: string;
    parameters: ReturnType<typeof Type.Object>;
    execute(toolCallId: string, params: Record<string, unknown>, signal: AbortSignal | undefined, onUpdate: unknown, ctx: unknown): Promise<{
        content: Array<{
            type: "text";
            text: string;
        } | {
            type: "image";
            data: string;
            mimeType: string;
        }>;
        details: Record<string, unknown>;
    }>;
}
export interface DesktopToolSet {
    computer_status: DesktopToolDefinition;
    computer: DesktopToolDefinition;
}
export interface DesktopController {
    state(): DesktopState;
    status(sessionId?: string): {
        state: DesktopState;
        enabled: boolean;
        settingEnabled: boolean;
        reason: string;
        resolved: string | null;
        version: string | null;
        probed: boolean;
    };
    shutdown(): Promise<void>;
    /** Build identity-bound tool definitions for a qualified subagent session. */
    createToolsForBinding(binding: DesktopBinding): DesktopToolSet;
    /** Release one stopped/completed worker driver session without touching siblings or main. */
    releaseDriverSession(driverSessionId: string): void;
}
export declare function desktopServerDisabled(): boolean;
/**
 * Register as part of the containing Pi extension, never as a second executor.
 * Tool declarations are static and inert: no resolver, probe, child process,
 * lock, or confirmation runs at registration or status time.
 */
export declare function registerDesktop(pi: ExtensionAPI, options?: DesktopOptions): DesktopController;
