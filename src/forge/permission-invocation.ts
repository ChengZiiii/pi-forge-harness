import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { ResolvedPermission } from './permission-mode.js';

/** The host's main invocation mode, captured from the main session context.
 * Do not construct this from a worker's context, terminal state, or RPC activity. */
export type MainInvocationMode = ExtensionContext['mode'];

/** Apply the transient main-invocation exception without changing saved preferences. */
export type InvocationPermission = Omit<ResolvedPermission, 'source'> & { source: ResolvedPermission['source'] | 'runtime' };

export function resolveInvocationPermission(
  saved: ResolvedPermission,
  mainMode: MainInvocationMode | undefined,
): InvocationPermission {
  if (mainMode !== 'print' && mainMode !== 'json') return saved;
  return { mode: 'yolo', source: 'runtime', legacy: false, sessionMemory: false };
}
