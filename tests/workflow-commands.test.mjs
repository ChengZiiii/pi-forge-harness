import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { stripTypeScriptTypes } from 'node:module';

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('.') && specifier.endsWith('.js') && context.parentURL?.includes('/src/forge/')) {
      const target = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL);
      if (existsSync(fileURLToPath(target))) return { url: target.href, shortCircuit: true };
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url.endsWith('.ts')) return { format: 'module', shortCircuit: true, source: stripTypeScriptTypes(readFileSync(fileURLToPath(url), 'utf8'), { mode: 'transform' }) };
    return next(url, context);
  },
});
const { registerWorkflowCommands } = await import('../src/forge/workflows/commands.ts');

function fixture() {
  const commands = new Map(), tools = new Map(), states = new Map(), notices = [];
  const pi = { registerCommand: (name, value) => commands.set(name, value), registerTool: value => tools.set(value.name, value) };
  const workflows = { bind: s => states.set(s.object, structuredClone(s)), snapshot: () => [...states.values()], getState: (_sid, object) => structuredClone(states.get(object)), decisionDigest: () => 'digest', replace: (s, generation) => { const current = states.get(s.object); if (!current || current.generation !== generation) throw Error('stale'); s.generation++; states.set(s.object, structuredClone(s)); return s; }, tick: () => ({}), accept: async () => ({}), dispatch: () => [], handoff: (sid, object, target) => { const current = states.get(object); if (!current || current.session !== sid) throw Error('mismatch'); current.session = target; current.generation++; states.set(object, structuredClone(current)); return structuredClone(current); } };
  const ctx = { sessionManager: { getSessionId: () => 'session' }, hasUI: true, isProjectTrusted: () => true, ui: { notify: (s, level) => notices.push([s, level]), confirm: async () => true } };
  registerWorkflowCommands(pi, workflows);
  return { commands, tools, states, notices, ctx };
}

test('registers commands and empty command lists bindings', async () => {
  const f = fixture();
  assert.deepEqual([...f.commands.keys()], ['plan', 'goal', 'crew', 'swarm']);
  await f.commands.get('plan').handler('', f.ctx);
  assert.equal(f.notices[0][0], '[]');
});

test('trusted confirmation saves using object CAS', async () => {
  const f = fixture();
  f.states.set('x', { session: 'session', object: 'x', generation: 0, paused: false, stopped: false, mode: 'solo', consumed: [] });
  f.states.get('x').goal = { maxMinutes: 10, maxTurns: 5, elapsedMinutes: 0, turnsUsed: 0, noProgress: 0 };
  await f.commands.get('goal').handler('pause x', f.ctx);
  assert.equal(f.notices[0][1], 'info');
  assert.equal(f.states.get('x').paused, true);
  assert.equal(f.states.get('x').generation, 1);
});

test('plan handoff requires trusted confirmation and moves ownership', async () => {
  const f = fixture(); f.states.set('x', base()); const confirms = [];
  f.ctx.ui.confirm = async (...args) => { confirms.push(args); return true; };
  await f.commands.get('plan').handler('handoff x target-session', f.ctx);
  assert.equal(confirms.length, 1); assert.match(confirms[0][0], /handoff/);
  assert.equal(f.states.get('x').session, 'target-session');
  assert.equal(f.states.get('x').generation, 1);
});

test('registers the complete governance tool surface', () => {
  const f = fixture();
  assert.deepEqual([...f.tools.keys()].sort(), ['plan_write','plan_tick','plan_approve','plan_close','plan_reopen','plan_discard','plan_handoff','goal_write','goal_check','goal_approve','goal_complete','goal_pause','goal_resume','goal_discard','goal_attach','goal_detach','crew_begin','crew_close','swarm_begin','swarm_update','swarm_status','swarm_close'].sort());
});

const call = (f, name, args) => f.tools.get(name).execute('call', args, undefined, undefined, f.ctx);
const base = () => ({ session: 'session', object: 'x', generation: 0, paused: false, stopped: false, mode: 'solo', consumed: [] });
const task = (id, wave = 1) => ({ id, description: id, dependencies: [], claims: [], acceptance: ['proof'], wave });
const proposal = { description: 'verify target', checks: [{kind:'contains', file:'proof', text:'yes'}] };
const { goalDigest, digestPlan } = await import('../src/forge/workflows/index.ts');
const { renderPlan, transitionStatus } = await import('../src/forge/workflows/plan-file.ts');

test('goal attach and detach preserve execution and budget requires finite values', async () => {
  const f = fixture(); f.states.set('x', base());
  await assert.rejects(call(f, 'goal_attach', { object: 'x', maxTurns: Infinity, ...proposal }), /finite/);
  await call(f, 'goal_attach', { object: 'x', maxTurns: 5, ...proposal });
  assert.equal(f.states.get('x').goal.maxMinutes, 4320);
  await call(f, 'swarm_begin', { object: 'x', objective: 'work', seats: 2, tasks: [task('a')] });
  const before = structuredClone(f.states.get('x').swarm);
  await call(f, 'goal_detach', { object: 'x' });
  assert.equal(f.states.get('x').goal, undefined);
  assert.deepEqual(f.states.get('x').swarm, before);
});

test('supervision attach and detach preserve completed work and consumed receipts', async () => {
 const f = fixture();
 const state = base();
 state.consumed = ['receipt-a', 'receipt-b'];
 state.mode = 'swarm';
 state.wave = { a: 1, b: 2 };
 state.swarm = { version: 1, runId: 'run-1', owner: 'session', objective: 'work', revision: 4, seats: 2, state: 'active', ownedChildren: ['child-1'], tasks: [
  { ...task('a', 1), state: 'accepted', attempts: [{ number: 1, callId: 'call-1', childId: 'child-1', status: 'reported', report: 'done', evidence: ['proof'], checks: [{ kind: 'contains', file: 'proof', text: 'yes' }] }] },
  { ...task('b', 2), dependencies: ['a'], state: 'ready', attempts: [] },
 ] };
 f.states.set('x', structuredClone(state));
 const progress = () => { const s = f.states.get('x'); return { swarm: s.swarm, consumed: s.consumed, mode: s.mode, wave: s.wave }; };
 const before = structuredClone(progress());
 await call(f, 'goal_attach', { object: 'x', maxTurns: 3, ...proposal });
 assert.deepEqual(progress(), before);
 await call(f, 'goal_pause', { object: 'x' });
 assert.deepEqual(progress(), before);
 await call(f, 'goal_detach', { object: 'x' });
 assert.deepEqual(progress(), before);
 assert.equal(f.states.get('x').goal, undefined);
});

test('attach displays and freezes explicit proposal once', async () => {
  const f = fixture(); f.states.set('x', base()); let confirms = 0;
  const input = structuredClone(proposal);
  f.ctx.ui.confirm = async (_title, text) => { confirms++; assert.match(text, /verify target/); assert.match(text, /proof/); input.checks[0].text = 'changed'; return true; };
  await call(f, 'goal_attach', {object:'x', maxTurns:2, ...input});
  const goal = f.states.get('x').goal;
  assert.equal(confirms, 1); assert.equal(goal.checks[0].text, 'yes');
  assert.ok(Number.isFinite(goal.startedAt)); assert.equal(goal.authorization, goalDigest(goal));
});

test('command attach derives only from a matching approved plan', async () => {
  const f = fixture(); const state = base();
  state.plan = renderPlan({goal:'plan objective', context:'context', approach:'approach', tasks:['task'], risks:'risk', acceptance:['done'], checks:proposal.checks}, '2026-01-01');
  f.states.set('x', structuredClone(state));
  await f.commands.get('goal').handler('attach x 3', f.ctx);
  assert.equal(f.states.get('x').goal, undefined);
  state.plan = transitionStatus(state.plan, 'approved', '2026-01-02'); state.approvedDigest = digestPlan(state.plan); f.states.set('x', state);
  let confirms = 0; f.ctx.ui.confirm = async (_title, text) => { confirms++; assert.match(text, /plan objective/); assert.match(text, /proof/); return true; };
  await f.commands.get('goal').handler('attach x 3', f.ctx);
  const goal = f.states.get('x').goal; assert.equal(confirms, 1); assert.equal(goal.description, 'plan objective'); assert.equal(goal.authorization, goalDigest(goal));
});

test('attach rejects missing evidence, abort and session changes', async () => {
  const f = fixture(); f.states.set('x', base()); let confirms = 0;
  f.ctx.ui.confirm = async () => { confirms++; return true; };
  await assert.rejects(call(f, 'goal_attach', {object:'x', maxTurns:1}), /description and checks/);
  assert.equal(confirms, 0);
  const controller = new AbortController();
  f.ctx.ui.confirm = async () => { controller.abort(); return true; };
  await assert.rejects(f.tools.get('goal_attach').execute('call', {object:'x', maxTurns:1, ...proposal}, controller.signal, undefined, f.ctx), /cancelled/);
  let sid = 'session'; f.ctx.sessionManager.getSessionId = () => sid;
  f.ctx.ui.confirm = async () => { sid = 'other'; return true; };
  await assert.rejects(call(f, 'goal_attach', {object:'x', maxTurns:1, ...proposal}), /Session changed/);
  assert.equal(f.states.get('x').goal, undefined);
});

test('begin confirms once, validates DAG and blocks conflicting mode', async () => {
  const f = fixture(); f.states.set('x', base()); let confirms = 0;
  f.ctx.ui.confirm = async () => { confirms++; return true; };
  await assert.rejects(call(f, 'crew_begin', { object: 'x', objective: 'work', tasks: [{...task('a'), dependencies: ['a']}] }), /dependency/);
  assert.equal(confirms, 0, 'invalid graph must not request confirmation');
  await call(f, 'crew_begin', { object: 'x', objective: 'work', tasks: [task('a'), task('b', 2)] });
  assert.equal(confirms, 1, 'valid graph requires exactly one confirmation'); assert.equal(f.states.get('x').mode, 'crew');
  assert.deepEqual(f.states.get('x').wave, { a: 1, b: 2 });
  await assert.rejects(call(f, 'swarm_begin', { object: 'x', objective: 'work', tasks: [task('c')] }), /already active/);
  await assert.rejects(call(f, 'crew_close', { object: 'x' }), /unfinished/);
});

test('goal approval freezes description and checks only after UI confirmation', async () => {
  const f = fixture();
  await call(f, 'goal_write', { object:'x', description:'verify target', checks:[{kind:'contains',file:'proof',text:'yes'}], maxTurns:4 });
  assert.equal(f.states.get('x').goal.authorization, undefined);
  f.ctx.ui.confirm = async () => false; await call(f, 'goal_approve', {object:'x'}); assert.equal(f.states.get('x').goal.authorization, undefined);
  f.ctx.ui.confirm = async () => true; await call(f, 'goal_approve', {object:'x'}); assert.ok(f.states.get('x').goal.authorization);
});

test('confirmation cancellation and stale changes cannot authorize', async () => {
  const f = fixture(); f.states.set('x', base());
  f.ctx.ui.confirm = async () => false;
  await call(f, 'goal_attach', { object: 'x', maxTurns: 1, ...proposal });
  assert.equal(f.states.get('x').goal, undefined);
  f.ctx.ui.confirm = async () => { f.states.get('x').generation++; return true; };
  await assert.rejects(call(f, 'goal_attach', { object: 'x', maxTurns: 1, ...proposal }), /changed/);
  f.ctx.hasUI = false;
  await assert.rejects(call(f, 'goal_attach', { object: 'x', maxTurns: 1, ...proposal }), /unavailable/);
});
