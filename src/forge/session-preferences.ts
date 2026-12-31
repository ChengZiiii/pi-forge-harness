import { openSync, closeSync, fstatSync, readSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { DatabaseSync } from 'node:sqlite';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { PermissionMode } from './permission-mode.js';

export type SessionConcurrencyKind = 'agent' | 'crew' | 'swarm' | 'dynamic';
export type SessionLimit = number | 'unlimited';
export interface SessionPreferences {
  permission?: PermissionMode;
  concurrency?: Partial<Record<SessionConcurrencyKind, SessionLimit>>;
}
type HostContext = Pick<ExtensionContext, 'cwd' | 'sessionManager'>;
interface Identity { project: string; file: string; id: string; fileIdentity: string; }
export interface SessionBinding { readonly generation: symbol; }

/** Owns the current main session only. Construct with the already-open Forge ledger path. */
export class SessionPreferencesStore {
  private db: DatabaseSync;
  private current?: { token: SessionBinding; ctx: HostContext; id: string; file?: string; materialized?: boolean; cwd: string };
  constructor(ledgerPath: string) {
    const Database = (createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')).DatabaseSync;
    this.db = new Database(ledgerPath);
    this.db.exec('PRAGMA busy_timeout=5000');
    this.db.exec('CREATE TABLE IF NOT EXISTS session_preferences_v2 (project TEXT NOT NULL, session_file TEXT NOT NULL, session_id TEXT NOT NULL, file_identity TEXT NOT NULL, preferences TEXT NOT NULL, PRIMARY KEY(project, session_file, session_id, file_identity))');
  }
  bind(ctx: HostContext): SessionBinding {
    const token = Object.freeze({ generation: Symbol() });
    this.current = { token, ctx, id: ctx.sessionManager.getSessionId(), file: ctx.sessionManager.getSessionFile(), cwd: ctx.cwd };
    return token;
  }
  unbind(token: SessionBinding): void { if (this.current?.token === token) this.current = undefined; }
  close(): void { this.current = undefined; this.db.close(); }
  // A new Pi session can have a reserved path before its first turn. Do not
  // treat a broken, replaced or already materialized file as a new session.
  awaitingFile(token: SessionBinding): boolean {
    if (this.current?.token !== token || this.current.materialized) return false;
    const { ctx, id, file, cwd } = this.current;
    const name = ctx.sessionManager.getSessionFile();
    if (ctx.cwd !== cwd || ctx.sessionManager.getSessionId() !== id || (file && file !== name)) return false;
    return !name || !statSync(name, { throwIfNoEntry: false });
  }
  private identity(token: SessionBinding): Identity | undefined {
    if (this.current?.token !== token) return undefined;
    const { ctx } = this.current;
    try {
      const id = ctx.sessionManager.getSessionId();
      const name = ctx.sessionManager.getSessionFile();
      if (!id || !name || id !== this.current.id || (this.current.file && name !== this.current.file) || ctx.cwd !== this.current.cwd) return undefined;
      const project = realpathSync(ctx.cwd);
      if (!statSync(project).isDirectory()) return undefined;
      const file = realpathSync(name);
      const fd = openSync(file, 'r');
      try {
        const before = fstatSync(fd, { bigint: true });
        if (!before.isFile() || before.ino === 0n || before.birthtimeNs <= 0n) return undefined;
        const buf = Buffer.alloc(65536);
        const length = readSync(fd, buf, 0, buf.length, 0);
        const newline = buf.subarray(0, length).indexOf(10);
        if (newline < 0) return undefined;
        const header = JSON.parse(buf.subarray(0, newline).toString('utf8'));
        const after = statSync(file, { bigint: true });
        if (before.dev !== after.dev || before.ino !== after.ino || before.birthtimeNs !== after.birthtimeNs || header.type !== 'session' || header.id !== id || typeof header.cwd !== 'string' || realpathSync(header.cwd) !== project) return undefined;
        if (ctx.sessionManager.getSessionId() !== id || ctx.sessionManager.getSessionFile() !== name || this.current?.token !== token) return undefined;
        this.current.materialized = true;
        this.current.file ??= name;
        return { project, file, id, fileIdentity: `${before.dev}:${before.ino}:${before.birthtimeNs}` };
      } finally { closeSync(fd); }
    } catch { return undefined; }
  }
  read(token: SessionBinding): SessionPreferences | undefined {
    return this.readPreferences(token, false);
  }
  private readPreferences(token: SessionBinding, strict: boolean): SessionPreferences | undefined {
    const identity = this.identity(token);
    if (!identity) return undefined;
    const row = this.db.prepare('SELECT preferences FROM session_preferences_v2 WHERE project=? AND session_file=? AND session_id=? AND file_identity=?').get(identity.project, identity.file, identity.id, identity.fileIdentity) as { preferences: string } | undefined;
    if (!row) return {};
    try {
      const value: unknown = JSON.parse(row.preferences);
      if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
      const p = value as Record<string, unknown>;
      if (p.permission !== undefined && !['standard', 'readOnly', 'yolo'].includes(String(p.permission))) return undefined;
      if (p.concurrency !== undefined) {
        if (!p.concurrency || typeof p.concurrency !== 'object' || Array.isArray(p.concurrency)) {
          if (strict) return undefined;
          delete p.concurrency;
        } else {
          const valid: Record<string, unknown> = {};
          for (const [kind, limit] of Object.entries(p.concurrency)) {
            if (!['agent', 'crew', 'swarm', 'dynamic'].includes(kind) || !(limit === 'unlimited' || (typeof limit === 'number' && Number.isSafeInteger(limit) && limit > 0))) {
              if (strict) return undefined;
            } else valid[kind] = limit;
          }
          p.concurrency = valid;
        }
      }
      return p as SessionPreferences;
    } catch { return undefined; }
  }
  update(token: SessionBinding, change: (prefs: SessionPreferences) => void): boolean {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const prefs = this.readPreferences(token, true);
      if (!prefs) return false;
      change(prefs);
      if (!this.write(token, prefs)) return false;
      this.db.exec('COMMIT');
      return true;
    } finally { if (this.db.isTransaction) this.db.exec('ROLLBACK'); }
  }
  /** Returns false if the host has not yet materialized a verifiable session. */
  write(token: SessionBinding, preferences: SessionPreferences): boolean {
    const identity = this.identity(token);
    if (!identity) return false;
    if (preferences.concurrency && !Object.keys(preferences.concurrency).length) delete preferences.concurrency;
    if (!preferences.permission && !preferences.concurrency) {
      this.db.prepare('DELETE FROM session_preferences_v2 WHERE project=? AND session_file=? AND session_id=? AND file_identity=?').run(identity.project, identity.file, identity.id, identity.fileIdentity);
      return true;
    }
    this.db.prepare('INSERT INTO session_preferences_v2(project,session_file,session_id,file_identity,preferences) VALUES(?,?,?,?,?) ON CONFLICT(project,session_file,session_id,file_identity) DO UPDATE SET preferences=excluded.preferences').run(identity.project, identity.file, identity.id, identity.fileIdentity, JSON.stringify(preferences));
    return true;
  }
}
