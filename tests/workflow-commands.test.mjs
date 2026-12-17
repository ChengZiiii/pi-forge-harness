import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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
const { approvalDigest: semanticApprovalDigest } = await import('../src/forge/workflows/index.ts');

function fixture() {
  const commands = new Map(), tools = new Map(), states = new Map(), notices = [];
  const pi = { registerCommand: (name, value) => commands.set(name, value), registerTool: value => tools.set(value.name, value) };
  const modes = new Map();
  const getMode = sid => modes.get(sid) ?? { mode: 'normal', epoch: 0 };
  const setMode = (sid, mode, selectedObject, expectedEpoch) => {
    const current = getMode(sid);
    if (expectedEpoch !== undefined && current.epoch !== expectedEpoch) throw Error('session mode changed during confirmation');
    const next = { mode, epoch: current.epoch + 1, ...(mode === 'plan' && selectedObject ? { selectedObject } : {}) };
    modes.set(sid, next); return next;
  };
  const approvalDigest = state => createHash('sha256').update(JSON.stringify({ version: 1, plan: state.plan ? state.plan.replace(/^(status|created|updated):.*$/gm, '').replace(/<!-- ticked:[^>]*-->/g, '').trim() : null, execution: { mode: state.mode, ...(state.swarm ? { swarm: state.swarm } : {}), ...(state.wave ? { wave: state.wave } : {}) } })).digest('hex');
  const workflows = {
    bind: s => states.set(s.object, structuredClone(s)),
    snapshot: sid => [...states.values()].filter(s => !sid || s.session === sid).map(s => structuredClone(s)),
    getState: (_sid, object) => { if (!states.has(object)) throw Error('workflow not bound to session'); return structuredClone(states.get(object)); },
    decisionDigest: (_sid, object) => {
      const state = states.get(object);
      if (!state) return 'digest';
      return semanticApprovalDigest(state);
    },
    version: (sid, object) => 'sha256:' + workflows.decisionDigest(sid, object),
    getMode,
    setMode,
    decide: decision => {
      const state = states.get(decision.object);
      if (!state || state.session !== decision.session) throw Error('workflow not bound to session');
      if (state.consumed.includes(decision.id) || decision.generation !== state.generation || decision.digest !== workflows.decisionDigest(decision.session, decision.object)) throw Error('stale or mismatched decision');
      if (decision.shownVersion !== undefined && decision.shownVersion !== workflows.version(decision.session, decision.object)) throw Error('stale or mismatched decision version');
      if (decision.expiresAt !== undefined && (!Number.isSafeInteger(decision.expiresAt) || decision.expiresAt <= Date.now())) throw Error('trusted decision expired');
      const stamp = new Date().toISOString();
      const authorize = () => { const d = semanticApprovalDigest(state); state.executionAuthorization = { decisionId: decision.id, digest: d, version: 'sha256:' + d, session: decision.session }; };
      if (decision.action === 'approve' || decision.action === 'approve_run') {
        if (!state.plan) throw Error('no plan');
        state.plan = state.plan.replace(/^status:.*$/m, 'status: approved');
        if (decision.action === 'approve_run') { const d = semanticApprovalDigest(state); state.approvedDigest = d; authorize(); }
        else { state.approvedDigest = semanticApprovalDigest(state); delete state.executionAuthorization; }
      } else if (decision.action === 'run') {
        if (state.plan.match(/^status: (\w+)/m)?.[1] !== 'approved' || state.approvedDigest !== semanticApprovalDigest(state)) throw Error('approved matching plan version required');
        authorize();
      }
      else if (decision.action === 'reopen') { delete state.approvedDigest; delete state.executionAuthorization; state.plan = state.plan.replace(/^status:.*$/m, 'status: approved'); }
      else if (decision.action === 'pause') state.paused = true;
      else if (decision.action === 'resume') state.paused = false;
      else if (decision.action === 'stop') { state.stopped = true; delete state.executionAuthorization; }
      else if (decision.action === 'discard') { state.stopped = true; delete state.approvedDigest; delete state.executionAuthorization; }
      else if (decision.action === 'handoff') { state.session = decision.targetSession; state.generation++; state.consumed.push(decision.id); states.set(state.object, structuredClone(state)); return structuredClone(state); }
      else throw Error('Unknown control action');
      state.consumed.push(decision.id); state.generation++; states.set(state.object, structuredClone(state)); return structuredClone(state);
    },
    replace: (s, generation) => { const current = states.get(s.object); if (!current || current.generation !== generation) throw Error('stale'); s.generation++; states.set(s.object, structuredClone(s)); return s; },
    tick: () => ({}), accept: async () => ({}), dispatch: () => [],
    handoff: (sid, object, target) => { const current = states.get(object); if (!current || current.session !== sid) throw Error('mismatch'); current.session = target; current.generation++; states.set(object, structuredClone(current)); return structuredClone(current); },
  };
  const ctx = { sessionManager: { getSessionId: () => 'session' }, hasUI: true, isProjectTrusted: () => true, ui: { notify: (s, level) => notices.push([s, level]), confirm: async () => true } };
  registerWorkflowCommands(pi, workflows);
  return { commands, tools, states, notices, ctx, modes, workflows };
}

test('registers commands and empty command lists bindings', async () => {
  const f = fixture();
  assert.deepEqual([...f.commands.keys()], ['plan', 'goal', 'crew', 'swarm']);
  await f.commands.get('plan').handler('', f.ctx);
  assert.deepEqual(JSON.parse(f.notices[0][0]).objects, []);
  assert.equal(JSON.parse(f.notices[0][0]).mode.mode, 'normal');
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
  assert.deepEqual([...f.tools.keys()].sort(), ['plan_write','plan_tick','plan_approve','plan_approve_run','plan_close','plan_reopen','plan_discard','plan_handoff','plan_help','plan_list','plan_show','plan_new','plan_enter','plan_edit','plan_exit','plan_run','plan_pause','plan_resume','plan_stop','goal_write','goal_check','goal_approve','goal_complete','goal_pause','goal_resume','goal_discard','goal_attach','goal_detach','crew_begin','crew_close','swarm_begin','swarm_update','swarm_status','swarm_close'].sort());
});

const call = (f, name, args) => f.tools.get(name).execute('call', args, undefined, undefined, f.ctx);
const toolText = async promise => { const result = await promise; return result.content[0].text; };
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
  state.plan = transitionStatus(state.plan, 'approved', '2026-01-02');
  const { approvalDigest: semanticDigest } = await import('../src/forge/workflows/index.ts');
  state.approvedDigest = semanticDigest(state);
  state.executionAuthorization = { decisionId: 'approved-run', digest: semanticDigest(state), version: 'sha256:' + semanticDigest(state), session: 'session' };
  f.states.set('x', state);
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

test('plan approve-only never authorizes and plan approve_run consumes one decision', async () => {
  const f = fixture();
  const plan = renderPlan({ goal: 'approve split', context: 'context', approach: 'approach', tasks: ['only task'], risks: 'risk', acceptance: ['done'], checks: [{ kind: 'contains', file: 'proof', text: 'yes' }] }, '2026-01-01');
  f.states.set('x', { ...base(), plan });
  let confirms = 0;
  f.ctx.ui.confirm = async (_t, text) => { confirms++; assert.match(text, /starts nothing and keeps the current session mode|BOTH plan approval/); return true; };
  const approved = JSON.parse(await toolText(call(f, 'plan_approve', { object: 'x' })));
  assert.equal(confirms, 1);
  assert.equal(approved.executionAuthorization, undefined, 'approve-only must not authorize execution');
  assert.equal(f.states.get('x').executionAuthorization, undefined);
  const { approvalDigest: semanticDigest } = await import('../src/forge/workflows/index.ts');
  const stored = f.states.get('x');
  assert.equal(stored.approvedDigest, semanticDigest(stored));
  const combined = JSON.parse(await toolText(call(f, 'plan_approve_run', { object: 'x' })));
  assert.equal(confirms, 2, 'combined decision requires its own confirmation');
  assert.ok(combined.executionAuthorization, 'approve_run must authorize execution');
  assert.ok(combined.approvedDigest);
  assert.equal(f.states.get('x').generation, 2);
  const confirmsBefore = confirms;
  const again = JSON.parse(await toolText(call(f, 'plan_approve_run', { object: 'x' })));
  assert.match(again.notice, /no new decision consumed/i);
  assert.equal(confirms, confirmsBefore, 'idempotent approve_run must not re-confirm');
  assert.equal(f.states.get('x').generation, 2, 'idempotent approve_run must not mutate state');
});

test('plan run requires plan mode exit, matching approval, and is idempotent when authorized', async () => {
  const f = fixture();
  const plan = renderPlan({ goal: 'run gate', context: 'context', approach: 'approach', tasks: ['only task'], risks: 'risk', acceptance: ['done'], checks: [{ kind: 'contains', file: 'proof', text: 'yes' }] }, '2026-01-01');
  f.states.set('x', { ...base(), plan });
  f.ctx.ui.confirm = async () => true;
  await assert.rejects(call(f, 'plan_run', { object: 'x' }), /Approved matching plan version required/);
  await call(f, 'plan_approve', { object: 'x' });
  await f.commands.get('plan').handler('edit x', f.ctx);
  assert.match(f.notices.at(-1)?.[0], /Only draft plans may be edited/, 'approved plan must not re-enter edit mode');
  f.modes.set('session', { mode: 'plan', epoch: (f.modes.get('session')?.epoch ?? 0) + 1, selectedObject: 'x' });
  await assert.rejects(call(f, 'plan_run', { object: 'x' }), /Exit Plan Mode first/);
  f.modes.set('session', { mode: 'normal', epoch: 5 });
  await call(f, 'plan_run', { object: 'x' });
  assert.ok(f.states.get('x').executionAuthorization);
  const authorized = JSON.parse(await toolText(call(f, 'plan_run', { object: 'x' })));
  assert.match(authorized.notice, /Already execution-authorized/i);
  assert.equal(f.states.get('x').generation, 2);
});

test('cancelled confirm and expired confirmation never authorize or consume a decision', async () => {
  const f = fixture();
  const plan = renderPlan({ goal: 'cancel gate', context: 'context', approach: 'approach', tasks: ['only task'], risks: 'risk', acceptance: ['done'], checks: [{ kind: 'contains', file: 'proof', text: 'yes' }] }, '2026-01-01');
  f.states.set('x', { ...base(), plan });
  f.ctx.ui.confirm = async () => false;
  const cancelled = JSON.parse(await toolText(call(f, 'plan_approve_run', { object: 'x' })));
  assert.equal(cancelled.cancelled, true);
  assert.equal(f.states.get('x').plan.match(/^status: (\w+)/m)[1], 'draft');
  assert.equal(f.states.get('x').executionAuthorization, undefined);
  const realNow = Date.now;
  f.ctx.ui.confirm = async () => { Date.now = () => realNow() + 10 * 60_000; return true; };
  await assert.rejects(call(f, 'plan_approve', { object: 'x' }), /expired|changed/i);
  Date.now = realNow;
  assert.equal(f.states.get('x').plan.match(/^status: (\w+)/m)[1], 'draft', 'expired confirmation must not approve');
});

test('session change during confirmation refuses approval', async () => {
  const f = fixture();
  const plan = renderPlan({ goal: 'session gate', context: 'context', approach: 'approach', tasks: ['only task'], risks: 'risk', acceptance: ['done'], checks: [{ kind: 'contains', file: 'proof', text: 'yes' }] }, '2026-01-01');
  f.states.set('x', { ...base(), plan });
  let sid = 'session';
  f.ctx.sessionManager.getSessionId = () => sid;
  f.ctx.ui.confirm = async () => { sid = 'other-session'; return true; };
  await assert.rejects(call(f, 'plan_approve_run', { object: 'x' }), /Session changed/);
  assert.equal(f.states.get('x').executionAuthorization, undefined);
  assert.equal(f.states.get('x').plan.match(/^status: (\w+)/m)[1], 'draft');
});

test('mode change during confirmation refuses approval', async () => {
  const f = fixture();
  const plan = renderPlan({ goal: 'mode gate', context: 'context', approach: 'approach', tasks: ['only task'], risks: 'risk', acceptance: ['done'], checks: [{ kind: 'contains', file: 'proof', text: 'yes' }] }, '2026-01-01');
  f.states.set('x', { ...base(), plan });
  f.ctx.ui.confirm = async () => { f.modes.set('session', { mode: 'plan', epoch: (f.modes.get('session')?.epoch ?? 0) + 1, selectedObject: 'x' }); return true; };
  await assert.rejects(call(f, 'plan_approve_run', { object: 'x' }), /mode changed|changed during confirmation/i);
  assert.equal(f.states.get('x').executionAuthorization, undefined);
});

test('approve and run without any UI never authorizes', async () => {
  const f = fixture();
  const plan = renderPlan({ goal: 'no ui gate', context: 'context', approach: 'approach', tasks: ['only task'], risks: 'risk', acceptance: ['done'], checks: [{ kind: 'contains', file: 'proof', text: 'yes' }] }, '2026-01-01');
  f.states.set('x', { ...base(), plan });
  f.ctx.hasUI = false;
  await assert.rejects(call(f, 'plan_approve_run', { object: 'x' }), /Trusted user interaction unavailable/);
  f.ctx.hasUI = true;
  f.ctx.isProjectTrusted = () => false;
  await assert.rejects(call(f, 'plan_approve_run', { object: 'x' }), /Trusted project required/);
  assert.equal(f.states.get('x').executionAuthorization, undefined);
  assert.equal(f.states.get('x').plan.match(/^status: (\w+)/m)[1], 'draft');
});

test('plan new requires an object id when selection is unavailable and edit without draft fails', async () => {
  const f = fixture();
  await f.commands.get('plan').handler('new', f.ctx);
  assert.equal(f.notices.at(-1)?.[1], 'error');
  assert.match(f.notices.at(-1)?.[0], /Object id required/);
  const confirmsSeen = [];
  f.ctx.ui.confirm = async (_t, text) => { confirmsSeen.push(text); return true; };
  await f.commands.get('plan').handler('edit ghost', f.ctx);
  assert.match(f.notices.at(-1)?.[0], /No draft plan exists/);
  assert.equal(confirmsSeen.length, 0, 'invalid edit must not request confirmation');
  await f.commands.get('plan').handler('new obj-9', f.ctx);
  assert.equal(f.modes.get('session')?.mode, 'plan');
  assert.equal(f.modes.get('session')?.selectedObject, 'obj-9');
  const other = fixture();
  other.ctx.ui.select = async () => 'x';
  other.states.set('x', { ...base(), plan: renderPlan({ goal: 'g', context: 'c', approach: 'a', tasks: ['t'], risks: 'r', acceptance: ['a'], checks: [{ kind: 'contains', file: 'p', text: 'p' }] }, '2026-01-01') });
  await other.commands.get('plan').handler('edit', other.ctx);
  assert.equal(other.modes.get('session')?.selectedObject, 'x');
});
