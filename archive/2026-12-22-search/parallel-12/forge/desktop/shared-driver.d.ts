import { type CallResult } from "./mcp-client.js";
import { ComputerSession, type SessionDeps, type SessionOptions } from "./session.js";
import { LifecycleManager } from "./lifecycle.js";
import type { SharedDriverPort } from "./shared-driver-port.js";
export declare class SharedDriver implements SharedDriverPort<ComputerSession> {
    readonly manager: LifecycleManager;
    private client;
    private starting;
    private closed;
    private handles;
    private lease;
    private prefix;
    private pid;
    private invalidatedClient;
    private invocation;
    private deps;
    private opts;
    constructor(invocation: {
        command: string;
        args: string[];
    }, deps?: SessionDeps, opts?: SessionOptions);
    owner(id: string | undefined): ComputerSession;
    useLegacyEvents(): void;
    register(id: string | undefined, message: string | undefined): void;
    operation<T>(handle: ComputerSession, message: string | undefined, signal: {
        readonly aborted: boolean;
    } | undefined, work: () => Promise<T>): Promise<T>;
    isAlive(): boolean;
    currentDriverPid(): number | undefined;
    private connect;
    call(handle: ComputerSession, tool: string, args: Record<string, unknown>, timeout?: number): Promise<CallResult>;
    private dispatch;
    health(): Promise<Record<string, unknown>>;
    close(): Promise<void>;
    private invalidateCrash;
    private kill;
}
