import { afterEach, expect, it, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { fixture, launchFixture, sessionBasis, trustedEvent } from './workflow-admission-fixture.js';
import { canonicalClaimPath } from '../src/forge/ledger.js';
import { dynamicRuntime } from '../src/forge/workflows/dynamic/runtime.js';
import { prepareDynamic, readCandidate, inspectDynamic } from '../src/forge/workflows/dynamic/entry.js';
import { DynamicStore } from '../src/forge/workflows/dynamic/store.js';

afterEach(() => vi.unstubAllEnvs());

// Keep real launch, grant, SQLite admission, budget, control, stop and settlement.
// Only Worker transport is scripted: its first reply is released after pause.
function pipeline(channel: boolean, attempts = 1, mapped = false) {
  const f = fixture(), { ledger, workflows } = f;
  const runId = 'dynamic-run', session = 'dynamic-session';
  vi.stubEnv('PI_CODING_AGENT_DIR', f.directory);
  f.directory = canonicalClaimPath(f.directory);
  ledger.createRun({ runId, project: f.directory, parentSession: session });
  const generation = ledger.acquireControl(runId, 'owner');
  workflows.attach(ledger, runId, generation, session);
  workflows.configureRoleResolver(session, role => `fixture:${role}`);
  const service = launchFixture({ ...f, runId, session, ownerGeneration: generation }, {
    onStarted: (): string | undefined => runtime.wake(root, 'progress'),
  });
  const ctx = { cwd: f.directory, sessionManager: { getSessionId: () => session }, isProjectTrusted: () => true } as any;
  f.handlers.get('session_start')!({}, ctx);
  writeFileSync(join(f.directory, 'check.mjs'), 'process.exitCode = 0;');
  const sent: string[] = [], finish = new Map<string, (raw: string, error?: boolean) => void>(), records = new Map();
  const errors: unknown[] = [];
  const manager = {
    getActiveAgentId: () => undefined, getBackgroundCapacity: () => ({ active: 0, max: 1 }),
    workflowRoleDigest: (role: string) => `fixture:${role}`, getRecord: (id: string) => records.get(id), abort: vi.fn(),
    admitBackgroundCommand: () => ({ ok: true, release: vi.fn() }),
    spawn(_pi: unknown, _ctx: unknown, role: string, prompt: string, options: any, batch: any) {
      try {
        const id = options.dispatchId, a = options.workflowAdmission, child = JSON.stringify(['child', id]);
        expect(a.validateBeforeAdmission()).toBeUndefined();
        const admission = ledger.admit(runId, generation, { ...a, session, taskId: options.taskId, taskDefinition: prompt,
          attemptId: id, attempt: 1, requestId: id, role, roleDigest: a.expectedRoleDigest, sessionCapacity: 1,
          workspaceRoot: f.directory, claims: options.claims, modelBinding: { provider: 'fixture-provider', modelId: 'fixture-model', source: 'explicit' } });
        expect(admission.admitted).toBe(true);
        batch.reserved++;
        batch.starts.push(() => {
          expect(a.validateBeforePrompt()).toBeUndefined();
          expect(!!options.workerLease).toBe(channel);
          ledger.bind(id, generation, child); ledger.start(id, generation); sent.push(id);
          const promise = new Promise<void>(resolve => finish.set(id, (raw, error) => {
            ledger.confirmStopped(id, 'observed', runId, generation);
            ledger.recordResult(id, generation, child, id, JSON.stringify({ id, type: role, workerSessionId: 'child', status: error ? 'error' : 'completed', outcome: 'executed', error: error ? 'temporary failure' : undefined, result: raw || undefined }));
            resolve();
          }));
          records.set(id, { promise });
        });
      } catch (error) { errors.push(error); throw error; }
    },
  };
  const runtime = dynamicRuntime({ getActiveTools: () => ['read', 'bash'] } as any, workflows, service,
    () => ({ ledger, session, runId, generation, ctx, manager: manager as any }));
  const host = { ...runtime, isWorker: () => false, candidate: () => '' };
  workflows.configureDynamic(host);
  const stage = (id: string) => ({ id, op: 'stage', group: 'job', mode: 'solo', args: {} });
  const program = { v: 1, limits: { parallel: 1, steps: 12, attempts: 6, seconds: 60 }, final: ['suite'],
    ...(channel ? { channels: { work: { type: 'int', capacity: 1, maxItems: 2 } }, body: [
      { id: 'send', op: 'emit', channel: 'work', value: 'items', each: true },
      { id: 'consume', op: 'consume', channel: 'work', group: 'job', parallel: 1, max: 2 }] } : { body: [stage('one'), stage('two')] }) };
  const bindings = { roles: ['fixture-reader'], modules: {}, inputs: channel ? { items: { type: { list: 'int', max: 2 }, value: [1, 2] } } : {},
    questions: {}, artifacts: {}, groups: { job: { mode: 'solo', inputs: channel ? { item: 'int' } : {}, result: 'job',
      tasks: { job: { role: 'fixture-reader', description: 'inspect', dependencies: [], attempts, resources: ['out.txt'], acceptance: ['receipt'], output: 'bool' } } } },
    checks: { suite: { entry: 'check.mjs', args: [], cwd: '.', timeout: 5, artifacts: [] } } };
  const plans = mapped ? ['A', 'B'].map((object, index) => {
    const plan = renderPlan({ goal: 'review', context: 'local', approach: 'read', tasks: ['inspect'], risks: 'none', acceptance: ['report'] }, '2026-01-01');
    workflows.bind({ session, object, generation: 0, revision: 0, plan, mode: 'solo', paused: false, stopped: false, consumed: [] });
    const digest = workflows.decisionDigest(session, object);
    workflows.decide({ id: `trusted-approve-${object}`, session, object, generation: 0, digest, action: 'approve', source: 'fixture-user-confirmation' });
    return { kind: 'plan', objectId: object, digest, revision: 1, links: [{ task: index ? 'two' : 'one', entry: 1 }] };
  }) : undefined;
  const { input, ...preview } = readCandidate(JSON.stringify({ objectId: 'progress', targetId: 'target', objective: 'progress', plans, source: { kind: 'session' },
    program: JSON.stringify(program), bindings: JSON.stringify(bindings) }), session);
  const prep = prepareDynamic(service, { ...input, ...preview, session, basis: sessionBasis(session) }, host);
  if (prep.status !== 'prepared') throw new Error(prep.missing.join());
  const started = service.decide(prep.prepared.ref, 'start', trustedEvent(prep.prepared));
  expect(started, JSON.stringify(started)).toMatchObject({ status: 'started' });
  const root = prep.prepared.rootId;
  const store = new DynamicStore<any>(ledger, runId, generation, session, f.directory);
  const read = () => store.read(root).state;
  const current = () => workflows.getState(session, 'progress');
  function control(action: 'cancel' | 'pause_dispatch' | 'resume_dispatch') {
    const ref = service.controlRef(session, 'progress')!;
    const result = service.control(ref, action, trustedEvent(prep.prepared, Date.now(), { action, eventId: action, preparedRef: ref }));
    expect(result.status).toBe('applied');
    return result;
  }
  return { session, workflows, sent, read, current, control, errors, ledger, runId, generation, service, manager, progress: () => runtime.progress(session, root), restore: runtime.restore, dispose: runtime.dispose, wake: (target = root) => runtime.wake(target, 'progress'),
    async reply(raw = 'true', index = 0, error = false) { finish.get(sent[index])!(raw, error); await tick(); } };
}

it.each([false, true])('settles the submitted attempt under pause and resumes exactly once (lease=%s)', async channel => {
  const p = pipeline(channel);
  try {
    expect(p.errors).toEqual([]); expect(p.sent, JSON.stringify(p.read().error)).toHaveLength(1);
    p.control('pause_dispatch');
    expect(() => p.ledger.assertDynamicOwner(p.runId, p.generation, p.current())).toThrow();
    expect(() => p.ledger.assertDynamicOwner(p.runId, p.generation, p.current(), p.sent[0])).toThrow();
    await p.reply(); p.wake();
    const id = p.sent[0], raw = p.ledger.receiptForDispatch(p.runId, id)!;
    expect(p.ledger.recordResult(id, p.generation, JSON.stringify(['child', id]), id, raw)).toBe(false);
    expect(() => p.ledger.recordResult(id, p.generation + 1, JSON.stringify(['child', id]), id, raw)).toThrow(/generation/);
    expect(p.read().error).toBeUndefined(); expect(p.read().attempts[0].acceptance).toBeTruthy();
    expect(p.ledger.getAttempt(p.sent[0]).accepted).toBe(1); expect(p.sent).toHaveLength(1);
    expect(p.read().budget.charged).toEqual(p.sent);
    expect(() => p.ledger.assertDynamicOwner(p.runId, p.generation, p.current(), p.sent[0])).toThrow();
    p.control('resume_dispatch'); p.wake(); p.wake();
    expect(p.errors).toEqual([]); expect(p.sent).toHaveLength(2); expect(new Set(p.sent).size).toBe(2);
    expect(p.read().budget.charged).toEqual(p.sent);
    await p.reply('true', 1);
    await vi.waitFor(() => expect(p.current().swarm?.state, p.read().error).toBe('closed'), { timeout: 5000 });
    expect(p.read().budget.charged).toHaveLength(3);
    expect(p.read().attempts.every((a: any) => a.acceptance && a.stop)).toBe(true);
    expect(p.sent).toHaveLength(2);
  } finally { p.dispose(); }
});
it.each(['cancel', 'invalid', 'expired', 'source', 'role'])('never revives a paused attempt on %s', async scenario => {
  const p = pipeline(false);
  try {
    expect(p.sent).toHaveLength(1); p.control('pause_dispatch');
    if (scenario === 'cancel') p.control('cancel');
    if (scenario === 'source') vi.spyOn(p.service, 'checkSourceForResume').mockImplementation(() => { throw new Error('source changed'); });
    if (scenario === 'role') vi.spyOn(p.manager, 'workflowRoleDigest').mockReturnValue('changed');
    if (scenario === 'expired') vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 120000);
    await p.reply(scenario === 'invalid' ? 'not-json' : 'true'); p.wake();
    expect(p.ledger.getAttempt(p.sent[0]).accepted).toBe(0); expect(p.read().attempts[0].acceptance).toBeUndefined();
    expect(p.sent).toHaveLength(1); expect(p.read().budget.charged).toEqual(p.sent);
  } finally { vi.restoreAllMocks(); p.dispose(); }
});

it('does not restore a different root when the requested controller is missing', () => {
  const p = pipeline(false);
  try {
    p.dispose();
    p.wake('unrelated');
    expect(p.progress()?.reason).toBe('controller inactive');
  } finally { p.dispose(); }
});

it.each(['in flight', 'role drift'])('reports %s on resume without reverting the committed pause bit', async scenario => {
  const p = pipeline(false);
  try {
    p.control('pause_dispatch');
    if (scenario === 'role drift') {
      await p.reply();
      p.manager.workflowRoleDigest = () => 'changed';
    }
    p.dispose();
    const result = p.control('resume_dispatch');
    expect(p.current().paused).toBe(false);
    const reason = scenario === 'role drift' ? 'role drift' : 'verify dispatch and stop: ' + p.sent[0];
    expect(p.progress()?.reason).toBe(reason);
    expect(result.reasons).toEqual([expect.stringContaining(reason)]);
    expect(p.sent).toHaveLength(1);
  } finally { p.dispose(); }
});

it('restores once after disposing the runtime in the same process', async () => {
  const p = pipeline(false);
  try {
    p.control('pause_dispatch');
    await p.reply();
    p.dispose();
    p.control('resume_dispatch');
    p.wake();
    expect(p.errors).toEqual([]);
    expect(p.sent).toHaveLength(2);
    expect(new Set(p.sent).size).toBe(2);
    await p.reply('true', 1);
    await vi.waitFor(() => expect(p.current().swarm?.state, p.read().error).toBe('closed'), { timeout: 5000 });
    expect(p.sent).toHaveLength(2);
    expect(p.read().attempts.every((a: any) => a.acceptance && a.stop)).toBe(true);
  } finally { p.dispose(); }
});

it('restores a stopped retry after same-process runtime disposal without replaying it', async () => {
  const p = pipeline(false, 2);
  try {
    p.control('pause_dispatch');
    await p.reply('temporary', 0, true);
    p.wake();
    expect(p.read().attempts[0]).toMatchObject({ rejectedForRetry: true, stop: expect.anything() });
    expect(p.sent).toHaveLength(1);
    p.dispose();
    p.control('resume_dispatch');
    p.wake();
    expect(p.sent).toHaveLength(2);
    expect(new Set(p.sent).size).toBe(2);
    expect(p.read().budget.charged).toEqual(p.sent);
    await p.reply('true', 1);
    expect(p.sent).toHaveLength(3);
    await p.reply('true', 2);
    await vi.waitFor(() => expect(p.current().swarm?.state, p.read().error).toBe('closed'), { timeout: 5000 });
    expect(p.read().budget.charged).toHaveLength(4);
  } finally { p.dispose(); }
});

it('retries invalid executed output containing policy terms', async () => {
  const p = pipeline(false, 2);
  try {
    await p.reply('policy 策略');
    p.wake();
    expect(p.read().error).toBeUndefined();
    expect(p.read().attempts[0].rejectedForRetry).toBe(true);
    expect(p.sent).toHaveLength(2);
  } finally { p.dispose(); }
});

for (const paused of [false, true]) for (const lease of [false, true])
  it.each(['', 'temporary'])(`retry after error paused=${paused} lease=${lease} body=%s`, async body => {
    const p = pipeline(lease, 2);
    try {
      if (paused) p.control('pause_dispatch');
      await p.reply(body, 0, true); p.wake();
      expect(p.read().error).toBeUndefined();
      expect(p.read().attempts[0].rejectedForRetry).toBe(true);
      expect(p.ledger.getAttempt(p.sent[0]).accepted).toBe(0);
      if (paused) { expect(p.sent).toHaveLength(1); p.control('resume_dispatch'); }
      p.wake(); p.wake(); expect(p.sent).toHaveLength(2); expect(p.read().budget.charged).toEqual(p.sent);
      await p.reply('true', 1); expect(p.sent).toHaveLength(3);
      await p.reply('true', 2);
      await vi.waitFor(() => expect(p.current().swarm?.state, p.read().error).toBe('closed'), { timeout: 5000 });
      expect(p.read().budget.charged).toHaveLength(4);
    } finally { p.dispose(); }
  });

import { renderPlan } from '../src/forge/workflows/plan-file.js';
it('settles two identical Plan entries by stage, never by group or task title, while keeping the final mandatory', async () => {
  const p = pipeline(false, 1, true);
  const proof = (object: string) => p.workflows.getState(p.session, object).taskEvidence ?? [];
  try {
    expect(p.current().mappedPlans).toHaveLength(2);
    await p.reply(); p.wake();
    expect(proof('A'), JSON.stringify(p.workflows.settleMapped(p.session, 'progress'))).toHaveLength(1);
    expect(proof('B')).toHaveLength(0);
    expect(p.read().complete).not.toBe(true);
    expect(p.workflows.snapshot(p.session).map(s => s.object).sort()).toEqual(['A','B','progress']);
    expect(() => p.workflows.dynamicStageProof(p.current(), 'one', true)).toThrow(/final/);
    await p.reply('true', 1);
    await vi.waitFor(() => expect(p.current().swarm?.state, p.read().error).toBe('closed'), { timeout: 5000 });
    expect(p.workflows.settleMapped(p.session, 'progress')).toEqual([]);
    expect(proof('A')).toHaveLength(1); expect(proof('B')).toHaveLength(1);
    expect(p.workflows.dynamicStageProof(p.current(), 'two', true).task).toBe('two');
  } finally { p.dispose(); }
});

it('reports affected nodes and checks and refuses new work after mapped source drift', async () => {
  const p = pipeline(false, 1, true);
  try {
    const before = p.current().composite!.record;
    const plan = p.workflows.getState(p.session, 'B');
    p.workflows.replace({ ...plan, revision: plan.revision! + 1 }, plan.generation);
    const views = inspectDynamic(p.service, p.session, p.workflows.snapshot(p.session), p.workflows.getDynamicHost());
    expect(views[0]).toMatchObject({ sourceChanges: [{ reason: expect.stringContaining('Plan B'), nodes: ['one', 'two'], checks: ['suite'] }] });
    await p.reply(); p.wake();
    expect(p.sent).toHaveLength(1);
    expect(p.current().composite!.record).toEqual(before);
    expect(p.workflows.getState(p.session, 'B').taskEvidence ?? []).toEqual([]);
  } finally { p.dispose(); }
});

import { renderWorkflowPanel } from '../src/forge/workflows/commands.js';
it('surfaces a mapped Plan change between inner acceptance and settlement, replaying only the proof on restore', async () => {
  const p = pipeline(false, 1, true);
  const original = p.workflows.getState(p.session, 'A');
  const settle = p.workflows.settleMapped.bind(p.workflows);
  const hook = vi.spyOn(p.workflows, 'settleMapped').mockImplementationOnce((session, object) => {
    p.workflows.replace({ ...original, revision: original.revision! + 1 }, original.generation);
    return settle(session, object);
  });
  try {
    await p.reply(); p.wake();
    expect(p.workflows.dynamicStageProof(p.current(), 'one').task).toBe('one');
    expect(renderWorkflowPanel(p.current())).toContain('A/1: source revision changed');
    expect(p.sent).toHaveLength(1);
    p.dispose();
    // Simulate losing the projection after the durable inner commit.
    const stale = p.current();
    p.workflows.replace({ ...stale, settlementGaps: [] }, stale.generation);
    hook.mockClear();
    p.restore();
    expect(hook).toHaveBeenCalledOnce();
    expect(renderWorkflowPanel(p.current())).toContain('A/1: source revision changed');
    expect(p.workflows.getState(p.session, 'A').taskEvidence ?? []).toEqual([]);
    expect(p.sent).toHaveLength(1);
  } finally { hook.mockRestore(); p.dispose(); }
});
