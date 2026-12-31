import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, renameSync, appendFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { SessionPreferencesStore } from '../src/forge/session-preferences.js';
import { DatabaseSync } from 'node:sqlite';
import { activePreferences, startPreferences, stopPreferences } from '../src/forge/preference-binding.js';
import { getSessionPermissionOverride, setSessionPermissionOverride, clearSessionPermissionState } from '../src/forge/permission-mode.js';
import type { AgentManager } from '../src/agent-manager.js';

describe('session preferences binding', () => {
  it('preserves valid permission and concurrency when a separate limit is corrupt', () => {
    const root = mkdtempSync(join(tmpdir(), 'forge-pref-corrupt-'));
    const file = join(root, 'a.jsonl'), dbPath = join(root, 'ledger.sqlite');
    writeFileSync(file, JSON.stringify({ type: 'session', id: 'a', cwd: root }) + '\n');
    const ctx = { cwd: root, sessionManager: { getSessionId: () => 'a', getSessionFile: () => file } } as unknown as ExtensionContext;
    const store = new SessionPreferencesStore(dbPath);
    try {
      const token = store.bind(ctx);
      expect(store.write(token, { permission: 'readOnly', concurrency: { crew: 2 } })).toBe(true);
      const db = new DatabaseSync(dbPath);
      const corrupt = JSON.stringify({ permission: 'readOnly', concurrency: { agent: -1, crew: 2 } });
      db.prepare('UPDATE session_preferences_v2 SET preferences = ?').run(corrupt);
      expect(store.read(token)).toEqual({ permission: 'readOnly', concurrency: { crew: 2 } });
      expect(store.update(token, p => { p.permission = 'yolo'; })).toBe(false);
      expect(db.prepare('SELECT preferences FROM session_preferences_v2').get()?.preferences).toBe(corrupt);
      db.close();
    } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
  });
  it('does not restore preferences after same-path file replacement', () => {
    const root = mkdtempSync(join(tmpdir(), 'forge-pref-replace-'));
    const file = join(root, 'a.jsonl'), replacement = join(root, 'replacement.jsonl'), dbPath = join(root, 'ledger.sqlite');
    writeFileSync(file, JSON.stringify({ type: 'session', id: 'a', cwd: root }) + '\n');
    const ctx = { cwd: root, sessionManager: { getSessionId: () => 'a', getSessionFile: () => file } } as unknown as ExtensionContext;
    let store = new SessionPreferencesStore(dbPath);
    try {
      let token = store.bind(ctx);
      expect(store.write(token, { permission: 'readOnly' })).toBe(true);
      appendFileSync(file, '{"type":"message"}\n');
      expect(store.read(token)?.permission).toBe('readOnly');
      store.close();
      copyFileSync(file, replacement); renameSync(file, join(root, 'original.jsonl')); renameSync(replacement, file);
      store = new SessionPreferencesStore(dbPath); token = store.bind(ctx);
      expect(store.read(token)).toEqual({});
      expect(store.update(token, p => { p.permission = 'yolo'; })).toBe(true);
      expect(store.read(token)?.permission).toBe('yolo');
    } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
  });
  it('uses temporary concurrency before the original session file exists and flushes it', () => {
    const root = mkdtempSync(join(tmpdir(), 'forge-pref-pending-'));
    const file = join(root, 'a.jsonl'), dbPath = join(root, 'ledger.sqlite');
    const notices: string[] = [];
    const ctx = { cwd: root, mode: 'rpc', sessionManager: { getSessionId: () => 'a', getSessionFile: () => file }, ui: { notify: (s: string) => notices.push(s) } } as unknown as ExtensionContext;
    let resolver: ((kind: 'agent', run?: number) => { value: unknown }) | undefined;
    const manager = { setConcurrencyResolver: (f: typeof resolver) => { resolver = f; }, refreshConcurrency: () => {} } as unknown as AgentManager;
    try {
      startPreferences(ctx, manager, dbPath);
      const binding = activePreferences()!;
      expect(binding.adapter.write(ctx, 'agent', 'session', 5)).toBe('temporary');
      expect(binding.adapter.read(ctx, 'agent')).toMatchObject({ effective: 5, source: 'session' });
      const page = binding.adapter.readPage!(ctx);
      for (const kind of ['agent', 'crew', 'swarm', 'dynamic'] as const) expect(page[kind]).toEqual(binding.adapter.read(ctx, kind));
      expect(resolver!('agent').value).toBe(5);
      expect(resolver!('agent', 2)).toMatchObject({ value: 2, source: 'run' });
      writeFileSync(file, JSON.stringify({ type: 'session', id: 'a', cwd: root }) + String.fromCharCode(10));
      binding.flush();
      stopPreferences('a');
      startPreferences(ctx, manager, dbPath);
      expect(activePreferences()!.adapter.read(ctx, 'agent')).toMatchObject({ effective: 5, source: 'session' });
      expect(resolver!('agent').value).toBe(5);
      renameSync(file, file + '.old');
      expect(activePreferences()!.adapter.write(ctx, 'crew', 'session', 2)).toBe(false);
    } finally { stopPreferences('a'); clearSessionPermissionState('a'); rmSync(root, { recursive: true, force: true }); }
  });
  it('does not accept a mode change when SQLite fails', () => {
    const root = mkdtempSync(join(tmpdir(), 'forge-pref-failure-'));
    const dbPath = join(root, 'ledger.sqlite'), file = join(root, 'a.jsonl');
    writeFileSync(file, JSON.stringify({ type: 'session', id: 'a', cwd: root }) + '\n');
    const notifications: string[] = [];
    const ctx = { cwd: root, mode: 'rpc', sessionManager: { getSessionId: () => 'a', getSessionFile: () => file }, ui: { notify: (s: string) => notifications.push(s) } } as unknown as ExtensionContext;
    const manager = { setConcurrencyResolver: () => {} } as unknown as AgentManager;
    try {
      startPreferences(ctx, manager, dbPath);
      setSessionPermissionOverride('a', 'readOnly');
      const db = new DatabaseSync(dbPath); db.exec('DROP TABLE session_preferences_v2'); db.close();
      expect(activePreferences()!.permission('a', 'yolo', ctx.ui)).toBe(false);
      expect(getSessionPermissionOverride('a')).toBe('readOnly');
      expect(notifications).toContain('Could not save session preference; the effective mode was not changed.');
    } finally { stopPreferences('a'); clearSessionPermissionState('a'); rmSync(root, { recursive: true, force: true }); }
  });
  it('isolates projects, copies and sessions; revalidates delayed files and stale bindings', () => {
    const root = mkdtempSync(join(tmpdir(), 'forge-session-pref-'));
    try {
      const project = join(root, 'project'), other = join(root, 'other'); mkdirSync(project); mkdirSync(other);
      const file = join(root, 'a.jsonl'), copy = join(root, 'copy.jsonl');
      let id = 'a', currentFile: string | undefined = file, cwd = project;
      const ctx = { get cwd() { return cwd; }, sessionManager: { getSessionId: () => id, getSessionFile: () => currentFile } } as unknown as ExtensionContext;
      const store = new SessionPreferencesStore(join(root, 'ledger.sqlite'));
      const a = store.bind(ctx);
      expect(store.write(a, { permission: 'readOnly' })).toBe(false);
      writeFileSync(file, JSON.stringify({ type: 'session', id, cwd }) + '\n');
      expect(store.write(a, { permission: 'readOnly', concurrency: { agent: 'unlimited' } })).toBe(true);
      copyFileSync(file, copy); currentFile = copy;
      expect(store.read(a)).toBeUndefined();
      const b = store.bind(ctx);
      expect(store.write(a, { permission: 'yolo' })).toBe(false);
      expect(store.write(b, { permission: 'yolo' })).toBe(true);
      currentFile = file; expect(store.read(b)).toBeUndefined();
      const original = store.bind(ctx); expect(store.read(original)?.permission).toBe('readOnly');
      cwd = other; expect(store.read(b)).toBeUndefined();
      cwd = project; id = 'different'; expect(store.read(b)).toBeUndefined();
      id = 'a'; currentFile = undefined; expect(store.read(b)).toBeUndefined();
      store.unbind(b); store.close();
      const reopened = new SessionPreferencesStore(join(root, 'ledger.sqlite')); currentFile = file;
      const resumed = reopened.bind(ctx); expect(reopened.read(resumed)?.permission).toBe('readOnly');
      expect(reopened.write(resumed, {})).toBe(true); expect(reopened.read(resumed)).toEqual({}); reopened.close();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
