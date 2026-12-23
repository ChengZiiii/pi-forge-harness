import { channel } from 'node:diagnostics_channel';
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { canonicalClaimPath } from './ledger.js';
import {
  clearSessionPermissionState,
  permissionEpoch,
  type ResolvedPermission,
} from './permission-mode.js';

import { resolveOwnerPermission, type PermissionOwner } from './permission-gate.js';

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
  metadata: boolean;
}
interface Grants {
  project?: string;
  /** Snapshot of the resolved policy that produced the current grants. */
  resolution?: string;
  epoch?: symbol;
  memory?: boolean;
  revision: number;
  ordinaryRevision: number;
  /** Ordinary approvals remembered for this session (only when session memory is on). */
  approved: Set<string>;
  /** Git metadata grants are deduplicated independently of mode and memory. */
  metadataApproved: Set<string>;
  pending: Map<string, Pending>;
  lifetime: AbortController;
}
const sessions = new Map<string, Grants>();
const audit = channel('pi-forge:permissions');

function abortPending(grants: Grants | undefined, ordinaryOnly: boolean): void {
  if (!grants) return;
  for (const [key, request] of grants.pending) {
    if (ordinaryOnly && request.metadata) continue;
    grants.pending.delete(key);
    request.controller.abort();
  }
}

function dropGrants(sessionId: string): void {
  const grants = sessions.get(sessionId);
  sessions.delete(sessionId);
  grants?.lifetime.abort();
  for (const request of grants?.pending.values() ?? []) request.controller.abort();
}

/** Revoke only remembered ordinary approvals (memory toggle off); metadata dedup stays. */
export function clearSessionOrdinaryGrants(sessionId: string): void {
  const grants = sessions.get(sessionId);
  if (!grants) return;
  grants.ordinaryRevision++;
  grants.approved.clear();
  abortPending(grants, true);
}

/** Revoke every search approval of one session, keeping its mode override/memory switch. */
export function clearSessionApprovals(sessionId: string): void {
  const grants = sessions.get(sessionId);
  if (!grants) return;
  grants.revision++;
  grants.approved.clear();
  grants.metadataApproved.clear();
  abortPending(grants, false);
}

/** Session teardown: grants, pending prompts and session-only permission state. */
export function clearSessionGrants(sessionId: string): void {
  dropGrants(sessionId);
  clearSessionPermissionState(sessionId);
}

/** Global policy change: drop every session's cached grants without touching session state. */
export function invalidatePermissionGrants(project?: string): void {
  if (!project) {
    for (const id of [...sessions.keys()]) dropGrants(id);
    return;
  }
  let key: string;
  try { key = canonicalClaimPath(project); } catch { return; }
  for (const [id, grants] of sessions) {
    try { if (grants.project && canonicalClaimPath(grants.project) === key) dropGrants(id); } catch { /* unknown identities stay isolated */ }
  }
}

function resolutionKey(resolved: ResolvedPermission): string {
  return `${resolved.mode}|${resolved.legacy ? 'legacy' : 'current'}|${resolved.source}`;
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
  /** Normalized search parameters bind remembered external-target approval. */
  query?: Record<string, unknown>;
  ask?: Ask;
  owner?: AbortSignal;
  /** Policy owner may differ from the execution root (a Worker worktree). */
  permissionOwner?: PermissionOwner;
}) {
  const { principal, project, action, ask } = input;
  const queryKey = JSON.stringify(input.query ?? {});
  const owner = input.permissionOwner ?? { sessionId: input.sessionId, project };
  const sessionId = owner.sessionId ?? '';
  const policyProject = owner.project ?? '';
  let grants = sessions.get(sessionId);
  if (grants && grants.project && policyProject && canonicalClaimPath(grants.project) !== canonicalClaimPath(policyProject)) {
    dropGrants(sessionId);
    grants = undefined;
  }
  if (!grants) {
    grants = {
      revision: 0,
      ordinaryRevision: 0,
      approved: new Set(),
      metadataApproved: new Set(),
      pending: new Map(),
      project: policyProject,
      lifetime: new AbortController(),
    };
    sessions.set(sessionId, grants);
  } else if (!grants.project) {
    grants.project = policyProject;
  }
  const scope = grants;
  const signal = input.owner ? AbortSignal.any([input.owner, scope.lifetime.signal]) : scope.lifetime.signal;
  // Resolve and track the same owner verdict, even when a session override masks it.
  const snapshot = () => {
    const projectTrusted = owner.isProjectTrusted ? owner.isProjectTrusted() === true : owner.projectTrusted === true;
    return {
      epoch: permissionEpoch(sessionId, policyProject, projectTrusted),
      resolved: resolveOwnerPermission({ sessionId, project: policyProject, projectTrusted }),
    };
  };
  // Each search has its own signal. A later metadata prompt must not renew an
  // earlier directory approval, nor should ordinary revocation affect Git-only runs.
  const runs = new WeakMap<AbortSignal, { epoch: symbol; revision: number; ordinaryRevision?: number }>();
  const checkAuthorization = (caller: AbortSignal) => {
    // The run signal is an identity key even after normal engine cleanup aborts it.
    signal.throwIfAborted();
    const run = runs.get(caller);
    if (!run) return;
    const { epoch, resolved } = snapshot();
    if (run.epoch !== epoch || run.revision !== scope.revision || resolutionKey(resolved) !== scope.resolution ||
        (run.ordinaryRevision !== undefined && (run.ordinaryRevision !== scope.ordinaryRevision || resolved.sessionMemory !== scope.memory))) {
      throw new Error('Search authorization changed');
    }
  };
  const assert = async (raw: unknown, caller?: AbortSignal) => {
    if (!raw || typeof raw !== 'object' || !('action' in raw)) throw new Error('Unknown permission request');
    if (raw.action === action && (action === 'grep' || action === 'glob')) return;
    const request = raw as { action: unknown; purpose?: Purpose; resources?: unknown };
    const purpose = request.purpose;
    const metadata = purpose === 'git-config' || purpose === 'git-ignore';
    const target = Array.isArray(request.resources) && request.resources.length === 1 ? request.resources[0] : undefined;
    if (!sessionId || !principal || !isAbsolute(project) || !isAbsolute(policyProject) || (action !== 'grep' && action !== 'glob') ||
        request.action !== 'external_directory' || (!metadata && purpose !== 'file' && purpose !== 'directory') ||
        typeof target !== 'string' || !isAbsolute(target) || /[\x00-\x1f]/.test(target)) {
      throw new Error('Invalid external search permission');
    }
    const active = caller ? AbortSignal.any([caller, signal]) : signal;
    active.throwIfAborted();
    const fingerprint = async () => {
      const [root, file] = await Promise.all([identity(project), identity(target)]);
      if (!root.directory || file.directory !== (purpose === 'directory')) throw new Error('Search target changed');
      return { key: JSON.stringify([policyProject, root, principal, metadata ? 'metadata' : action, purpose, file, metadata ? '' : queryKey]), path: file.canonical };
    };
    const before = await fingerprint();
    active.throwIfAborted();
    if (caller) checkAuthorization(caller);
    const { resolved, epoch } = snapshot();
    const key = resolutionKey(resolved);
    if (scope.epoch !== epoch || scope.resolution !== key) {
      clearSessionApprovals(sessionId);
      scope.epoch = epoch;
      scope.resolution = key;
    } else if (scope.memory !== resolved.sessionMemory) {
      clearSessionOrdinaryGrants(sessionId);
    }
    scope.memory = resolved.sessionMemory;
    const { revision, ordinaryRevision } = scope;
    const stillAuthorized = async () => {
      if ((await fingerprint()).key !== before.key) return false;
      const { resolved: after, epoch: afterEpoch } = snapshot();
      return afterEpoch === epoch && scope.revision === revision && resolutionKey(after) === key &&
        (metadata || (scope.ordinaryRevision === ordinaryRevision && after.sessionMemory === resolved.sessionMemory));
    };
    const automatic = resolved.mode === 'readOnly' || resolved.mode === 'yolo';
    let reason = 'confirmed';
    if (automatic) reason = 'automatic-read';
    else if (metadata && scope.metadataApproved.has(before.key)) reason = 'session-grant';
    else if (!metadata && resolved.sessionMemory && scope.approved.has(before.key)) reason = 'session-grant';
    else {
      if (!ask) throw new Error('External search denied: no interactive approval');
      let pending = scope.pending.get(before.key);
      if (!pending || pending.controller.signal.aborted) {
        const controller = new AbortController();
        const answer = Promise.resolve().then(async () => {
          if (controller.signal.aborted || await ask([before.path], controller.signal, purpose) !== true) return false;
          if (!await stillAuthorized()) return false;
          if (controller.signal.aborted || scope.lifetime.signal.aborted) return false;
          // Publish before settling the shared promise: a new caller can arrive
          // while the first waiter is still rechecking its own target.
          if (metadata) scope.metadataApproved.add(before.key);
          else if (resolved.sessionMemory) scope.approved.add(before.key);
          return true;
        }).catch(() => false);
        pending = { controller, answer, waiters: 0, metadata };
        scope.pending.set(before.key, pending);
      }
      try {
        if (await waitForAnswer(pending, active) !== true) throw new Error(`External search denied: ${before.path}`);
      } finally {
        if (!pending.waiters && scope.pending.get(before.key) === pending) scope.pending.delete(before.key);
      }
    }
    active.throwIfAborted();
    if (!await stillAuthorized()) throw new Error('Search authorization changed');
    active.throwIfAborted();
    if (caller) {
      const run = runs.get(caller) ?? { epoch, revision };
      if (!metadata) run.ordinaryRevision ??= ordinaryRevision;
      runs.set(caller, run);
      checkAuthorization(caller);
    }
    if (audit.hasSubscribers) {
      audit.publish({
        mode: resolved.mode,
        legacy: resolved.legacy,
        source: resolved.source,
        sessionMemory: resolved.sessionMemory,
        purpose,
        action,
        reason,
      });
    }
  };
  return { assert: Object.assign(assert, { checkAuthorization }), signal };
}
