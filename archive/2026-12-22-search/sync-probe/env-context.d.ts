/**
 * env-context.ts — Build EnvInfo from the host-provided `WorkspaceContext`.
 *
 * Hosts that omit `workspaceContext` get a git-empty default. No git exec.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { EnvInfo } from "./types.js";
export declare function buildEnvFromContext(pi: ExtensionAPI): EnvInfo | undefined;
