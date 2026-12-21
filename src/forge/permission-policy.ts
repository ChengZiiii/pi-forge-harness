import { channel } from 'node:diagnostics_channel';
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { readPermissionMode } from './permission-mode.js';

type Purpose = 'git-config' | 'git-ignore' | 'directory' | 'file';
export type SearchPurpose = Purpose;
export function searchPrompt(resources: string[], purpose?: Purpose): string {
  const label = purpose === 'git-config' ? 'Read Git configuration to locate ignore rules' :
    purpose === 'git-ignore' ? 'Read Git ignore rules' : 'Read external target';
  return `${label}: ${resources.join(', ')}`;
}

type Ask = (resources: string[], signal: AbortSignal, purpose: Purpose) => Promise<boolean>;
interface Pending {
  controller: AbortController;
  answer: Promise<boolean>;
  waiters: number;
}
interface Grants {
  mode?: ReturnType<typeof readPermissionMode>;
  approved: Set<string>;
  pending: Map<string, Pending>;
  lifetime: AbortController;
}
const sessions = new Map<string, Grants>();
const audit = channel('pi-forge:permissions');

export function clearSessionGrants(sessionId: string): void {
  const grants = sessions.get(sessionId);
  sessions.delete(sessionId);
  grants?.lifetime.abort();
  for (const request of grants?.pending.values() ?? []) request.controller.abort();
}

export function invalidatePermissionGrants(): void {
  for (const id of [...sessions.keys()]) clearSessionGrants(id);
}

async function identity(path: string) {
  const canonical = await realpath(path);
  const info = await stat(canonical, { bigint: true });
  if (!info.ino || !(info.isDirectory() || info.isFile())) throw new Error('Search target identity unavailable');
  return { canonical, directory: info.isDirectory(), id: `${info.dev}:${info.ino}:${info.birthtimeNs}` };
}

// Only the shared prompt outlives a single caller. Abort its UI when the last
// waiter leaves, even if a client never settles the confirmation promise.
async function waitForAnswer(pending: Pending, signal: AbortSignal): Promise<boolean> {
  const stopped = AbortSignal.any([signal, pending.controller.signal]);
  pending.waiters++;
  let cancel!: () => void;
  try {
    const cancelled = new Promise<false>(resolve => {
      cancel = () => resolve(false);
      if (stopped.aborted) cancel();
      else stopped.addEventListener('abort', cancel, { once: true });
    });
    return await Promise.race([pending.answer, cancelled]);
  } finally {
    stopped.removeEventListener('abort', cancel);
    if (--pending.waiters === 0) pending.controller.abort();
  }
}

/** Internal search seam. No request field can override the session, mode or principal. */
export function searchPermission(input: {
  project: string;
  sessionId: string;
  principal: string;
  action: 'grep' | 'glob';
  ask?: Ask;
  owner?: AbortSignal;
}) {
  const { sessionId, principal, project, action, ask } = input;
  let grants = sessions.get(sessionId);
  if (!grants) {
    grants = { approved: new Set(), pending: new Map(), lifetime: new AbortController() };
    sessions.set(sessionId, grants);
  }
  const scope = grants;
  const signal = input.owner ? AbortSignal.any([input.owner, scope.lifetime.signal]) : scope.lifetime.signal;
  const assert = async (raw: unknown, caller?: AbortSignal) => {
    if (!raw || typeof raw !== 'object' || !('action' in raw)) throw new Error('Unknown permission request');
    if (raw.action === action && (action === 'grep' || action === 'glob')) return;
    const request = raw as { action: unknown; purpose?: Purpose; resources?: unknown };
    const purpose = request.purpose;
    const metadata = purpose === 'git-config' || purpose === 'git-ignore';
    const target = Array.isArray(request.resources) && request.resources.length === 1 ? request.resources[0] : undefined;
    if (!sessionId || !principal || !isAbsolute(project) || (action !== 'grep' && action !== 'glob') ||
        request.action !== 'external_directory' || (!metadata && purpose !== 'file' && purpose !== 'directory') ||
        typeof target !== 'string' || !isAbsolute(target) || /[\x00-\x1f]/.test(target)) {
      throw new Error('Invalid external search permission');
    }
    const active = caller ? AbortSignal.any([caller, signal]) : signal;
    active.throwIfAborted();
    const fingerprint = async () => {
      const [root, file] = await Promise.all([identity(project), identity(target)]);
      if (!root.directory || file.directory !== (purpose === 'directory')) throw new Error('Search target changed');
      return { key: JSON.stringify([root, principal, metadata ? 'metadata' : action, purpose, file]), path: file.canonical };
    };
    const before = await fingerprint();
    active.throwIfAborted();
    const mode = readPermissionMode();
    if (scope.mode !== mode) {
      scope.approved.clear();
      for (const request of scope.pending.values()) request.controller.abort();
      scope.pending.clear();
      scope.mode = mode;
    }
    const reusable = metadata || mode === 'session';
    let reason = 'confirmed';
    if (mode === 'readOnly' || mode === 'yolo') reason = 'automatic-read';
    else if (reusable && scope.approved.has(before.key)) reason = 'session-grant';
    else {
      if (!ask) throw new Error('External search denied: no interactive approval');
      let pending = scope.pending.get(before.key);
      if (!pending || pending.controller.signal.aborted) {
        const controller = new AbortController();
        const answer = Promise.resolve().then(async () => {
          if (controller.signal.aborted || await ask([before.path], controller.signal, purpose) !== true) return false;
          if ((await fingerprint()).key !== before.key || mode !== readPermissionMode()) return false;
          if (controller.signal.aborted || scope.lifetime.signal.aborted) return false;
          // Publish before settling the shared promise: a new caller can arrive
          // while the first waiter is still rechecking its own target.
          if (reusable) scope.approved.add(before.key);
          return true;
        }).catch(() => false);
        pending = { controller, answer, waiters: 0 };
        scope.pending.set(before.key, pending);
      }
      try {
        if (await waitForAnswer(pending, active) !== true) throw new Error(`External search denied: ${before.path}`);
      } finally {
        if (!pending.waiters && scope.pending.get(before.key) === pending) scope.pending.delete(before.key);
      }
    }
    active.throwIfAborted();
    if ((await fingerprint()).key !== before.key || mode !== readPermissionMode()) throw new Error('Search authorization changed');
    active.throwIfAborted();
    if (audit.hasSubscribers) audit.publish({ mode, purpose, action, reason });
  };
  return { assert, signal };
}
