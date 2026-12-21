import { HarnessRuntime } from "./forge/harness-runtime.js";
import { type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
export interface MainHarnessClaim {
    runtime: HarnessRuntime;
    created: boolean;
    /** Metrics snapshot for /forge status and tests; read-only. */
    metrics: () => ReturnType<HarnessRuntime["metrics"]> | undefined;
    /** Begin a new main attempt generation; called from session_start. */
    onSessionStart: (ctx: ExtensionContext | undefined) => void;
    /** Release generation or dispose on quit; called from session_shutdown. */
    onSessionShutdown: (reason: string) => void;
}
/** Test/diagnostics hook: inspect the main harness singleton for a host. */
export declare function peekMainHarness(pi: ExtensionAPI): MainHarnessClaim | undefined;
/** Test/diagnostics hook: force-release the main harness singleton for a host. */
export declare function releaseMainHarnessForTest(pi: ExtensionAPI): void;
/** Test/diagnostics hook: acquire-or-join the singleton main harness explicitly. */
export declare function acquireMainHarnessForTest(pi: ExtensionAPI): MainHarnessClaim;
export default function (pi: ExtensionAPI): Promise<void>;
