import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clearSessionGrants, clearSessionOrdinaryGrants, invalidatePermissionGrants, searchPermission } from '../src/forge/permission-policy.js';
import { ProjectTrustStore } from '@earendil-works/pi-coding-agent';
import { invalidateInheritedPermissionEpochs, invalidateProjectPermissionEpochs, resolvePermission, setSessionPermissionOverride } from '../src/forge/permission-mode.js';
import { runForgeSearch } from '../src/forge/tools/index.js';

const resolution = vi.hoisted(() => ({
  current: { mode: 'standard', source: 'global', legacy: false, sessionMemory: false } as {
    mode: 'standard' | 'readOnly' | 'yolo';
    source: 'session' | 'project' | 'global' | 'default';
    legacy: boolean;
    sessionMemory: boolean;
  },
}));
const setMode = (value: 'standard' | 'session' | 'readOnly' | 'yolo') => {
  resolution.current = value === 'session'
    ? { mode: 'standard', source: 'global', legacy: true, sessionMemory: true }
    : value === 'standard'
      ? { mode: 'standard', source: 'global', legacy: false, sessionMemory: false }
      : { mode: value, source: 'global', legacy: false, sessionMemory: false };
};
vi.mock(import('../src/forge/permission-mode.js'), async original => ({
  ...await original(),
  resolvePermission: vi.fn(() => ({ ...resolution.current })),
}));
let home: string, project: string, file: string;
const ask = vi.fn(async (_paths: string[], _signal: AbortSignal) => true);
const access = (extra: Partial<Parameters<typeof searchPermission>[0]> = {}) =>
  searchPermission({ project, sessionId: 'one', principal: 'main', action: 'grep', ask, ...extra });
const request = (purpose = 'file') => ({ action: 'external_directory', resources: [file], purpose });

beforeEach(() => {
  setMode('standard');
  ask.mockClear();
  home = mkdtempSync(join(tmpdir(), 'forge-grant-'));
  file = join(home, '.gitconfig');
  project = join(home, 'project');
  mkdirSync(project);
  writeFileSync(file, '[core]\nexcludesfile = ~/rules');
  vi.stubEnv(process.platform === 'win32' ? 'USERPROFILE' : 'HOME', home);
  vi.stubEnv('XDG_CONFIG_HOME', join(home, 'xdg'));
  vi.stubEnv('PI_CODING_AGENT_DIR', home);
});
afterEach(() => {
  clearSessionGrants('one');
  invalidatePermissionGrants();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true, maxRetries: 4 });
});

it.each(['standard', 'session', 'readOnly', 'yolo'])('isolates typed requests in %s', async value => {
  setMode(value);
  await access().assert(request());
  await access().assert(request());
  expect(ask).toHaveBeenCalledTimes(value === 'standard' ? 2 : value === 'session' ? 1 : 0);
  for (const action of ['bash', 'write', 'background', 'confirm', 'computer', 'workflow']) {
    await expect(access().assert({ ...request(), action, mode: 'yolo' })).rejects.toThrow();
  }
  await expect(access().assert(request('unclassified'))).rejects.toThrow();
  const headless = access({ sessionId: 'headless', ask: undefined }).assert(request());
  if (value === 'readOnly' || value === 'yolo') await headless;
  else await expect(headless).rejects.toThrow(/no interactive/);
});

it('binds grants to project, actor, attempt, session, operation, query and file identity', async () => {
  setMode('session');
  const other = join(home, 'other');
  mkdirSync(other);
  for (const extra of [{}, {}, { project: other }, { sessionId: 'two' }, { principal: 'worker:1' }, { principal: 'worker:2' }]) {
    await access(extra).assert(request());
  }
  await access({ action: 'glob' }).assert(request());
  await access({ query: { pattern: 'needle', path: 'src', include: '*.ts' } }).assert(request());
  await access({ query: { pattern: 'needle', path: 'src', include: '*.ts' } }).assert(request());
  await access({ query: { pattern: 'other', path: 'src', include: '*.ts' } }).assert(request());
  expect(ask).toHaveBeenCalledTimes(8);
  renameSync(file, file + '.old');
  writeFileSync(file, 'replacement');
  await access().assert(request());
  clearSessionGrants('one');
  await access().assert(request());
  expect(ask).toHaveBeenCalledTimes(10);
});

it('shares a prompt without letting one cancelled caller abort another', async () => {
  const answer = Promise.withResolvers<boolean>();
  ask.mockReturnValueOnce(answer.promise);
  const first = new AbortController();
  const a = access().assert(request('git-config'), first.signal);
  const b = access().assert(request('git-config'));
  await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
  first.abort();
  await expect(a).rejects.toThrow();
  expect(ask.mock.calls[0]![1].aborted).toBe(false);
  answer.resolve(true);
  await b;
  await access().assert(request('git-config'));
  expect(ask).toHaveBeenCalledTimes(1);
});

it('rejects stale responses after revocation, last-waiter cancellation or replacement', async () => {
  for (const operation of ['revoke', 'abort', 'replace']) {
    const answer = Promise.withResolvers<boolean>();
    ask.mockClear().mockReturnValueOnce(answer.promise);
    const owner = new AbortController();
    const pending = access({ owner: owner.signal }).assert(request('git-config'));
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    if (operation === 'revoke') invalidatePermissionGrants();
    if (operation === 'abort') owner.abort();
    if (operation === 'replace') { renameSync(file, file + '.old'); writeFileSync(file, 'changed'); }
    answer.resolve(true);
    await expect(pending).rejects.toThrow();
    expect(ask.mock.calls[0]![1].aborted).toBe(true);
    await access().assert(request('git-config'));
    expect(ask).toHaveBeenCalledTimes(2);
    clearSessionGrants('one');
  }
});

it.each(['auto', 'builtin-js'] as const)('authorizes metadata by exact path and keeps ignores in %s', async engine => {
  mkdirSync(join(project, '.git'));
  writeFileSync(join(home, 'rules'), 'ignored.txt');
  for (const name of ['kept.txt', 'ignored.txt']) writeFileSync(join(project, name), 'needle');
  const run = () => {
    const policy = access({ project, query: { pattern: 'needle', path: '.', literal: false, caseSensitive: true, hidden: true, follow: true } });
    return runForgeSearch('grep', { pattern: 'needle', path: '.', literal: false, caseSensitive: true, hidden: true, follow: true }, project, 'id', policy.assert, policy.signal, { engine });
  };
  const searches = await Promise.all([run(), run()]);
  for (const result of searches) expect(result.output).toMatchObject([{ entry: { path: 'kept.txt' } }]);
  expect(ask.mock.calls.map(([paths]) => paths)).toEqual([[file], [join(home, 'rules')]]);
  clearSessionGrants('one');
  ask.mockResolvedValueOnce(false);
  await expect(run()).rejects.toMatchObject({ result: { metadata: { read: 0, status: 'failed' } } });
  await run();
  expect(ask).toHaveBeenCalledTimes(5);
});

it('drops grants across observed global policy changes, even when switching back', async () => {
  setMode('session');
  await access().assert(request());
  setMode('readOnly');
  await access().assert(request());
  setMode('session');
  await access().assert(request());
  expect(ask).toHaveBeenCalledTimes(2);
});

it('shares only the in-flight standard prompt, not the next independent request', async () => {
  const answer = Promise.withResolvers<boolean>();
  ask.mockReturnValueOnce(answer.promise);
  const both = Promise.all([access().assert(request()), access().assert(request())]);
  await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
  answer.resolve(true);
  await both;
  await access().assert(request());
  expect(ask).toHaveBeenCalledTimes(2);
});

it('normalizes directory aliases and rejects a retargeted junction during approval', async () => {
  setMode('session');
  const first = join(home, 'one'), second = join(home, 'two'), alias = join(project, 'alias');
  mkdirSync(first); mkdirSync(second);
  symlinkSync(first, alias, 'junction');
  const directory = (path: string) => ({ ...request('directory'), resources: [path] });
  await access().assert(directory(first));
  await access().assert(directory(alias));
  expect(ask).toHaveBeenCalledTimes(1);
  clearSessionGrants('one');
  ask.mockImplementationOnce(async () => {
    unlinkSync(alias);
    symlinkSync(second, alias, 'junction');
    return true;
  });
  await expect(access().assert(directory(alias))).rejects.toThrow();
  await access().assert(directory(alias));
  expect(ask).toHaveBeenCalledTimes(3);
  expect(ask.mock.calls.at(-1)?.[0]).toEqual([second]);
});

it.each(['auto', 'builtin-js'] as const)('withdraws a stalled approval within the original %s budget', async engine => {
  const answer = Promise.withResolvers<boolean>();
  ask.mockReturnValueOnce(answer.promise);
  const policy = access();
  await expect(runForgeSearch('grep', { pattern: 'needle' }, project, 'slow', policy.assert,
    policy.signal, { engine, timeoutMs: 800 })).rejects.toMatchObject({ kind: 'timed_out', result: { metadata: { read: 0, complete: false } } });
  expect(ask.mock.calls[0]?.[1].aborted).toBe(true);
  answer.resolve(true);
  await access().assert(request('git-config'));
  expect(ask).toHaveBeenCalledTimes(2);
});

it("reuses ordinary approvals only while session memory is on and clears them on mode change", async () => {
  resolution.current = { mode: 'standard', source: 'global', legacy: false, sessionMemory: true };
  await access().assert(request());
  await access().assert(request());
  expect(ask).toHaveBeenCalledTimes(1);

  // Turning memory off invalidates remembered ordinary approvals.
  resolution.current = { mode: 'standard', source: 'global', legacy: false, sessionMemory: false };
  await access().assert(request());
  expect(ask).toHaveBeenCalledTimes(2);
  await access().assert(request());
  expect(ask).toHaveBeenCalledTimes(3);

  // Switching modes and back also drops remembered ordinary approvals.
  resolution.current = { mode: 'standard', source: 'global', legacy: false, sessionMemory: true };
  await access().assert(request());
  expect(ask).toHaveBeenCalledTimes(4);
  resolution.current = { mode: 'readOnly', source: 'global', legacy: false, sessionMemory: true };
  await access().assert(request());
  expect(ask).toHaveBeenCalledTimes(4);
  resolution.current = { mode: 'standard', source: 'global', legacy: false, sessionMemory: true };
  await access().assert(request());
  expect(ask).toHaveBeenCalledTimes(5);
});

it("dedupes Git metadata independently of mode and memory while ordinary grants stay gated", async () => {
  resolution.current = { mode: 'standard', source: 'global', legacy: false, sessionMemory: false };
  await access().assert(request('git-config'));
  await access().assert(request('git-config'));
  expect(ask).toHaveBeenCalledTimes(1);

  // Ordinary file grants are not remembered with memory off.
  await access().assert(request('file'));
  await access().assert(request('file'));
  expect(ask).toHaveBeenCalledTimes(3);

  // Memory toggle and explicit ordinary clear never drop metadata dedup.
  resolution.current = { mode: 'standard', source: 'global', legacy: false, sessionMemory: true };
  await access().assert(request('git-config'));
  expect(ask).toHaveBeenCalledTimes(3);
  clearSessionOrdinaryGrants('one');
  await access().assert(request('git-config'));
  expect(ask).toHaveBeenCalledTimes(3);

  // A distinct metadata purpose/file identity is still bound separately.
  writeFileSync(join(home, 'other-config'), '[core]\n');
  await access().assert(request('git-ignore'));
  expect(ask).toHaveBeenCalledTimes(4);
  await access().assert({ ...request('git-ignore'), resources: [join(home, 'other-config')] });
  expect(ask).toHaveBeenCalledTimes(5);
});

it("clearSessionOrdinaryGrants aborts ordinary pending prompts but keeps metadata dedup", async () => {
  resolution.current = { mode: 'standard', source: 'global', legacy: false, sessionMemory: true };
  const answer = Promise.withResolvers<boolean>();
  ask.mockReturnValueOnce(answer.promise);
  const pending = access().assert(request('file'));
  await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
  clearSessionOrdinaryGrants('one');
  expect(ask.mock.calls[0]![1].aborted).toBe(true);
  await expect(pending).rejects.toThrow();
  answer.resolve(true);
  await access().assert(request('file'));
  expect(ask).toHaveBeenCalledTimes(2);
});

it.each([
  ['session', 'trust', 'file'], ['global', 'trust', 'git-config'],
  ['session', 'mode', 'file'], ['session', 'inherited', 'file'],
] as const)('checks pending %s approvals across %s changes (%s)', async (source, change, purpose) => {
  resolution.current = { mode: 'standard', source, legacy: false, sessionMemory: true };
  if (source === 'session') setSessionPermissionOverride('one', 'standard');
  const store = new ProjectTrustStore(home);
  store.set(project, true);
  const policy = access({ permissionOwner: { sessionId: 'one', project, isProjectTrusted: () => store.get(project) === true } });
  const answer = Promise.withResolvers<boolean>();
  ask.mockReturnValueOnce(answer.promise);
  const pending = policy.assert(request(purpose));
  await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
  if (change === 'trust') {
    renameSync(join(home, 'trust.json'), join(home, 'initial.json')); // prevent reuse of the captured file identity
    store.set(project, false);
    expect(new ProjectTrustStore(home).get(project)).toBe(false);
    store.set(project, true);
    expect(new ProjectTrustStore(home).get(project)).toBe(true);
  } else if (change === 'mode') {
    setSessionPermissionOverride('one', 'readOnly');
    setSessionPermissionOverride('one', 'standard');
  } else {
    invalidateInheritedPermissionEpochs();
    invalidateProjectPermissionEpochs(project);
  }
  answer.resolve(true);
  if (change === 'inherited') await pending;
  else await expect(pending).rejects.toThrow(/denied/);
  await policy.assert(request(purpose));
  expect(ask).toHaveBeenCalledTimes(change === 'inherited' ? 1 : 2);
});

it("does not revive Git approvals after a mode round trip", async () => {
  await access().assert(request('git-config'));
  setMode('yolo');
  await access().assert(request('git-config'));
  setMode('standard');
  await access().assert(request('git-config'));
  expect(ask).toHaveBeenCalledTimes(2);
});

it("resolves Worker search under the owning main session while binding grants to the worktree", async () => {
  const worktree = join(home, 'worktree');
  mkdirSync(worktree);
  let trusted = true;
  const permissionOwner = { sessionId: 'main', project, isProjectTrusted: () => trusted };
  const child = access({ sessionId: 'transient', project: worktree, permissionOwner });
  await child.assert(request('git-config'));
  expect(resolvePermission).toHaveBeenLastCalledWith({ sessionId: 'main', project, projectTrusted: true });
  await access({ sessionId: 'main', permissionOwner }).assert(request('git-config'));
  expect(ask).toHaveBeenCalledTimes(2);
  trusted = false;
  await child.assert(request('file'));
  expect(resolvePermission).toHaveBeenLastCalledWith({ sessionId: 'main', project, projectTrusted: false });
  clearSessionGrants('main');
  expect(child.signal.aborted).toBe(true);
});
