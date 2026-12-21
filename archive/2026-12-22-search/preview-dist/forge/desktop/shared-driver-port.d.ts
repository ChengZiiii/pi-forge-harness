import type { CallResult } from "./mcp-client.js";
import type { LifecycleManager } from "./lifecycle.js";
/** Session-facing portion of the shared transport, without a concrete driver dependency. */
export interface SharedDriverPort<Handle> {
    readonly manager: Pick<LifecycleManager, "handleDeleted" | "enqueueDirect">;
    register(id: string | undefined, message: string | undefined): void;
    operation<T>(handle: Handle, message: string | undefined, signal: {
        readonly aborted: boolean;
    } | undefined, work: () => Promise<T>): Promise<T>;
    call(handle: Handle, tool: string, args: Record<string, unknown>, timeout?: number): Promise<CallResult>;
}
