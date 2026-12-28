import { afterEach, expect, it, vi } from 'vitest';
import { setImmediate as tick } from 'node:timers/promises';
import { CoordinatorMessaging } from '../src/messaging/service.js';
import { join } from 'node:path';
import { canonicalClaimPath, ForgeLedger } from '../src/forge/ledger.js';
import { createGetResultTool } from '../src/tools/get-result.js';
import { goalDigest, registerWorkflows, type GoalState, type WorkflowState } from '../src/forge/workflows/index.js';
import { selectModeReady, type SwarmTask, type SwarmLedger } from '../src/forge/workflows/swarm-scheduler.js';
import { fixture, launchFixture, trustedEvent } from './workflow-admission-fixture.js';
import { advanceEngine } from '../src/forge/workflows/dynamic/engine.js';
import { parseProgram } from '../src/forge/workflows/dynamic/program.js';
import { WakeCoordinator } from '../src/forge/reconcile-wake.js';

import { showWorkflowStatus } from '../src/ui/workflow-status.js';

afterEach(() => vi.unstubAllEnvs());
async function pair() {
  const f = fixture(), messaging = new CoordinatorMessaging();
  vi.stubEnv('PI_CODING_AGENT_DIR', f.directory);
  const ctx = (id: string) => ({ cwd: f.directory, isIdle: () => false, isProjectTrusted: () => true, sessionManager: { getSessionId: () => id } });
  const parent = ctx(f.session), records = new Map<string, any>();
  let active: string[] = [];
  const pi = { sendMessage: vi.fn(), getActiveTools: () => active, setActiveTools: (tools: string[]) => { active = tools; } };
  const manager = { getRecord: (id: string) => records.get(id), ownsAgent: () => true, delivery: vi.fn() };
  const sendIndividualNudge = vi.fn();
  messaging.attach({ pi, ctx: parent, sessionId: f.session, projectRoot: canonicalClaimPath(f.directory), trustedProject: true,
    runId: f.runId, generation: f.ownerGeneration, epoch: 1, ledger: f.ledger, manager,
    isCurrent: () => true, isReady: () => true, isDispatchAllowed: () => true, getMode: () => 'normal' } as any);
  const tool = createGetResultTool({ messaging, manager, cancelNudge: vi.fn(), sendIndividualNudge } as any);
  async function add(id: string) {
    let resolve!: () => void;
    const record: any = { id, status: 'running', type: 'general-purpose', startedAt: Date.now(), promise: new Promise<void>(r => { resolve = r; }) };
    records.set(id, record);
    messaging.registerSpawn(record, { origin: 'workflow', isBackground: true }, 'task');
    const child = { sessionId: id, subscribe: () => () => {} } as any;
    messaging.onSessionCreated(id, child); await messaging.onBeforePrompt(id, child);
    const ask = messaging.createAskCoordinatorTool({ agentId: id, type: record.type, toolNames: ['read'], deniedTools: [], isReadOnly: false, scopedFiles: false, toolsSpecified: false })!.tool;
    return { record, ask: () => ask.execute('ask', { question: 'which token=private?' }, undefined, undefined, ctx(id)),
      wait: (signal?: AbortSignal) => tool.execute('get', { agent_id: id, wait: true }, signal, undefined, parent as never),
      finish: () => { record.status = 'completed'; record.result = 'done'; resolve(); } };
  }
  return { messaging, parent, pi, manager, sendIndividualNudge, a: await add('a'), b: await add('b') };
}

it.each(['ask-first', 'wait-first'])('returns a scoped question without consuming final delivery: %s', async order => {
  const { messaging, parent, pi, manager, sendIndividualNudge, a, b } = await pair();
  const listeners = vi.spyOn(messaging, 'onWorkerQuestion');
  const other = b.ask(); await tick();
  const first = order === 'ask-first' ? a.ask() : undefined;
  await tick();
  const abort = new AbortController(); let result: any;
  const waiting = a.wait(abort.signal).then(r => { result = r; }, () => {});
  await tick();
  if (!first) { pi.sendMessage({ customType: 'forge-subagent-reply' }); await tick(); expect(result).toBeUndefined(); }
  const question = first ?? a.ask(), duplicate = a.ask(); await tick();
  const pending = messaging.listPendingWorkerQuestions(parent);
  const id = pending.find(q => q.agentId === 'a')!.questionId;
  abort.abort(); await waiting;
  expect(messaging.answerWorkerQuestion(id, 'x', parent).accepted).toBe(true);
  expect(messaging.answerWorkerQuestion(id, 'x', parent).accepted).toBe(false);
  expect(messaging.answerWorkerQuestion(pending.find(q => q.agentId === 'b')!.questionId, 'y', parent).accepted).toBe(true);
  for (const q of [question, duplicate, other]) expect((await q).details.status).toBe('answered');
  expect(listeners).toHaveBeenCalledTimes(first ? 0 : 1);
  expect((messaging as any).questionListeners.size).toBe(0);
  expect(result?.content[0].text).toContain(id);
  expect(result.content[0].text).not.toContain('private');
  expect(a.record.resultConsumed).not.toBe(true);
  const final = a.wait(); a.finish(); expect((await final).content[0]).toMatchObject({ text: expect.stringContaining('done') });
  expect(manager.delivery).toHaveBeenCalledTimes(1); expect(sendIndividualNudge).not.toHaveBeenCalled();
  expect(messaging.listPendingWorkerQuestions(parent)).toEqual([]);
});

it('cancels only the wait and settles a question/terminal race once', async () => {
  const { a, messaging, parent, manager, sendIndividualNudge } = await pair();
  const abort = new AbortController(), first = a.wait(abort.signal); abort.abort();
  await expect(first).rejects.toThrow(); expect(a.record.status).toBe('running');
  expect((messaging as any).questionListeners.size).toBe(0);
  const second = a.wait(), ask = a.ask(); await Promise.resolve();
  a.finish(); messaging.onStopping('a', 'ended'); await second; await ask;
  expect(manager.delivery.mock.calls.length + sendIndividualNudge.mock.calls.length).toBe(1);
  expect(messaging.listPendingWorkerQuestions(parent)).toEqual([]);
});

const task = (id: string, path: string, state: SwarmTask['state'] = 'ready'): SwarmTask => ({ id, state, description: id, dependencies: [], claims: [{ path, mode: 'write' }], attempts: [], acceptance: [] });
const ledger = (tasks: SwarmTask[]): SwarmLedger => ({ version: 1, runId: 'r', owner: 'o', objective: 'test', revision: 0, seats: 1, state: 'active', tasks, ownedChildren: [] });
it.each(['reported', 'failed'] as const)('retains %s claims before allocating single seats', state => {
  for (const mode of ['crew', 'swarm'] as const) {
    const swarm = ledger([task('a', 'x', state), task('b', 'x'), task('c', 'y'), task('d', 'z')]);
    const pick = () => selectModeReady({ swarm, mode, wave: { a: 1, b: 1, c: 1, d: 2 } }).map(t => t.id);
    expect(pick()).toEqual(['c']);
    swarm.tasks[2].state = 'accepted'; expect(pick()).toEqual(mode === 'crew' ? [] : ['d']);
    swarm.tasks[0].state = 'accepted'; expect(pick()).toEqual(['b']);
  }
});
it('drains a blocked exclusive request without starving unrelated claims', () => {
  const swarm = ledger([task('a', 'x/one', 'reported'), task('b', 'x'), task('c', 'x/two'), task('d', 'y')]);
  swarm.tasks[1].claims[0].mode = 'exclusive';
  expect(selectModeReady({ swarm, mode: 'swarm' }).map(t => t.id)).toEqual(['d']);
});

function state(session: string, object: string): WorkflowState {
  const goal: GoalState = { id: object, description: object, checks: [{ kind: 'contains', file: 'out', text: 'ok' }],
    startedAt: object === 'a' ? 1 : 2, maxMinutes: 120, elapsedMinutes: 1, maxTurns: 10, turnsUsed: 1, noProgress: 0,
    binding: { provider: 'fixture-provider', modelId: 'fixture-model', source: 'explicit' }, continuationEvents: [`start-${object}`] };
  goal.authorization = goalDigest(goal);
  return { session, object, goal, mode: 'crew', paused: false, stopped: false, generation: 0, consumed: [] };
}
it('skips cold orphan activity but not unresolved session delivery; resumes only after observation', () => {
  let time = 500000;
  const f = fixture({ now: () => time }), s = f.session;
  const a = state(s, 'a'); Object.assign(a.goal!, { activeSince: 1000, activity: { wakeId: 'orphan', turns: [] } });
  f.workflows.bind(a); f.workflows.bind(state(s, 'b'));
  f.ledger.releaseControl(f.runId, 'fixture-owner', f.ownerGeneration);
  const reopened = new ForgeLedger(join(f.directory, 'ledger.sqlite'), { now: () => time });
  try {
    const generation = reopened.acquireControl(f.runId, 'next-owner');
    const w = registerWorkflows({ on() {} } as any, { now: () => time });
    w.attach(reopened, f.runId, generation, s);
    expect(w.goalDecision(s)).toMatchObject({ object: 'b', action: 'continue', queue: [{ object: 'a', reason: 'supervision-unverified' }, { object: 'b' }] });
    const sent = vi.fn();
    const eligible = () => w.goalDecision(s, id => wake.ownsClaim(id)).action === 'continue';
    const wake: WakeCoordinator = new WakeCoordinator(reopened, f.runId, generation, sent, eligible);
    reopened.queueWake(f.runId, generation, 'delivery'); wake.request(); time += 1e7; wake.request();
    expect(sent).toHaveBeenCalledTimes(1); expect(w.goalDecision(s)).toMatchObject({ action: 'stop', reason: 'delivery-pending' });
    wake.observed('delivery'); expect(w.goalDecision(s)).toMatchObject({ object: 'b', action: 'continue' });
    w.accountGoalActivity(s, 'a', 'orphan', { turnId: 'unverified' });
    expect(w.getState(s, 'a')).toEqual(a); expect(w.getState(s, 'b').goal!.turnsUsed).toBe(1);
  } finally { reopened.close(); }
});
it('stops concurrent supervision even while the original live owner is paused', () => {
  const { workflows: w, session: s } = fixture(); w.bind(state(s, 'a')); w.bind(state(s, 'b'));
  expect(w.beginGoalActivity(s, 'a', 'a', 'live-progress')).toBe(true);
  try {
    const a = w.getState(s, 'a'); a.goal!.supervisionPaused = true; w.replace(a, a.generation);
    expect(w.goalDecision(s)).toMatchObject({ object: 'b', action: 'stop', reason: 'supervision-in-flight' });
    expect(w.beginGoalActivity(s, 'b', 'b', 'second-progress')).toBe(false);
    for (let n = 0; n < 2; n++) w.accountGoalActivity(s, 'a', 'live-progress', { turnId: 'one' });
  } finally { w.accountGoalActivity(s, 'a', 'live-progress', { aborted: true }); }
  expect(w.getState(s, 'a').goal!.turnsUsed).toBe(2); expect(w.getState(s, 'b').goal!.turnsUsed).toBe(1);
  expect(w.goalDecision(s)).toMatchObject({ object: 'b', action: 'continue' });
});
it('blocks stale and newly opened execution controls after close but keeps Goal controls', () => {
  const f = fixture(), service = launchFixture(f), s = f.session, a = state(s, 'a');
  Object.assign(a, { rootId: 'r', targetId: 'a', ownerEpoch: 1, swarm: ledger([task('a', 'x', 'accepted')]) });
  f.workflows.bind(a);
  const old = service.controlRef(s, 'a')!;
  a.swarm!.state = 'closed'; f.workflows.replace(a, 0);
  const control = (action: Parameters<typeof service.control>[1], ref = service.controlRef(s, 'a')!) => service.control(ref, action,
    trustedEvent({ sessionId: s, objectId: 'a', ref }, Date.now(), { action, eventId: action + ref }));
  const before = f.workflows.getState(s, 'a');
  expect(control('cancel', old).status).toBe('stale');
  for (const action of ['pause_dispatch', 'resume_dispatch', 'cancel'] as const) expect(control(action).status).toBe('blocked');
  expect(f.workflows.getState(s, 'a')).toEqual(before);
  for (const action of ['pause_supervision', 'resume_supervision'] as const) expect(control(action).status).toBe('applied');
  expect(f.workflows.getState(s, 'a').swarm).toEqual(before.swarm);
});

it('ordinary stages settle while paused and require a resume expansion, never a duplicate receipt', () => {
  const stage = (id: string) => ({ id, op: 'stage', mode: 'solo', group: 'job', args: {} });
  const preview = parseProgram(JSON.stringify({ v: 1, limits: { steps: 8, attempts: 8, seconds: 20, parallel: 1 }, body: [stage('one'), stage('two')], final: ['suite'] }),
    JSON.stringify({ inputs: {}, modules: {}, roles: ['reader'], questions: {}, artifacts: {},
      checks: { suite: { entry: 'check.mjs', args: [], cwd: '.', timeout: 10, artifacts: [] } },
      groups: { job: { mode: 'solo', inputs: {}, result: 'work', tasks: { work: { role: 'reader', attempts: 1, description: 'read', dependencies: [], acceptance: ['receipt'], resources: [], output: 'int' } } } } }));
  const first = advanceEngine(preview, { runId: 'r', ownerEpoch: 1, revision: 1, instances: {} });
  const event = { ...first.ready[0], kind: 'stage', stopped: true, accepted: true, raw: '1', evidence: 'ok' } as const;
  const paused = advanceEngine(preview, first.state, event, { paused: true });
  expect(paused.ready).toEqual([]); expect(paused.state.instances[event.key].state).toBe('accepted');
  const resumed = advanceEngine(preview, paused.state); expect(resumed.ready.map(i => i.step.id)).toEqual(['two']);
  expect(advanceEngine(preview, resumed.state, event).ready).toEqual([]);
});

it.each([true, false])('hides closed RPC controls and rechecks an open menu (initially closed=%s)', async closed => {
  const a = state('s', 'alpha'); a.rootId = 'root'; a.swarm = ledger([task('a', 'x', 'accepted')]);
  if (closed) a.swarm.state = 'closed';
  let opened = false;
  const details: string[][] = [], control = vi.fn();
  const ui = { notify: vi.fn(), select: async (title: string, options: string[]) => {
    if (title.startsWith('Workflow details')) { details.push(options); return options.find(x => x.includes('Run control')); }
    if (title === 'Run control') { a.swarm!.state = 'closed'; return options.find(x => x.includes('Cancel')); }
    if (opened) return undefined;
    opened = true; return options.find(x => x.includes('alpha'));
  } };
  const ctx = { mode: 'rpc', hasUI: true, sessionManager: { getSessionId: () => 's' }, ui } as any;
  const workflows = { snapshot: () => [a], getLaunchService: () => undefined, getDynamicHost: () => undefined } as any;
  await showWorkflowStatus(ctx, 'crew', workflows, { alive: () => true, preview: vi.fn(), control, project: vi.fn() });
  expect(details[0].includes('Run control')).toBe(!closed); expect(a.swarm.state).toBe('closed'); expect(control).not.toHaveBeenCalled();
});

import { registerWorkflowCommands } from '../src/forge/workflows/commands.js';
import { goalViewStates } from '../src/forge/workflows/goal-dashboard.js';
import { projectWorkflowWidget } from '../src/forge/workflows/workflow-widget.js';
function legacy() {
  const f = fixture(), s = f.session, commands = new Map(), tools = new Map();
  const api = { getAllTools: () => [...tools.values()].map(t => ({ ...t, sourceInfo: { path: "/fixture/forge-extension.js" } })), getActiveTools: () => [...tools.keys()], on() {}, registerCommand(name: string, command: any) { commands.set(name, command); }, registerTool(t: any) { tools.set(t.name, t); } } as any;
  const w = registerWorkflows(api, { verifyDecision: () => true, verifySnapshot: () => true });
  w.attach(f.ledger, f.runId, f.ownerGeneration, s);
  registerWorkflowCommands(api, w);
  const ui = { confirm: vi.fn(async () => true), notify: vi.fn() };
  const ctx = { cwd: f.directory, isProjectTrusted: () => true, sessionManager: { getSessionId: () => s }, hasUI: true, ui };
  return { f, s, w, ui, ctx, tools, command: (name: string, args: string) => commands.get(name).handler(args, ctx) };
}
it.each(['crew', 'swarm', 'plan_stop'])('legacy closed control %s', async name => {
  const { w, s, tools, ui, ctx, command } = legacy();
  const a = state(s, 'a'); if (name === 'swarm') a.mode = 'swarm';
  a.swarm = ledger([task('a', 'x', 'accepted')]); a.swarm.state = 'closed'; w.bind(a);
  const before = w.getState(s, 'a');
  if (name === 'plan_stop') await expect(tools.get(name).execute('tool', { object: 'a' }, undefined, undefined, ctx)).rejects.toThrow(/ended/);
  else { await command(name, name === 'crew' ? 'stop a' : 'pause a'); expect(ui.notify.mock.calls.flat().join()).toContain('ended'); }
  expect(ui.confirm).toHaveBeenCalledOnce(); expect(w.getState(s, 'a')).toEqual(before);
});
it.each(['supervision-in-flight', 'delivery-pending'])('occupied dashboard and widget %s', async reason => {
  const { w, s, f, ui, command } = legacy(); w.bind(state(s, 'a')); w.bind(state(s, 'b'));
  if (reason === 'delivery-pending') {
    f.ledger.queueWake(f.runId, f.ownerGeneration, 'occupied'); new WakeCoordinator(f.ledger, f.runId, f.ownerGeneration, vi.fn(), () => true).request();
  } else {
    expect(w.beginGoalActivity(s, 'a', 'a', 'occupied-a')).toBe(true);
    const a = w.getState(s, 'a'); a.goal!.supervisionPaused = true; w.replace(a, a.generation);
  }
  try {
    const before = w.snapshot(s); expect(w.goalDecision(s).reason).toBe(reason);
    for (const args of ['dashboard', 'show b']) { ui.notify.mockClear(); await command('goal', args); expect(ui.notify.mock.calls.flat().join()).toContain(reason); }
    const views = goalViewStates(before, 'normal', w.goalDecision(s).queue);
    expect(projectWorkflowWidget(views, s, Date.now(), 'en').lines.join()).toContain(reason);
    expect(w.snapshot(s)).toEqual(before);
  } finally { if (reason === 'supervision-in-flight') w.accountGoalActivity(s, 'a', 'occupied-a', { aborted: true }); }
});
it('cold completion request does not strand another goal', async () => {
  const f = fixture(), s = 'cold-session', run = 'cold-run';
  f.ledger.createRun({ runId: run, project: canonicalClaimPath(f.directory), parentSession: s });
  const generation = f.ledger.acquireControl(run, 'first');
  f.workflows.attach(f.ledger, run, generation, s);
  f.workflows.bind(state(s, 'a')); f.workflows.bind(state(s, 'b'));
  f.workflows.requestGoalCompletion(s, 'a'); expect(f.workflows.goalDecision(s).reason).toBe('completion-pending');
  f.ledger.releaseControl(run, 'first', generation);
  const db = new ForgeLedger(join(f.directory, 'ledger.sqlite'));
  try {
    const runChecks = vi.fn(async () => [{ pass: true, evidence: 'checked' }]);
    const w = registerWorkflows({ on() {} } as any, { runChecks });
    const next = db.acquireControl(run, 'cold'); w.attach(db, run, next, s);
    expect(w.goalDecision(s)).toMatchObject({ action: 'continue', object: 'b' }); expect(runChecks).not.toHaveBeenCalled();
    await w.settlePendingGoals(s, () => false); expect(runChecks).not.toHaveBeenCalled();
    db.queueWake(run, next, 'occupied');
    expect(db.claimWake(run, next, 'occupied')).toBe(true);
    await w.settlePendingGoals(s, () => true); expect(runChecks).not.toHaveBeenCalled();
    db.settleWake(run, next, 'occupied');
    const pending = w.settlePendingGoals(s, () => true, error => { throw error; });
    expect(w.goalDecision(s).action).toBe('stop'); await pending;
    await w.settlePendingGoals(s, () => true); expect(runChecks).toHaveBeenCalledOnce();
    expect(w.getState(s, 'a').goal).toMatchObject({ completed: true, elapsedMinutes: 1 });
    expect(w.goalDecision(s)).toMatchObject({ action: 'continue', object: 'b' });
  } finally { db.close(); }
});

it('idle completion receipt shows complete and advances to b', async () => {
  const { f, s, w, ui, ctx, command } = legacy();
  const run = 'idle-run'; f.ledger.createRun({ runId: run, project: canonicalClaimPath(f.directory), parentSession: s });
  w.attach(f.ledger, run, f.ledger.acquireControl(run, 'idle'), s);
  const { writeFileSync } = await import('node:fs'); writeFileSync(join(f.directory, 'out'), 'ok');
  w.bind(state(s, 'a')); w.bind(state(s, 'b')); Object.assign(ctx, { isIdle: () => true });
  await command('goal', 'complete a');
  expect(ui.notify.mock.calls.flat().join()).toContain('Status: complete');
  expect(w.goalDecision(s)).toMatchObject({ action: 'continue', object: 'b' });
});
