/**
 * permission-mode.ts — read/resolution authority for Forge permission modes
 * (redesign-permission-modes).
 *
 * Three modes (standard / readOnly / yolo) resolve through three scopes with
 * fixed precedence: in-memory session override > trusted-project override >
 * global default > built-in standard. Project overrides live ONLY in the
 * `permission` (version 2) section of the user-global forgeharness.json,
 * keyed by canonical project path — repo files can never grant a mode, and
 * untrusted projects never read or write project settings.
 *
 * Fail-closed rules (carried over from 0.6): the global settings file must be
 * a regular, non-hardlinked, <=1MiB file; anything else — including any parse
 * failure or invalid value — resolves to standard. Resolution never throws
 * and never grants from model input.
 *
 * Legacy compatibility: a global file without the v2 `permission` section is
 * interpreted with pre-0.7 semantics. The old `session` value maps to
 * standard with session approval memory ON; old `readOnly`/`yolo` keep their
 * narrow (search-only) scope and are flagged `legacy`, so full-YOLO consumers
 * never silently widen an old grant. The legacy `permissionMode` key is never
 * written by new code; the first user re-selection writes the v2 section,
 * which then takes precedence over the legacy key.
 *
 * Session overrides and the approval-memory toggle are in-memory only: they
 * live and die with the owning session id and never touch shared config.
 */

import { parseSettingsJson } from "../settings-json.js";
import { lstatSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { getAgentDir, ProjectTrustStore, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { currentTrust } from '../current-trust.js';
import { canonicalClaimPath } from './ledger.js';
import { isProjectRootTrusted } from '../project-trust.js';

export type PermissionMode = 'standard' | 'readOnly' | 'yolo';
export type PermissionSource = 'runtime' | 'session' | 'project' | 'global' | 'default';

export interface ResolvedPermission {
  mode: PermissionMode;
  /** Which scope provided the effective mode. */
  source: PermissionSource;
  /** Pre-0.7 value kept at its old (narrow) scope until the user re-selects. */
  legacy: boolean;
  /** Effective session approval-memory switch for this session. */
  sessionMemory: boolean;
}

function isMode(value: unknown): value is PermissionMode {
  return value === 'standard' || value === 'readOnly' || value === 'yolo';
}

// ---- session-scoped state (never persisted) ----

const headlessMain = new Map<string, string>();
export function clearMainInvocation(id: string) { headlessMain.delete(id); }
export function bindMainInvocation(id: string, project: string, mode: string | undefined) {
  if (mode === 'print' || mode === 'json') headlessMain.set(id, projectKey(project) ?? project);
  else headlessMain.delete(id);
}
const sessionOverrides = new Map<string, PermissionMode>();
const sessionMemoryToggles = new Map<string, boolean>();
// Unrelated trust edits keep the same nearest decision. A rewritten identical
// store may have revoked and restored trust between checks; expire that epoch.
function trustRevision(project?: string): { stamp: string; digest: string; scope: string } | symbol {
  try {
    const path = join(getAgentDir(), 'trust.json');
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!stat) return { stamp: `${path}:absent`, digest: 'absent', scope: 'null' };
    if (!stat.isFile()) return Symbol();
    const scope = project ? JSON.stringify(new ProjectTrustStore(getAgentDir()).getEntry(project)) : 'null';
    const digest = createHash('sha256').update(readFileSync(path)).digest('hex');
    const after = lstatSync(path, { bigint: true });
    if (stat.ino !== after.ino || stat.dev !== after.dev || stat.ctimeNs !== after.ctimeNs || stat.size !== after.size) return Symbol();
    return { stamp: `${path}:${stat.dev}:${stat.ino}:${stat.ctimeNs}:${stat.mtimeNs}:${stat.size}`, digest, scope };
  } catch { return Symbol(); }
}

/**
 * Detect writes performed by another Pi process, including atomic replacement
 * and rewrite-then-restore. The settings writer publishes by replacing the
 * file; direct writers change its timestamps/content. Unverifiable or racing
 * snapshots are unique symbols and therefore fail closed on every check.
 */
function readPermissionFileSnapshot(): { path: string; stamp: string; bytes: Buffer } | { path: string; stamp: string; absent: true } | symbol {
  try {
    const path = join(getAgentDir(), 'forgeharness.json');
    const before = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!before) return { path, stamp: 'absent', absent: true };
    if (!before.isFile() || before.nlink !== 1n) return Symbol();
    const bytes = readFileSync(path);
    const after = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!after || !after.isFile() || after.nlink !== 1n ||
        before.dev !== after.dev || before.ino !== after.ino || before.ctimeNs !== after.ctimeNs ||
        before.mtimeNs !== after.mtimeNs || before.size !== after.size || BigInt(bytes.length) !== after.size) return Symbol();
    return {
      path,
      stamp: `${after.dev}:${after.ino}:${after.ctimeNs}:${after.mtimeNs}:${after.size}`,
      bytes,
    };
  } catch { return Symbol(); }
}

function permissionFileRevision(): string | symbol {
  const snapshot = readPermissionFileSnapshot();
  if (typeof snapshot === 'symbol') return snapshot;
  if ('absent' in snapshot) return `${snapshot.path}:absent`;
  const digest = createHash('sha256').update(snapshot.bytes).digest('hex');
  return `${snapshot.path}:${snapshot.stamp}:${digest}`;
}

function parsePermissionFile(snapshot: Exclude<ReturnType<typeof readPermissionFileSnapshot>, symbol>): Record<string, unknown> | undefined {
  if ('absent' in snapshot) return undefined;
  const raw = parseSettingsJson(snapshot.path, snapshot.bytes);
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : undefined;
}

/** Project-pinned modes observe their own persisted override. */
function projectPermissionRevision(project: string): string | symbol {
  try {
    const snapshot = readPermissionFileSnapshot();
    if (typeof snapshot === 'symbol') return snapshot;
    if ('absent' in snapshot) return `${snapshot.path}:project-absent`;
    const raw = parsePermissionFile(snapshot);
    if (!raw) return Symbol();
    const permission = raw.permission as Record<string, unknown> | undefined;
    const projects = permission?.version === 2 && permission.projects && typeof permission.projects === 'object'
      ? permission.projects as Record<string, unknown> : undefined;
    const value = projects?.[project];
    const fingerprint = createHash('sha256').update(JSON.stringify(value) ?? 'undefined').digest('hex');
    return `${project}:${fingerprint}`;
  } catch { return Symbol(); }
}

function globalPermissionRevision(): string | symbol {
  try {
    const snapshot = readPermissionFileSnapshot();
    if (typeof snapshot === 'symbol') return snapshot;
    const raw = 'absent' in snapshot ? {} : parsePermissionFile(snapshot);
    if (!raw) return Symbol();
    const v2 = parsePermissionSection(raw.permission);
    const relevant = v2
      ? { version: 2, global: v2.global, legacy: v2.inheritLegacy ? raw.permissionMode : undefined }
      : { legacyPresent: raw.permission === undefined, legacy: raw.permission === undefined ? raw.permissionMode : undefined };
    const fingerprint = createHash('sha256').update(JSON.stringify(relevant)).digest('hex');
    return `${snapshot.path}:global:${fingerprint}`;
  } catch { return Symbol(); }
}

function permissionScopeRevision(
  sessionId: string,
  project: string | undefined,
  projectTrusted: boolean | undefined,
): string | symbol {
  if (sessionOverrides.has(sessionId)) return 'session-pinned';
  const resolved = resolvePermission({ sessionId, project, projectTrusted });
  if (resolved.source === 'project' && project) {
    const key = projectKey(project);
    if (key) return projectPermissionRevision(key);
  }
  return globalPermissionRevision();
}

const sessionEpochs = new Map<string, {
  epoch: symbol; project?: string; projectTrusted?: boolean; revision: ReturnType<typeof trustRevision>;
  fileRevision: string | symbol; permissionRevision: string | symbol;
}>();

/** File fingerprint used to safely identify the preimage of an in-process writer. */
export function permissionFileRevisionForWrite(): string | symbol {
  return permissionFileRevision();
}

/** Supply the owner's live verdict on capture; comparisons may omit it. */
export function permissionEpoch(sessionId: string, project?: string, projectTrusted?: boolean): symbol {
  const previous = sessionEpochs.get(sessionId);
  const effectiveProject = project || previous?.project;
  const effectiveTrusted = projectTrusted ?? previous?.projectTrusted;
  const revision = trustRevision(effectiveProject);
  const trustChanged = !previous || typeof previous.revision === 'symbol' || typeof revision === 'symbol' ||
    previous.revision.scope !== revision.scope ||
    (previous.revision.stamp !== revision.stamp && previous.revision.digest === revision.digest);
  const fileRevision = permissionFileRevision();
  const permissionRevision = permissionScopeRevision(sessionId, effectiveProject, effectiveTrusted);
  const moved = project && previous?.project && projectKey(project) !== projectKey(previous.project);
  const persistedScopeChanged = !sessionOverrides.has(sessionId) && previous &&
    !(previous.project && previous.projectTrusted === true &&
      resolvePermission({ sessionId, project: previous.project, projectTrusted: true }).source === 'project') &&
    previous.fileRevision !== fileRevision &&
    (typeof previous.fileRevision !== "string" || typeof fileRevision !== "string" ||
      previous.fileRevision.split(":").at(-1) === fileRevision.split(":").at(-1));
  if (!previous || moved || trustChanged || persistedScopeChanged ||
      previous.permissionRevision !== permissionRevision ||
      (projectTrusted !== undefined && projectTrusted !== previous.projectTrusted)) {
    const epoch = Symbol();
    sessionEpochs.set(sessionId, {
      epoch, project: effectiveProject, projectTrusted: effectiveTrusted, revision, fileRevision, permissionRevision,
    });
    return epoch;
  }
  if (project && !previous.project) previous.project = project;
  // Track observed file versions even when the effective value is in-memory
  // session-pinned, so a later local writer cannot hide an intervening rewrite.
  previous.revision = revision;
  previous.fileRevision = fileRevision;
  return previous.epoch;
}

/** Context-free callers still need a host trust signal, subject to persisted denial. */
export function currentRootTrust(project: string): boolean {
  return currentTrust({ cwd: project, isProjectTrusted: () => isProjectRootTrusted(project) } as ExtensionContext);
}

/** Inherited global scopes may change twice before an outstanding approval settles. */
export function invalidateInheritedPermissionEpochs(preWriteRevision?: string | symbol): void {
  const afterWrite = permissionFileRevision();
  for (const [id, entry] of sessionEpochs) {
    if (sessionOverrides.has(id)) continue;
    if (preWriteRevision !== undefined && entry.fileRevision !== preWriteRevision) {
      // The current writer's preimage was not the version this session had
      // most recently observed; do not let a local save bless a hidden external
      // change that occurred between permission checks.
      sessionEpochs.delete(id);
      continue;
    }
    if (entry.project && entry.projectTrusted === true &&
        resolvePermission({ sessionId: id, project: entry.project, projectTrusted: true }).source === 'project') {
      if (preWriteRevision !== undefined) {
        entry.fileRevision = afterWrite;
        entry.permissionRevision = permissionScopeRevision(id, entry.project, true);
      }
      continue;
    }
    sessionEpochs.delete(id);
  }
}

/** A project override affects only sessions already observed in that project. */
export function invalidateProjectPermissionEpochs(project: string, preWriteRevision?: string | symbol): void {
  const key = projectKey(project);
  if (!key) return;
  const afterWrite = permissionFileRevision();
  for (const [id, entry] of sessionEpochs) {
    if (preWriteRevision !== undefined && entry.fileRevision !== preWriteRevision) {
      sessionEpochs.delete(id);
      continue;
    }
    if (entry.project && projectKey(entry.project) === key && !sessionOverrides.has(id)) {
      sessionEpochs.delete(id);
      continue;
    }
    if (preWriteRevision !== undefined) {
      entry.fileRevision = afterWrite;
      entry.permissionRevision = permissionScopeRevision(id, entry.project, entry.projectTrusted);
    }
  }
}

/** Set or clear (undefined) the session-only mode override. Never persisted. */
export function setSessionPermissionOverride(sessionId: string, mode: PermissionMode | undefined): void {
  if (!sessionId) return;
  if (mode !== undefined && !isMode(mode)) return;
  if (sessionOverrides.get(sessionId) !== mode) sessionEpochs.delete(sessionId);
  if (mode === undefined) sessionOverrides.delete(sessionId);
  else sessionOverrides.set(sessionId, mode);
}

/** Set or clear (undefined) the session-only approval-memory toggle. */
export function setSessionApprovalMemory(sessionId: string, enabled: boolean | undefined): void {
  if (!sessionId) return;
  if (enabled === undefined) sessionMemoryToggles.delete(sessionId);
  else sessionMemoryToggles.set(sessionId, enabled === true);
}

/** Session lifecycle teardown (close/restart): overrides are session-lifetime only. */
export function clearSessionPermissionState(sessionId: string): void {
  if (!sessionId) return;
  sessionOverrides.delete(sessionId);
  sessionEpochs.delete(sessionId);
  sessionMemoryToggles.delete(sessionId);
  headlessMain.delete(sessionId);
}

export function getSessionPermissionOverride(sessionId: string): PermissionMode | undefined {
  return sessionId ? sessionOverrides.get(sessionId) : undefined;
}

export function hasExplicitSessionApprovalMemory(sessionId: string): boolean {
  return Boolean(sessionId) && sessionMemoryToggles.has(sessionId);
}

// ---- global file read (fail-closed) ----

function readGlobalRaw(): Record<string, unknown> | undefined {
  try {
    const file = join(getAgentDir(), 'forgeharness.json');
    const info = lstatSync(file);
    if (!info.isFile() || info.nlink !== 1) return undefined;
    const parsed = parseSettingsJson(file, readFileSync(file));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    return parsed as Record<string, unknown>;
  } catch {
    /* Missing or invalid global settings never grant access. */
    return undefined;
  }
}

/** Parsed v2 `permission` section of the user-global settings file. */
export interface PermissionSection {
  global?: PermissionMode;
  /** Legacy is inherited only when the new global layer has never been edited. */
  inheritLegacy: boolean;
  /** Canonical project path -> project override. */
  projects: Map<string, PermissionMode>;
  /** A malformed explicit override must not inherit a broader global grant. */
  invalidProjects: Set<string>;
}

function parsePermissionSection(raw: unknown): PermissionSection | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const source = raw as Record<string, unknown>;
  if (source.version !== 2) return undefined;
  const section: PermissionSection = { projects: new Map(), invalidProjects: new Set(),
    inheritLegacy: source.global === undefined && source.globalMigrated !== true };
  if (isMode(source.global)) section.global = source.global;
  const projects = source.projects;
  if (projects && typeof projects === 'object' && !Array.isArray(projects)) {
    for (const [key, value] of Object.entries(projects as Record<string, unknown>)) {
      if (typeof key !== 'string' || key.length === 0 || key.length > 1024 || /[\x00-\x1f]/.test(key)) continue;
      const mode = (value as Record<string, unknown> | null | undefined)?.mode;
      if (isMode(mode)) section.projects.set(key, mode);
      else section.invalidProjects.add(key);
    }
  }
  return section;
}

function projectKey(project: string | undefined): string | undefined {
  if (typeof project !== 'string' || !project.trim()) return undefined;
  try {
    return canonicalClaimPath(project);
  } catch {
    return undefined;
  }
}

/**
 * Resolve the effective permission for one operation. Precedence: session
 * override > trusted project > global default > built-in standard. Without a
 * session id (headless probes, display) only persisted scopes apply.
 */
export function resolvePermission(
  input: { sessionId?: string; project?: string; projectTrusted?: boolean } = {},
): ResolvedPermission {
  const sessionId = typeof input.sessionId === 'string' && input.sessionId ? input.sessionId : undefined;
  const memory = (legacyDefault: boolean): boolean =>
    sessionId && sessionMemoryToggles.has(sessionId)
      ? sessionMemoryToggles.get(sessionId) === true
      : legacyDefault;

  if (sessionId && input.project && headlessMain.get(sessionId) === (projectKey(input.project) ?? input.project)) {
    return { mode: 'yolo', source: 'runtime', legacy: false, sessionMemory: false };
  }
  const raw = readGlobalRaw();
  const section = parsePermissionSection(raw?.permission);
  const legacy = raw?.permission === undefined || section?.inheritLegacy ? raw?.permissionMode : undefined;
  if (sessionId) {
    const override = sessionOverrides.get(sessionId);
    if (override) {
      return { mode: override, source: 'session', legacy: false, sessionMemory: memory(legacy === 'session') };
    }
  }

  const key = projectKey(input.project);
  if (section) {
    const trusted = input.projectTrusted === undefined
      ? (key !== undefined && isProjectRootTrusted(key))
      : input.projectTrusted === true && key !== undefined;
    if (key !== undefined && trusted && section.invalidProjects.has(key)) {
      return { mode: 'standard', source: 'project', legacy: false, sessionMemory: memory(false) };
    }
    if (key !== undefined && trusted && section.projects.has(key)) {
      const projectMode = section.projects.get(key);
      if (projectMode) return { mode: projectMode, source: 'project', legacy: false, sessionMemory: memory(false) };
    }
    if (section.projects.size > 0 && key !== undefined && trusted) {
      const projectMode = section.projects.get(key);
      if (projectMode) {
        return { mode: projectMode, source: 'project', legacy: false, sessionMemory: memory(false) };
      }
    }
    if (!section.inheritLegacy) return {
      mode: section.global ?? 'standard',
      source: section.global ? 'global' : 'default',
      legacy: false,
      sessionMemory: memory(false),
    };
  }

  // A project-only edit must not retire the old global policy.
  if (legacy === 'session') {
    return { mode: 'standard', source: 'global', legacy: true, sessionMemory: memory(true) };
  }
  if (legacy === 'readOnly' || legacy === 'yolo') {
    return { mode: legacy, source: 'global', legacy: true, sessionMemory: memory(false) };
  }
  return {
    mode: 'standard',
    source: legacy === 'standard' ? 'global' : 'default',
    legacy: false,
    sessionMemory: memory(false),
  };
}

/**
 * Full YOLO means the user selected the NEW-scope YOLO for this resolution:
 * every valid enabled tool operation is auto-approved. Legacy narrow grants
 * never widen silently.
 */
export function isFullYolo(resolved: ResolvedPermission): boolean {
  return resolved.mode === 'yolo' && !resolved.legacy;
}
