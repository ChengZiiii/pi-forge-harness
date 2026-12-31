import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { registerHooks } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { stripTypeScriptTypes } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProjectTrustStore } from '@earendil-works/pi-coding-agent';

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('.') && specifier.endsWith('.js') && context.parentURL?.includes('/src/')) {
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
const workflowCommandSource = readFileSync(fileURLToPath(new URL('../src/forge/workflows/commands.ts', import.meta.url)), 'utf8');
const { WORKFLOW_TOOL_GROUPS } = await import('../src/forge/context-loading/index.ts');
const { approvalDigest: semanticApprovalDigest } = await import('../src/forge/workflows/index.ts');
const isolatedPiDir = mkdtempSync(join(tmpdir(), 'pi-forge-workflow-commands-'));
const originalPiDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = isolatedPiDir;
after(() => {
  if (originalPiDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalPiDir;
  rmSync(isolatedPiDir, { recursive: true, force: true });
});
const { registerAgents } = await import('../src/agent-types.ts');

const additions = ['workflow_create','workflow_list','workflow_show','workflow_update','workflow_validate','workflow_archive','goal_start','goal_status'];
function fixture(options = {}) {
  const commands = new Map(), tools = new Map(), states = new Map(), notices = [];
  let activeTools = [];
  const handlers = new Map();
  const loadoutCalls = { getActiveTools: 0, getAllTools: 0, setActiveTools: 0 };
  let activeSourcePath = '/fixture/forge-extension.js';
  let runtimeReady = false;
  const pi = {
    getSettings: () => ({defaultTools:options.defaultTools}),
    registerCommand: (name, value) => commands.set(name, value),
    on: (name, handler) => { if (name === 'session_start') handlers.set(name, handler); },
    registerTool: value => {
      const registered = { ...value, sourceInfo: activeSourcePath ? { path: activeSourcePath } : undefined };
      tools.set(value.name, registered);
      activeTools.push(value.name);
    },
    getAllTools: () => {
      loadoutCalls.getAllTools++;
      if (!runtimeReady) throw new Error('Extension runtime not initialized');
      return [...tools.values(), { name: 'Agent', sourceInfo: activeSourcePath ? { path: activeSourcePath } : undefined }];
    },
    getActiveTools: () => { loadoutCalls.getActiveTools++; return [...activeTools]; },
    setActiveTools: names => { loadoutCalls.setActiveTools++; activeTools = [...names]; },
    removeActiveTool: name => { activeTools = activeTools.filter(item => item !== name); },
  };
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
    hasCurrentOwner: () => true,
    getDynamicHost: () => undefined,
    goalDecision: () => ({ action: 'stop', reason: 'no-goal', queue: [] }),
    reportIndex: () => ({ get: () => undefined }),
    fileReceipts: () => [],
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
  let hostTrusted = true;
  const ctx = { cwd: process.cwd(), sessionManager: { getSessionId: () => 'session' }, hasUI: true, isProjectTrusted: () => hostTrusted, setHostTrusted: value => { hostTrusted = value; }, ui: { notify: (s, level) => notices.push([s, level]), confirm: async () => true } };
  const preparation = registerWorkflowCommands(pi, workflows, undefined, options.executionChanged, undefined, options.manualAccept, undefined, options.progressive);
  if (options.defaultTools) activeTools = activeTools.filter(name => options.defaultTools.includes(name));
  runtimeReady = true;
  return {
    commands, tools, states, notices, ctx, modes, workflows, loadoutCalls, preparation, handlers,
    setActiveSourcePath: value => { activeSourcePath = value; },
    setRuntimeReady: value => { runtimeReady = value; },
    removeActiveTool: name => pi.removeActiveTool(name),
  };
}

test('registers commands and explicit entry lists bindings', async () => {
  const f = fixture();
  assert.deepEqual([...f.commands.keys()], ['plan', 'goal', 'crew', 'swarm', 'workflow', 'dynamic']);
  await f.commands.get('plan').handler('entry', f.ctx);
  const entry = JSON.parse(f.notices[0][0]);
  assert.deepEqual(entry.objects, []);
  assert.equal(entry.mode.mode, 'normal');
  assert.match(entry.help, /\/plan help/);
  assert.doesNotMatch(entry.help, /approve-run|Plan Mode allows|Shell, writes/);
  await f.commands.get('plan').handler('help', f.ctx);
  assert.match(f.notices.at(-1)[0], /approve-run/);
  assert.match(f.notices.at(-1)[0], /Shell, writes, Desktop/);
});

test('trusted confirmation saves using object CAS', async () => {
  const f = fixture();
  f.states.set('x', { session: 'session', object: 'x', generation: 0, paused: false, stopped: false, mode: 'solo', consumed: [] });
  f.states.get('x').goal = { maxMinutes: 10, maxTurns: 5, elapsedMinutes: 0, turnsUsed: 0, noProgress: 0 };
  await f.commands.get('goal').handler('pause x', f.ctx);
  assert.equal(f.notices[0][1], 'info');
  assert.equal(f.states.get('x').goal.supervisionPaused, true);
  assert.equal(f.states.get('x').paused, false);
  assert.equal(f.states.get('x').generation, 1);
  // Goal resume cannot release an independent execution pause.
  f.states.get('x').paused = true;
  await f.commands.get('goal').handler('resume x', f.ctx);
  assert.equal(f.states.get('x').goal.supervisionPaused, true);
  assert.equal(f.states.get('x').paused, true);
  assert.equal(f.states.get('x').generation, 1);
});

test('both handoff routes keep the original run, Goal and Plan Mode', async () => {
  const f = fixture();
  const original = { ...base(), goal: { turnsUsed: 27, maxTurns: 60, supervisionPaused: true } };
  f.states.set('x', structuredClone(original));
  f.modes.set('session', { mode: 'plan', epoch: 4, selectedObject: 'x' });
  f.ctx.ui.confirm = async () => assert.fail('transfer must not be offered');
  await f.commands.get('plan').handler('handoff x target-session', f.ctx);
  assert.equal(JSON.parse(f.notices.at(-1)[0]).status, 'not-transferred');
  assert.deepEqual(f.states.get('x'), original);
  const result = await f.tools.get('plan_handoff').execute('handoff', { object: 'x', targetSession: 'target-session' }, undefined, undefined, f.ctx);
  assert.equal(JSON.parse(result.content[0].text).status, 'not-transferred');
  assert.deepEqual(f.modes.get('session'), { mode: 'plan', epoch: 4, selectedObject: 'x' });
  assert.deepEqual(f.states.get('x'), original);
});

test('persisted project denial overrides cached host trust for workflow approval', async () => {
  const prior = process.env.PI_CODING_AGENT_DIR;
  const agentDir = mkdtempSync(join(tmpdir(), 'pi-forge-trust-denial-'));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const f = fixture();
    const plan = renderPlan({ goal: 'denied approval', context: 'context', approach: 'approach', tasks: ['task'], risks: 'risk', acceptance: ['done'], checks: [{ kind: 'contains', file: 'proof', text: 'yes' }] }, '2026-01-01');
    f.states.set('x', { ...base(), plan });
    assert.equal(f.ctx.isProjectTrusted(), true, 'the host still reports its cached trust verdict');
    new ProjectTrustStore(agentDir).set(f.ctx.cwd, false);
    await assert.rejects(call(f, 'plan_approve_run', { object: 'x' }), /Trusted project required/);
    assert.equal(f.states.get('x').generation, 0);
    assert.equal(f.states.get('x').executionAuthorization, undefined);
  } finally {
    if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prior;
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test('trust revoked while plan approval is awaiting confirmation prevents approval', async () => {
  const prior = process.env.PI_CODING_AGENT_DIR;
  const agentDir = mkdtempSync(join(tmpdir(), 'pi-forge-trust-revoked-'));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const f = fixture();
    const plan = renderPlan({ goal: 'revoked approval', context: 'context', approach: 'approach', tasks: ['task'], risks: 'risk', acceptance: ['done'], checks: [{ kind: 'contains', file: 'proof', text: 'yes' }] }, '2026-01-01');
    f.states.set('x', { ...base(), plan });
    f.ctx.ui.confirm = async () => { new ProjectTrustStore(agentDir).set(f.ctx.cwd, false); return true; };
    await assert.rejects(call(f, 'plan_approve_run', { object: 'x' }), /Trusted project required/);
    assert.equal(f.states.get('x').generation, 0);
    assert.equal(f.states.get('x').executionAuthorization, undefined);
    assert.equal(f.states.get('x').plan.match(/^status: (\w+)/m)[1], 'draft');
  } finally {
    if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prior;
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test('captures owned tool sources after runtime initialization and stays read-only on partial or unknown origins', () => {
  const f = fixture();
  const groups = ['plan', 'goal', 'crew', 'swarm'];
  const registered = [...f.tools.keys()];
  const commands = [...f.commands.keys()];
  const expectedSlashActions = {
    plan: ['entry','help','list','show','status','check','write','new','enter','edit','exit','approve','approve-run','approve_run','run','pause','resume','stop','discard','reopen','handoff','tick','close'],
    goal: ['list','dashboard','show','status','check','write','approve','pause','resume','discard','complete','attach','detach','revise'],
    crew: ['help','list','show','begin','close','pause','resume','stop','accept','rework'],
    swarm: ['help','list','show','status','update','begin','close','pause','resume','stop','accept','rework'],
  };
  assert.equal(f.handlers.has('session_start'), true);
  const actionMapText = workflowCommandSource.match(/const WORKFLOW_COMMAND_ACTIONS: Record<WorkflowGroup, ReadonlySet<string>> = \{([\s\S]*?)\n\};/);
  assert.ok(actionMapText, 'slash action map is explicitly declared');
  const mappedActions = Object.fromEntries([...actionMapText[1].matchAll(/(plan|goal|crew|swarm): new Set\(\[([^\]]*)\]\)/g)]
    .map(([, group, actions]) => [group, [...actions.matchAll(/"([^"]+)"/g)].map(([, action]) => action)]));
  assert.deepEqual(mappedActions, expectedSlashActions);
  assert.deepEqual(commands, ['plan', 'goal', 'crew', 'swarm', 'workflow', 'dynamic']);
  const expectedTools = [...additions, ...Object.values(WORKFLOW_TOOL_GROUPS).flat(), 'plan_mode','plan_decide','run_control','goal_control','run_start','run_update','work_update','run_verify'].sort();
  assert.deepEqual([...registered].sort(), expectedTools, 'tool surface matches the 19/9/2/3/4 inventory');
  assert.equal(f.loadoutCalls.getAllTools, 0, 'registration must not query Pi before runtime binding');
  assert.deepEqual(f.preparation.prepareGroups(['plan'], 'internal'), {
    already: [], added: [], unavailable: [{ group: 'plan', reason: 'unknown-origin', missing: [...WORKFLOW_TOOL_GROUPS.plan] }], changed: false,
  });
  assert.equal(f.loadoutCalls.setActiveTools, 0);

  f.handlers.get('session_start')();
  assert.deepEqual(f.preparation.prepareGroups(groups, 'internal'), {
    already: groups, added: [], unavailable: [], changed: false,
  });
  assert.equal(f.loadoutCalls.setActiveTools, 0);
  f.removeActiveTool('plan_write');
  assert.deepEqual(f.preparation.prepareGroups(['plan'], 'internal'), {
    already: [], added: [], unavailable: [{ group: 'plan', reason: 'unsupported', missing: ['plan_write'] }], changed: false,
  });
  assert.equal(f.loadoutCalls.setActiveTools, 0, 'external revocation must not be restored');

  const planWrite = f.tools.get('plan_write');
  f.tools.set('plan_write', { ...planWrite, sourceInfo: { path: '/fixture/other-extension.js' } });
  assert.deepEqual(f.preparation.prepareGroups(['plan'], 'model'), {
    already: [], added: [], unavailable: [{ group: 'plan', reason: 'unsupported', missing: ['plan_write'] }], changed: false,
  });
  assert.equal(f.loadoutCalls.setActiveTools, 0);

  const missing = fixture();
  missing.setRuntimeReady(false);
  missing.handlers.get('session_start')();
  assert.deepEqual(missing.preparation.prepareGroups(['plan'], 'internal'), {
    already: [], added: [], unavailable: [{ group: 'plan', reason: 'stale' }], changed: false,
  }, 'runtime not initialized must leave the context fail-closed');
  missing.setRuntimeReady(true);
  missing.setActiveSourcePath(undefined);
  // Missing source metadata on the Forge anchor means no workflow origin is inferred by name.
  for (const [name, tool] of missing.tools) missing.tools.set(name, { ...tool, sourceInfo: undefined });
  missing.handlers.get('session_start')();
  assert.deepEqual(missing.preparation.prepareGroups(['plan'], 'command'), {
    already: [], added: [], unavailable: [{ group: 'plan', reason: 'unknown-origin', missing: [...WORKFLOW_TOOL_GROUPS.plan] }], changed: false,
  });
  assert.equal(missing.loadoutCalls.setActiveTools, 0);
});

test('registers the complete governance tool surface without an unsupported preparation tool', () => {
  const f = fixture();
  assert.deepEqual([...f.tools.keys()].sort(), [...additions,'plan_mode','plan_decide','run_control','goal_control','run_start','run_update','work_update','run_verify','plan_write','plan_tick','plan_approve','plan_approve_run','plan_close','plan_reopen','plan_discard','plan_handoff','plan_help','plan_list','plan_show','plan_new','plan_enter','plan_edit','plan_exit','plan_run','plan_pause','plan_resume','plan_stop','goal_write','goal_check','goal_approve','goal_complete','goal_pause','goal_resume','goal_discard','goal_attach','goal_detach','crew_begin','crew_close','swarm_begin','swarm_update','swarm_status','swarm_close','dynamic_prepare','dynamic_status','dynamic_template', 'dynamic_respond', 'dynamic_eval'].sort());
  assert.equal(f.tools.has('forge_prepare'), false);
  assert.deepEqual(new Set(f.commands.keys()), new Set(['plan', 'goal', 'crew', 'swarm', 'workflow', 'dynamic']));
});

test('all five help handlers distinguish project records, supervision and execution in both languages', async () => {
  const f = fixture();
  for (const [name, terms] of Object.entries({
    plan: ['plan_write', '改约'], goal: ['checked', 'accepted', '验收结算'],
    crew: ['run_update', '下一波'], swarm: ['run_update', '未派任务'], dynamic: ['template list', '重新绑定'],
  })) {
    await f.commands.get(name).handler('help', f.ctx);
    const [text, level] = f.notices.at(-1);
    assert.equal(level, 'info');
    for (const term of [...terms, '/workflow files query', '找回原件', 'Pause supervision', 'pause dispatch', 'Cancellation', 'Archive', '暂停监督', '停派', '取消请求', '归档'])
      assert.ok(text.includes(term), `${name}: ${term}`);
  }
  assert.equal(f.states.size, 0);
});

test('the /plan entry stays short and directs users to the on-demand help command', async () => {
  const f = fixture();
  await f.commands.get('plan').handler('entry', f.ctx);
  const entry = JSON.parse(f.notices[0][0]);
  assert.match(entry.help, /\/plan help/);
  assert.doesNotMatch(entry.help, /approve-run|Plan Mode allows|Shell, writes/);
  await f.commands.get('plan').handler('help', f.ctx);
  assert.match(f.notices.at(-1)[0], /approve-run/);
  assert.match(f.notices.at(-1)[0], /Shell, writes, Desktop/);
});

test('all four slash commands query only their matching group and preserve direct business routing', async () => {
  const f = fixture();
  f.handlers.get('session_start')();
  const before = structuredClone([...f.states.entries()]);
  const preparationCalls = [];
  const prepare = f.preparation.prepareGroups.bind(f.preparation);
  f.preparation.prepareGroups = (groups, source) => {
    preparationCalls.push({ groups: [...groups], source });
    return prepare(groups, source);
  };
  const setBefore = f.loadoutCalls.setActiveTools;
  const slashCases = [
    ['plan', 'list', 'plan'],
    ['goal', 'list', 'goal'],
    ['crew', 'list', 'crew'],
    ['swarm', 'list', 'swarm'],
  ];
  for (const [name, args, group] of slashCases) {
    const callsBefore = preparationCalls.length;
    const noticeStart = f.notices.length;
    await f.commands.get(name).handler(args, f.ctx);
    const notices = f.notices.slice(noticeStart);
    assert.equal(notices.length, 1, `/${name} should return one direct command result`);
    assert.equal(notices[0][1], 'info');
    assert.deepEqual(preparationCalls.slice(callsBefore), [{ groups: [group], source: 'command' }], `/${name} prepares only its matching group once`);
    assert.deepEqual([...f.states.entries()], before, `/${name} mutated workflow state`);
  }
  assert.equal(preparationCalls.length, 4);
  const callsBeforeInvalid = preparationCalls.length;
  await f.commands.get('goal').handler('not-an-action', f.ctx);
  assert.equal(preparationCalls.length, callsBeforeInvalid, 'unknown command text must not trigger preparation');
  assert.equal(f.loadoutCalls.setActiveTools, setBefore, 'slash preparation must never change Pi loadout');
  assert.equal(f.modes.size, 0, 'read-only slash paths must not switch session mode');
  assert(preparationCalls.every(call => call.source === 'command'), 'slash actions must use the command-only intent source');
});

test('unsupported group emits a bounded warning but continues existing slash authorization checks', async () => {
  const f = fixture();
  f.handlers.get('session_start')();
  f.removeActiveTool('plan_write');
  f.states.set('x', { ...base(), plan: renderPlan({ goal: 'warn-only', context: 'c', approach: 'a', tasks: ['t'], risks: 'r', acceptance: ['done'] }, '2026-01-01') });
  const warningCount = f.notices.length;
  await f.commands.get('plan').handler('approve x', f.ctx);
  assert.equal(f.notices[warningCount][1], 'info', 'the existing confirmation/result path still runs once');
  assert.equal(f.notices.at(-1)[1], 'warning');
  assert.match(f.notices.at(-1)[0], /^\/plan: workflow tools remain under the host's current loadout \(unsupported\)/);
  assert.equal(f.states.get('x').plan.match(/^status: (\w+)/m)[1], 'approved');
  assert.equal(f.loadoutCalls.setActiveTools, 0);

  const denied = fixture();
  denied.handlers.get('session_start')();
  denied.removeActiveTool('plan_write');
  denied.ctx.setHostTrusted(false);
  denied.states.set('x', { ...base(), plan: renderPlan({ goal: 'denied', context: 'c', approach: 'a', tasks: ['t'], risks: 'r', acceptance: ['done'] }, '2026-01-01') });
  await denied.commands.get('plan').handler('approve x', denied.ctx);
  assert.equal(denied.states.get('x').plan.match(/^status: (\w+)/m)[1], 'draft', 'preparation cannot bypass denied project trust');
  assert.equal(denied.notices.at(-1)[1], 'warning', 'the unavailable warning follows the existing denial');
  assert.match(denied.notices.at(-1)[0], /^\/plan: workflow tools remain under the host's current loadout \(unsupported\)/);
  assert.equal(denied.loadoutCalls.setActiveTools, 0);

  const stale = fixture();
  stale.handlers.get('session_start')();
  stale.setRuntimeReady(false);
  stale.states.set('x', { ...base(), plan: renderPlan({ goal: 'stale', context: 'c', approach: 'a', tasks: ['t'], risks: 'r', acceptance: ['done'] }, '2026-01-01') });
  await stale.commands.get('plan').handler('approve x', stale.ctx);
  assert.equal(stale.notices[0][1], 'info', 'a stale loadout query does not replace workflow authorization');
  assert.equal(stale.notices.at(-1)[1], 'warning');
  assert.match(stale.notices.at(-1)[0], /^\/plan: workflow tools remain under the host's current loadout \(stale\)/);
  assert.equal(stale.states.get('x').plan.match(/^status: (\w+)/m)[1], 'approved');
  assert.equal(stale.loadoutCalls.setActiveTools, 0);
});

test('all four valid workflow slashes prepare once and run the original business path once', async () => {
  const f = fixture();
  f.handlers.get('session_start')();
  const prepared = [];
  const originalPrepare = f.preparation.prepareGroups.bind(f.preparation);
  f.preparation.prepareGroups = (groups, source) => {
    prepared.push({ groups: [...groups], source });
    return originalPrepare(groups, source);
  };
  let confirms = 0;
  f.ctx.ui.confirm = async () => { confirms++; return true; };
  await f.commands.get('plan').handler('new slash-plan', f.ctx);
  assert.equal(f.modes.get('session')?.mode, 'plan');
  assert.equal(f.modes.get('session')?.selectedObject, 'slash-plan');

  await f.commands.get('goal').handler('write slash-goal {"description":"check the target","checks":[{"kind":"contains","file":"proof","text":"done"}],"maxTurns":4}', f.ctx);
  assert.equal(f.states.get('slash-goal')?.goal?.description, 'check the target');

  await f.commands.get('crew').handler('begin slash-crew {"objective":"crew work","tasks":[{"id":"one","description":"one","dependencies":[],"acceptance":["done"],"wave":1}]}', f.ctx);
  assert.equal(f.states.get('slash-crew')?.mode, 'crew');

  await f.commands.get('swarm').handler('begin slash-swarm {"objective":"swarm work","tasks":[{"id":"one","description":"one","dependencies":[],"acceptance":["done"]}]}', f.ctx);
  assert.equal(f.states.get('slash-swarm')?.mode, 'swarm');
  assert.equal(confirms, 3, 'Plan, Crew, and Swarm keep exactly their original confirmation path; Goal write remains a draft');
  assert.deepEqual(prepared, [
    { groups: ['plan'], source: 'command' },
    { groups: ['goal'], source: 'command' },
    { groups: ['crew'], source: 'command' },
    { groups: ['swarm'], source: 'command' },
  ]);
  assert.equal(f.loadoutCalls.setActiveTools, 0);

  const cancelled = fixture();
  cancelled.handlers.get('session_start')();
  cancelled.ctx.ui.confirm = async () => false;
  await cancelled.commands.get('crew').handler('begin slash-crew {"objective":"work","tasks":[{"id":"one","description":"one","dependencies":[],"acceptance":["done"],"wave":1}]}', cancelled.ctx);
  assert.equal(cancelled.states.has('slash-crew'), false, 'a cancelled command cannot create an execution');
  assert.deepEqual(JSON.parse(cancelled.notices.at(-1)[0]), { cancelled: true });
  assert.equal(cancelled.loadoutCalls.setActiveTools, 0);
});

const call = (f, name, args) => f.tools.get(name).execute('call', args, undefined, undefined, f.ctx);
const toolText = async promise => { const result = await promise; return result.content[0].text; };
const base = () => ({ session: 'session', object: 'x', generation: 0, paused: false, stopped: false, mode: 'solo', consumed: [] });
const task = (id, wave = 1) => ({ id, description: id, dependencies: [], claims: [], acceptance: ['proof'], wave });
const proposal = { description: 'verify target', checks: [{kind:'contains', file:'proof', text:'yes'}] };
const { goalDigest, digestPlan } = await import('../src/forge/workflows/index.ts');
const { renderPlan, transitionStatus } = await import('../src/forge/workflows/plan-file.ts');

test('goal attachment rejects unsafe startup without changing execution or budget', async () => {
  const f = fixture(); f.states.set('x', base());
  await assert.rejects(call(f, 'goal_attach', { object: 'x', maxTurns: Infinity, ...proposal }), /finite/);
  const before = structuredClone(f.states.get('x'));
  const result = JSON.parse((await call(f, 'goal_attach', { object: 'x', maxTurns: 5, ...proposal })).content[0].text);
  assert.equal(result.status, 'blocked'); assert.match(result.reason, /pending verification/);
  assert.deepEqual(f.states.get('x'), before);
});

test('blocked supervision preserves completed work and consumed receipts', async () => {
  const f = fixture(); const state = base();
  state.consumed = ['receipt-a', 'receipt-b']; state.mode = 'swarm'; state.wave = { a: 1, b: 2 };
  state.swarm = { version: 1, runId: 'run-1', owner: 'session', objective: 'work', revision: 4, seats: 2, state: 'active', ownedChildren: ['child-1'], tasks: [
    { ...task('a', 1), state: 'accepted', attempts: [{ number: 1, callId: 'call-1', childId: 'child-1', status: 'reported', report: 'done', evidence: ['proof'], checks: [{ kind: 'contains', file: 'proof', text: 'yes' }] }] },
    { ...task('b', 2), dependencies: ['a'], state: 'ready', attempts: [] },
  ] };
  f.states.set('x', structuredClone(state));
  const before = structuredClone(f.states.get('x'));
  const result = JSON.parse((await call(f, 'goal_attach', { object: 'x', maxTurns: 3, ...proposal })).content[0].text);
  assert.equal(result.status, 'blocked'); assert.deepEqual(f.states.get('x'), before);
});

test('attach displays the frozen proposal but never commits blocked supervision', async () => {
  const f = fixture(); f.states.set('x', base()); let confirms = 0;
  const input = structuredClone(proposal);
  f.ctx.ui.confirm = async (_title, text) => { confirms++; assert.match(text, /verify target/); assert.match(text, /proof/); input.checks[0].text = 'changed'; return true; };
  const before = structuredClone(f.states.get('x'));
  const result = JSON.parse((await call(f, 'goal_attach', {object:'x', maxTurns:2, ...input})).content[0].text);
  assert.equal(confirms, 1); assert.equal(result.status, 'blocked'); assert.deepEqual(f.states.get('x'), before);
});

test('command attach derives only from a matching approved plan and does not commit supervision', async () => {
  const f = fixture(); const state = base();
  state.plan = renderPlan({goal:'plan objective', context:'context', approach:'approach', tasks:['task'], risks:'risk', acceptance:['done'], checks:proposal.checks}, '2026-01-01');
  f.states.set('x', structuredClone(state));
  await f.commands.get('goal').handler('attach x 3', f.ctx);
  assert.equal(f.states.get('x').goal, undefined);
  state.plan = transitionStatus(state.plan, 'approved', '2026-01-02');
  const { approvalDigest: semanticDigest } = await import('../src/forge/workflows/index.ts');
  state.approvedDigest = semanticDigest(state);
  state.executionAuthorization = { decisionId: 'approved-run', digest: semanticDigest(state), version: 'sha256:' + semanticDigest(state), session: 'session' };
  f.states.set('x', state); const before = structuredClone(state);
  let confirms = 0; f.ctx.ui.confirm = async (_title, text) => { confirms++; assert.match(text, /plan objective/); assert.match(text, /proof/); return true; };
  await f.commands.get('goal').handler('attach x 3', f.ctx);
  assert.equal(confirms, 1); assert.deepEqual(f.states.get('x'), before);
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

test('role-bound task graphs validate roles, criteria, dependencies, waves, claims and isolation', async () => {
  const role = (name, enabled = true) => ({ name, description: name, extensions: false, skills: false, systemPrompt: 'x', promptMode: 'replace', builtinToolNames: ['read'], enabled });
  registerAgents(new Map([['custom-role', role('custom-role')], ['disabled-role', role('disabled-role', false)]]));
  try {
    const f = fixture(); f.states.set('x', base());
    const valid = [
      { id: 'custom', description: 'custom', dependencies: [], acceptance: ['proof'], agent: 'custom-role', isolation: 'worktree', wave: 1 },
      { id: 'reader', description: 'reader', dependencies: [], acceptance: ['proof'], claims: [{ path: 'src/a.ts', mode: 'read' }], wave: 2 },
      { id: 'writer', description: 'writer', dependencies: ['reader'], acceptance: ['proof'], claims: [{ path: 'src/a.ts', mode: 'write' }], wave: 3 },
      { id: 'legacy', description: 'legacy task', dependencies: [], acceptance: ['proof'], wave: 1 },
    ];
    await call(f, 'crew_begin', { object: 'x', objective: 'roles', tasks: valid });
    const tasks = f.states.get('x').swarm.tasks;
    assert.equal(f.states.get('x').mode, 'crew');
    assert.equal(tasks[0].agent, 'custom-role'); assert.equal(tasks[0].isolation, 'worktree'); assert.deepEqual(tasks[0].claims, []);
    assert.equal(tasks[1].agent, 'Explore');
    assert.equal(tasks[2].agent, 'general-purpose');
    assert.equal(tasks[3].agent, 'general-purpose'); assert.equal(tasks[3].isolation, undefined);
    assert.deepEqual(f.states.get('x').wave, { custom: 1, reader: 2, writer: 3, legacy: 1 });

    const bad = async (tasks, pattern, mode = 'swarm') => {
      const g = fixture(); g.states.set('x', base()); let confirms = 0;
      g.ctx.ui.confirm = async () => { confirms++; return true; };
      await assert.rejects(call(g, `${mode}_begin`, { object: 'x', objective: 'invalid', tasks }), pattern);
      assert.equal(confirms, 0, 'invalid graph must not request confirmation');
      assert.equal(g.states.get('x').swarm, undefined);
      assert.equal(g.states.get('x').mode, 'solo');
    };
    const baseTask = (id, extra = {}) => ({ id, description: id, dependencies: [], acceptance: ['proof'], ...extra });
    await bad([baseTask('a', { agent: 'missing-role' })], /Unavailable role/);
    await bad([baseTask('a', { agent: 'disabled-role' })], /Unavailable role/);
    await bad([baseTask('a', { agent: '   ' })], /Invalid task agent/);
    await bad([baseTask('a', { acceptance: [] })], /Invalid or duplicate task/);
    await bad([baseTask('a', { acceptance: ['  '] })], /Invalid or duplicate task/);
    await bad([baseTask('a', { dependencies: ['missing'] })], /Invalid dependency/);
    await bad([baseTask('a', { dependencies: ['b'] }), baseTask('b', { dependencies: ['a'] })], /Cyclic dependencies/);
    await bad([baseTask('a'), baseTask('a')], /Invalid or duplicate task/);
    await bad([baseTask('a', { claims: [{ path: '../escape', mode: 'read' }] })], /claim escapes workspace/);
    await bad([baseTask('a', { isolation: 'sandbox' })], /Invalid isolation/);
    await bad([baseTask('a', { acceptance: ['one', 'two'], checks: [{ kind: 'contains', file: 'proof', text: 'x' }] })], /Checks must cover every acceptance criterion/);
    await bad([baseTask('a', { checks: [] })], /Checks must cover every acceptance criterion/);
    await bad([baseTask('a')], /Crew task a: set wave to a positive integer/, 'crew'); // Crew wave required.
    await bad([baseTask('a', { wave: 2 }), baseTask('b', { wave: 1, dependencies: ['a'] })], /Invalid dependency/, 'crew'); // Reverse wave.
    const sw = fixture(); sw.states.set('x', base());
    await call(sw, 'swarm_begin', { object: 'x', objective: 'swarm defaults', tasks: [baseTask('a', { claims: [{ path: 'src/a.ts', mode: 'read' }], checks: [{ kind: 'contains', file: 'proof', text: 'x' }] })] });
    assert.equal(sw.states.get('x').mode, 'swarm');
    assert.equal(sw.states.get('x').swarm.tasks[0].agent, 'Explore');
    assert.equal(sw.states.get('x').swarm.tasks[0].checks.length, 1);
  } finally { registerAgents(new Map()); }
});

test('crew and swarm control commands enforce ownership, route trusted acceptance and match help', async () => {
  const effects = [], accepted = [];
  const f = fixture({ executionChanged: sid => effects.push(sid), manualAccept: async (object, task) => { accepted.push([object, task]); return { accepted: true, object, task, mode: 'swarm' }; } });
  const state = { ...base(), object: 'obj', mode: 'swarm', executionAuthorization: { decisionId: 'run' } };
  state.swarm = { version: 1, runId: 'obj', owner: 'session', objective: 'work', revision: 1, seats: 1, state: 'active', ownedChildren: [], tasks: [
    { ...task('t'), state: 'reported', attempts: [{ number: 1, callId: 'call-1', childId: 'child-1', status: 'reported', report: 'done' }] },
  ] };
  f.states.set('obj', structuredClone(state));
  let confirms = 0; f.ctx.ui.confirm = async () => { confirms++; return true; };

  await f.commands.get('swarm').handler('pause obj', f.ctx);
  assert.equal(f.states.get('obj').paused, true); assert.equal(confirms, 1);
  assert.deepEqual(effects, ['session']);
  assert.equal(JSON.parse(f.notices.at(-1)[0]).paused, true);
  await f.commands.get('crew').handler('pause obj', f.ctx);
  assert.equal(f.notices.at(-1)[1], 'error'); assert.match(f.notices.at(-1)[0], /only operates on crew executions/);
  assert.equal(f.states.get('obj').generation, 1, 'rejected foreign-mode control must not decide');
  await f.commands.get('swarm').handler('resume obj', f.ctx);
  assert.equal(f.states.get('obj').paused, false); assert.equal(effects.length, 2);
  await f.commands.get('swarm').handler('stop obj', f.ctx);
  assert.equal(f.states.get('obj').stopped, true);
  assert.equal(f.states.get('obj').executionAuthorization, undefined);
  assert.equal(effects.length, 3);
  await f.commands.get('swarm').handler('help', f.ctx);
  assert.equal(f.notices.at(-1)[1], 'info');
  for (const fragment of ['/swarm list', 'show <object>', '/swarm begin', '/swarm pause|resume|stop', '/swarm accept', '/swarm close']) assert.match(f.notices.at(-1)[0], new RegExp(fragment.replace(/[|/]/g, '\\$&')));
  await f.commands.get('swarm').handler('accept obj t', f.ctx);
  assert.deepEqual(accepted, [['obj', 't']]);
  assert.deepEqual(JSON.parse(f.notices.at(-1)[0]), { accepted: true, object: 'obj', task: 't', mode: 'swarm' });
  await f.commands.get('crew').handler('accept obj t', f.ctx);
  assert.equal(f.notices.at(-1)[1], 'error'); assert.match(f.notices.at(-1)[0], /only operates on crew executions/);
  assert.equal(accepted.length, 1);
  const crewState = structuredClone(state); crewState.mode = 'crew';
  f.states.set('crewobj', crewState);
  await f.commands.get('swarm').handler('accept crewobj t', f.ctx);
  assert.equal(f.notices.at(-1)[1], 'error'); assert.match(f.notices.at(-1)[0], /only operates on swarm executions/);
  assert.equal(accepted.length, 1);
  const crewFixture = fixture({ manualAccept: async (object, task) => { accepted.push([object, task]); return { accepted: true, object, task, mode: 'crew' }; } });
  crewFixture.states.set('crewobj', crewState);
  await crewFixture.commands.get('crew').handler('accept crewobj t', crewFixture.ctx);
  assert.deepEqual(accepted, [['obj', 't'], ['crewobj', 't']]);
  assert.deepEqual(JSON.parse(crewFixture.notices.at(-1)[0]), { accepted: true, object: 'crewobj', task: 't', mode: 'crew' });
  await crewFixture.commands.get('crew').handler('accept crewobj', crewFixture.ctx);
  assert.equal(crewFixture.notices.at(-1)[1], 'error'); assert.match(crewFixture.notices.at(-1)[0], /Usage: \/crew accept <object> <task>/);
  const noReview = fixture();
  noReview.states.set('crewobj', crewState);
  await noReview.commands.get('crew').handler('accept crewobj t', noReview.ctx);
  assert.equal(noReview.notices.at(-1)[1], 'error'); assert.match(noReview.notices.at(-1)[0], /Trusted interactive acceptance unavailable/);
  await f.commands.get('crew').handler('help', f.ctx);
  assert.equal(f.notices.at(-1)[1], 'info'); assert.match(f.notices.at(-1)[0], /\/crew pause\|resume\|stop/);
  const solo = { ...base(), object: 'plain', mode: 'solo' };
  f.states.set('plain', solo);
  await f.commands.get('plan').handler('pause plain', f.ctx);
  assert.equal(f.states.get('plain').paused, true);
});

test('detach requires independent execution and preserves Goals with outstanding usage', async () => {
  const f = fixture();
  const state = { ...base(), mode: 'swarm', swarm: { version: 1, runId: 'r', owner: 'session', objective: 'work', revision: 1, seats: 1, state: 'active', ownedChildren: [], tasks: [task('a')] },
    goal: { ...proposal, maxMinutes: 4320, maxTurns: 3, elapsedMinutes: 0, turnsUsed: 0, noProgress: 0 } };
  state.goal.startedAt = 1000; state.goal.authorization = goalDigest(state.goal);
  f.states.set('x', structuredClone(state));
  await assert.rejects(call(f, 'goal_detach', {object:'x'}), /Independent execution authorization/);
  assert.deepEqual(f.states.get('x'), state);
  state.goal.turnsUsed = 1; f.states.set('x', structuredClone(state));
  await assert.rejects(call(f, 'goal_detach', {object:'x'}), /usage, evidence or unsettled/);
  assert.deepEqual(f.states.get('x'), state);
});

test('detaches an unused queued Goal without disturbing independent dispatch', async () => {
  const f = fixture();
  const state = { ...base(), consumed: ['launch'], executionAuthorization: { session: 'session', decisionId: 'launch' },
    goal: { ...proposal, startedAt: 1000, id: 'new', maxMinutes: 60, maxTurns: 3, elapsedMinutes: 0, turnsUsed: 0, noProgress: 0, continuationEvents: ['attach:new'] } };
  state.goal.authorization = goalDigest(state.goal);
  f.states.set('x', structuredClone(state));
  await call(f, 'goal_detach', {object: 'x'});
  assert.equal(f.states.get('x').goal, undefined);
  assert.deepEqual(f.states.get('x').executionAuthorization, state.executionAuthorization);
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

test('crew/swarm rework requires trusted confirmation, bounds budget, and refuses accepted or wrong-mode tasks', async () => {
  const changed = [];
  const f = fixture({ executionChanged: sid => changed.push(sid) });
  const attempt = (status, report) => ({ number: 1, callId: `call-${status}`, status, report });
  const swarmTask = (id, state, attempts, extra = {}) => ({ id, description: id, dependencies: [], claims: [], acceptance: ['proof'], checks: [{ kind: 'contains', file: 'proof', text: 'yes' }], state, attempts, ...extra });
  f.states.set('x', {
    ...base(), mode: 'swarm',
    swarm: { version: 1, runId: 'r', owner: 'session', objective: 'x', revision: 0, seats: 1, state: 'active', ownedChildren: [], tasks: [
      swarmTask('failed', 'failed', [attempt('failed', 'boom')], { decision: 'needs-decision' }),
      swarmTask('done', 'accepted', [{ ...attempt('reported', 'ok'), evidence: ['independent proof'] }]),
      swarmTask('pre', 'reported', [{ ...attempt('reported', 'ok'), checkFailure: 'Pre-existing content already satisfied check: proof' }]),
      swarmTask('clean', 'reported', [attempt('reported', 'clean report')]),
      swarmTask('cancel-me', 'failed', [attempt('failed', 'cancel test')], { decision: 'needs-decision' }),
    ] },
  });
  const confirms = [];
  f.ctx.ui.confirm = async (...args) => { confirms.push(args); return true; };
  await f.commands.get('swarm').handler('rework x done 1', f.ctx);
  assert.equal(f.notices.at(-1)[1], 'error');
  assert.match(f.notices.at(-1)[0], /Accepted tasks cannot be reworked/);
  assert.equal(f.states.get('x').swarm.tasks.find(t => t.id === 'done').state, 'accepted');
  await f.commands.get('swarm').handler('rework x failed 0', f.ctx);
  assert.match(f.notices.at(-1)[0], /between 1 and 8/);
  await f.commands.get('swarm').handler('rework x pre 1', f.ctx);
  assert.match(f.notices.at(-1)[0], /no-modification decision/);
  await f.commands.get('swarm').handler('rework x clean 1', f.ctx);
  assert.match(f.notices.at(-1)[0], /no failed acceptance evidence/);
  await f.commands.get('crew').handler('rework x failed 1', f.ctx);
  assert.match(f.notices.at(-1)[0], /only operates on crew/);
  assert.equal(confirms.length, 0, 'invalid rework requests must not reach confirmation');

  await f.commands.get('swarm').handler('rework x failed 2', f.ctx);
  assert.equal(f.notices.at(-1)[1], 'info');
  assert.equal(confirms.length, 1);
  assert.match(confirms[0][0], /rework: x\/failed/);
  assert.match(confirms[0][1], /Rework budget: 2/);
  const task = f.states.get('x').swarm.tasks.find(t => t.id === 'failed');
  assert.equal(task.state, 'ready');
  assert.equal(task.rework.budget, 2);
  assert.equal(task.rework.used, 0);
  assert.equal(task.rework.decisionId.length > 0, true);
  assert.equal(task.attempts.length, 1, 'old failed attempt evidence is preserved');
  assert.equal(task.attempts[0].report, 'boom');
  assert.equal(task.decision, undefined);
  assert.deepEqual(changed, ['session']);

  f.ctx.ui.confirm = async () => false;
  await f.commands.get('swarm').handler('rework x cancel-me 3', f.ctx);
  const cancelled = JSON.parse(f.notices.at(-1)[0]);
  assert.equal(cancelled.cancelled, true);
  const cancelTask = f.states.get('x').swarm.tasks.find(t => t.id === 'cancel-me');
  assert.equal(cancelTask.state, 'failed');
  assert.equal(cancelTask.rework, undefined);
  await f.commands.get('swarm').handler('rework x failed 3', f.ctx);
  assert.match(f.notices.at(-1)[0], /not awaiting a rework decision/);
  assert.equal(f.states.get('x').swarm.tasks.find(t => t.id === 'failed').rework.budget, 2);
});


test('restored controls display ledger state and reject a session change during confirmation', async () => {
  for (const action of ['pause-dispatch', 'resume-dispatch', 'pause-supervision', 'resume-supervision', 'cancel']) {
    const f = fixture(); let sid = 'session'; let calls = 0;
    const snapshot = { objectId: 'restored', ownerEpoch: 7, generation: 4 };
    f.workflows.getLaunchService = () => ({
      inspect: () => snapshot, controlRef: () => 'restored-ref',
      control() { calls++; return { status: 'applied' }; },
    });
    f.ctx.sessionManager.getSessionId = () => sid;
    f.ctx.ui.confirm = async (title, message) => {
      assert.equal(title, `Workflow ${action}: restored`);
      assert.deepEqual(JSON.parse(message), snapshot);
      sid = 'changed'; return true;
    };
    await f.commands.get('workflow').handler(`${action} restored`, f.ctx);
    assert.match(f.notices.at(-1)[0], /Session changed during confirmation/);
    assert.equal(calls, 0);
  }
});

test('Pi validates nested arguments against the visible declarations before execution', async () => {
  const { validateToolArguments } = await import('@earendil-works/pi-ai');
  const f=fixture();
  const check=(name,args)=>validateToolArguments(f.tools.get(name), {type:'toolCall',id:'test',name,arguments:args});
  const valid={mode:'crew',object:'x',objective:'proof',tasks:[task('a')]};
  assert.deepEqual(check('run_start',valid),valid);
  assert.throws(()=>check('run_start',{...valid,tasks:[{id:'missing'}]}),/acceptance/);
  assert.throws(()=>check('run_update',{mode:'crew',object:'x',update:{generation:1,tasks:[],reason:'new',receipt:true}}),/unknown field/);
  assert.throws(()=>check('work_update',{mode:'crew',object:'x',generation:1,record:{accepted:true}}),/unknown field/);
  assert.throws(()=>check('plan_write',{patch:{path:'x',digest:'d',approvedDigest:'x'}}),/unknown field/);
  assert.throws(()=>check('goal_write',{object:'g',maxTurns:1,plans:[{path:'x',digest:'d',stop:'skip'}]}),/stop/);
});

test('explicit plan_show refocuses only a successfully resolved object, not listing or a stale ID', async () => {
  const f = fixture(), selected = [];
  f.states.set('x',base());
  f.workflows.focusObject = (sid, object) => selected.push([sid, object]);
  await call(f,'plan_show',{object:'x'});
  await call(f,'plan_list',{});
  f.workflows.projectOriginals = () => ({ items: [] });
  await assert.rejects(call(f,'plan_show',{object:'missing'}), /Plan not found; locate it with plan_list.project/);
  assert.deepEqual(selected, [[f.ctx.sessionManager.getSessionId(), 'x']]);
});

test('shared controls recheck both names, ownership, mode and Worker; allowed sibling stays available', async () => {
  for (const disabled of ['plan_pause','run_control']) {
    const f = fixture(); f.states.set('x',base()); f.removeActiveTool(disabled);
    await assert.rejects(call(f,'run_control',{action:'pause',object:'x'}), /unavailable/);
    assert(!f.preparation.recallTools().includes('run_control'));
    assert(!f.preparation.recallTools().includes('plan_pause'));
    if(disabled==='run_control') await assert.rejects(call(f,'plan_pause',{object:'x'}),/disabled/);
    assert.equal(JSON.parse(await toolText(call(f,'plan_show',{object:'x'}))).object,'x');
    assert.equal(f.states.get('x').generation,0);
  }
  const f = fixture(); f.states.set('x',base());
  f.modes.set('session',{mode:'corrupt',epoch:1});
  await assert.rejects(call(f,'plan_decide',{object:'x',action:'approve'}),/corrupt/);
  f.modes.set('session',{mode:'plan',epoch:2,selectedObject:'x'});
  await assert.rejects(call(f,'run_start',{mode:'crew',object:'x',objective:'test',tasks:[task('a')]}),/Plan Mode/);
  f.modes.clear(); f.workflows.getDynamicHost=()=>({isWorker:()=>true});
  for(const name of ['plan_pause','run_control']) await assert.rejects(call(f,name,{object:'x',...(name==='run_control'?{action:'pause'}:{})}),/Main session/);
  f.tools.get('plan_pause').sourceInfo.path='foreign';
  const declared = [...f.tools.values()];
  const before = f.loadoutCalls.getAllTools;
  const hidden = declared.flatMap(t => t.prepareLoadout?.({ declared })?.hiddenDeclarations ?? []);
  assert.equal(f.loadoutCalls.getAllTools - before, 1);
  assert(hidden.includes('run_control') && !hidden.includes('plan_resume') && !hidden.includes('plan_pause'));
  assert(!hidden.includes('goal_control') && hidden.includes('goal_pause'));
  await assert.rejects(call(f,'run_control',{object:'x',action:'pause'}),/ambiguous/);
});

test('shared graph start/notes/closure preserve actual usage, responsibilities and checks',async()=>{
  for(const mode of ['crew','swarm']) {
    const f=fixture();f.states.set('x',base());const {canonicalClaimPath}=await import('../src/forge/ledger.ts');f.workflows.trustedCheckRoot=()=>canonicalClaimPath(process.cwd());
    await call(f,'run_start',{mode,object:'x',objective:'proof',tasks:[task('a')]});
    const state=f.states.get('x');state.goal={turnsUsed:27,maxTurns:60};
    const before=structuredClone(state);
    const notes={mode,object:'x',generation:state.generation,record:{stopPoint:'pending'}};
    for(const field of ['receipt','stopped','accepted','turnsUsed','approvedDigest'])
      await assert.rejects(call(f,'work_update',{...notes,record:{...notes.record,[field]:0}}),/Invalid/);
    assert.deepEqual(f.states.get('x'),before);
    assert.equal(JSON.parse(await toolText(call(f,'work_update',notes))).dispatched,false);
    const after=f.states.get('x');assert.equal(after.goal.turnsUsed,27);assert.deepEqual(after.swarm,before.swarm);
    await assert.rejects(call(f,'run_verify',{mode,object:'x'}),/unfinished/);
  }
});

test('plan_list defaults to session and forwards only a project query; plan_write patch does not enter a mode', async () => {
  const f = fixture(), calls=[];
  f.workflows.projectFileAction=(_sid, args)=>{ calls.push(args); return {dispatched:false}; };
  assert.deepEqual(JSON.parse((await call(f,'plan_list',{})).content[0].text),[]);
  assert.deepEqual(calls,[]);
  await call(f,'plan_list',{project:{search:'same',offset:20}});
  await call(f,'plan_write',{patch:{path:'example',digest:'abc',stopPoint:'note'}});
  assert.deepEqual(calls,['query {"search":"same","offset":20}','patch {"path":"example","digest":"abc","stopPoint":"note"}']);
  assert.equal(f.states.size,0);
});

function visible(f) {
  const declared = [...f.tools.values()];
  const hidden = new Set(declared.flatMap(t => t.prepareLoadout?.({declared})?.hiddenDeclarations ?? []));
  return declared.filter(t => !hidden.has(t.name));
}

test('ordinary declarations omit managed-only operations until requested without enabling a tool', async () => {
  const f=fixture();
  const ordinary=visible(f);
  assert.deepEqual(ordinary.map(t=>t.name).sort(), [...additions, 'goal_complete','goal_control','run_control','plan_mode',...WORKFLOW_TOOL_GROUPS.dynamic].sort());
  const bytes=tools=>Buffer.byteLength(JSON.stringify(tools.map(({name,description,parameters})=>({name,description,parameters}))));
  const previous=['plan_write','plan_help','plan_show','plan_list','plan_handoff','plan_tick','plan_close','plan_mode','plan_decide',
    'goal_write','goal_approve','goal_check','goal_attach','goal_detach','goal_control','goal_complete','run_control','run_start','run_update','work_update','run_verify',
    'swarm_status','swarm_update',...WORKFLOW_TOOL_GROUPS.dynamic];
  assert.equal(previous.length,28);
  console.log('ordinary workflow declaration bytes',bytes(ordinary),'vs old projection on current schemas',bytes(previous.map(n=>f.tools.get(n))));
  assert(bytes(ordinary)<bytes(previous.map(n=>f.tools.get(n))));
  f.removeActiveTool('plan_close');
  const before=f.preparation.recallTools();
  const result=await toolText(call(f,'run_control',{action:'managed'}));
  assert.doesNotMatch(result,/plan_close/);
  assert.deepEqual(f.preparation.recallTools(),before);
  for(const name of ['plan_decide','plan_tick','run_start','run_update','work_update','run_verify','swarm_status','swarm_update','plan_write','goal_write','plan_handoff']) {
    assert.match(result,new RegExp(name)); assert(visible(f).some(t=>t.name===name));
  }
  assert.equal(f.states.size,0);
});

test('Goal operations preserve trusted decisions, old result shapes and independent control grants',async()=>{
  const f=fixture(); const object='x';
  assert.deepEqual(await call(f,'plan_mode',{action:'help'}),await call(f,'plan_help',{}));
  await call(f,'goal_write',{object,...proposal,maxTurns:5});
  f.ctx.ui.confirm=async()=>false;
  await call(f,'goal_start',{object}); assert(!f.states.get(object).goal.authorization);
  f.ctx.ui.confirm=async()=>true;
  await call(f,'goal_start',{object}); assert(f.states.get(object).goal.authorization);
  assert.deepEqual(await call(f,'goal_status',{object}),await call(f,'goal_check',{object}));
  f.removeActiveTool('goal_attach');
  await assert.rejects(call(f,'goal_control',{object,action:'attach',...proposal,maxTurns:1}),/goal_attach unavailable/);
  await call(f,'goal_control',{object,action:'pause'});
  assert(f.states.get(object).goal.supervisionPaused); assert(!f.states.get(object).paused);
  for (const [old,name,args] of [['goal_write','goal_start',{object,draft:{path:'x',digest:'d'}}],['plan_write','workflow_create',{kind:'plan'}],['plan_list','workflow_list',{}],['plan_show','workflow_show',{object}]]) {
    f.removeActiveTool(old); await assert.rejects(call(f,name,args),new RegExp(old+' unavailable'));
  }
});

// One row per pre-consolidation entry. Validate with Pi before invoking the real
// registered handler, including old-only defaults and the Worker boundary.
test('47 legacy entrypoints retain their arguments, results, grants and destinations',async()=>{
  const {validateToolArguments}=await import('@earendil-works/pi-ai');
  const {canonicalClaimPath}=await import('../src/forge/ledger.ts');
  const x={object:'x'}, plan={goal:'proof',context:'c',approach:'a',tasks:['t'],risks:'r',acceptance:['done'],checks:proposal.checks};
  const graph={...x,objective:'proof',tasks:[task('a')]};
  const rows=[
    ['plan_write',{...x,plan},'workflow_create',/proof/],['plan_help',{},'plan_mode',/Plan Mode/],
    ['plan_list',{},'workflow_list',/"object": "x"/],['plan_show',x,'workflow_show',/"object": "x"/],
    ['plan_handoff',{...x,targetSession:'other'},'workflow_show',/not-transferred/],
    ...['new','enter','edit'].map(a=>['plan_'+a,a==='new'?{object:'new'}:x,'plan_mode',/cancelled/]),
    ['plan_exit',{},'plan_mode',/Already normal/],
    ...['approve','approve_run','run','reopen','discard'].map(a=>['plan_'+a,x,'plan_decide',/cancelled/]),
    ...['pause','resume','stop'].map(a=>['plan_'+a,x,'run_control',/cancelled/]),
    ['plan_tick',{...x,task:1,evidence:'proof'},'plan_tick',/progress/],['plan_close',{...x,evidence:[]},'plan_close',/settlement/],
    ['goal_write',{...x,...proposal,maxTurns:5},'workflow_create',/draft saved only/],
    ['goal_approve',x,'goal_start',/cancelled/],['goal_check',x,'goal_status',/supervision/],
    ...['pause','resume','discard','detach'].map(a=>['goal_'+a,x,'goal_control',/cancelled/]),
    ['goal_attach',{...x,...proposal,maxTurns:5},'goal_control',/cancelled/],['goal_complete',x,'goal_complete',/completion/],
    ...['crew','swarm'].flatMap(mode=>[[mode+'_begin',graph,'run_start',/cancelled/],[mode+'_close',x,'run_verify',/unfinished/,true]]),
    ['swarm_status',x,'swarm_status',/ready/],['swarm_update',x,'swarm_update',/No active swarm/,true],
    ['dynamic_prepare',{draft:'{}'},'dynamic_prepare',/Trusted main session/,true],
    ['dynamic_eval',{draft:'{}'},'dynamic_eval',/Trusted main session/,true],
    ['dynamic_status',{},'dynamic_status',/Trusted main session/,true],
    ['dynamic_template',{request:'list'},'dynamic_template',/Trusted main session/,true],
    ['dynamic_respond',{action:'answer',runId:'x',requestId:'q',value:'v'},'dynamic_respond',/Trusted main session/,true],
    ['plan_mode',{...x,action:'edit'},'plan_mode',/cancelled/],['plan_decide',{...x,action:'approve'},'plan_decide',/cancelled/],
    ['run_control',{...x,action:'pause'},'run_control',/cancelled/],['goal_control',{...x,action:'pause'},'goal_control',/cancelled/],
    ['run_start',{...graph,mode:'crew'},'run_start',/cancelled/],['run_verify',{...x,mode:'crew'},'run_verify',/unfinished/,true],
    ['run_update',{...x,mode:'crew',update:{generation:0,reason:'adjust',tasks:[]}},'run_update',/authorized main session/,true],
    ['work_update',{...x,mode:'crew',generation:0,record:{stopPoint:'hold'}},'work_update',/mode|generation|matching|execution/i,true],
  ];
  assert.equal(new Set(rows.map(([name])=>name)).size,47);
  const old=Object.values(WORKFLOW_TOOL_GROUPS).flat();
  for(const [name,input,destination,expected,rejected] of rows){
    const f=fixture({defaultTools:old.includes(name)?[name]:[...old,name]});
    assert(f.tools.has(destination),name);
    f.ctx.ui.confirm=async()=>false;
    f.workflows.getLaunchService=()=>undefined;
    f.workflows.trustedCheckRoot=()=>canonicalClaimPath(process.cwd());
    f.workflows.fileReceipts=()=>[{path:'proof'}];
    f.workflows.tick=(_sid,object,task,evidence)=>({progress:{object,task,evidence}});
    f.workflows.accept=(_sid,object,evidence)=>({settlement:{object,evidence}});
    f.workflows.requestGoalCompletion=(_sid,object)=>({completion:object});
    const state=base();
    if(name.startsWith('plan_') || name==='run_control') state.plan=renderPlan(plan,'2026-01-01');
    if(name==='plan_run') state.plan=transitionStatus(state.plan,'approved');
    if(name.startsWith('goal_') && name!=='goal_attach')state.goal={...proposal,maxTurns:5,turnsUsed:0,elapsedMinutes:0,noProgress:0};
    if(name!=='goal_write' && name!=='plan_write') f.states.set('x',state);
    if(name==='plan_run')state.approvedDigest=f.workflows.decisionDigest('session','x');
    if(name==='plan_handoff') f.modes.set('session',{mode:'plan',epoch:1,selectedObject:'x'});
    const args=validateToolArguments(f.tools.get(name),{type:'toolCall',id:'legacy',name,arguments:input});
    assert.deepEqual(args,input,name);
    f.workflows.getDynamicHost=()=>({isWorker:()=>true});
    await assert.rejects(call(f,name,args),/Main session required/,name);
    f.workflows.getDynamicHost=()=>undefined;
    if(rejected)await assert.rejects(call(f,name,args),expected,name);
    else assert.match(await toolText(call(f,name,args)),expected,name);
  }
});

test('session_search follows both directions of workflow revocation without hiding unrelated history',async()=>{
  const {searchSession}=await import('../src/forge/session-search.ts');
  for(const [name,revoked] of [['workflow_show','plan_show'],['plan_show','workflow_show'],['workflow_list','plan_list'],['plan_list','workflow_list'],
    ['workflow_update','goal_write'],['workflow_archive','plan_write'],['workflow_create','goal_write'],['plan_write','workflow_update'],['goal_start','goal_write']]) {
    const f=fixture();
    const history={getBranch:()=>[name,'dynamic_status'].map(toolName=>({type:'message',id:toolName,message:{role:'toolResult',toolName,content:[{type:'text',text:'detail'}]}}))};
    const search=async()=> (await searchSession({query:'detail'},history,{allowedTools:f.preparation.recallTools()})).items.map(item=>item.toolName);
    assert.deepEqual(await search(),[name,'dynamic_status']);
    f.removeActiveTool(revoked);
    assert.deepEqual(await search(),['dynamic_status'],`${name} after revoking ${revoked}`);
  }
  for(const name of ['plan_show','workflow_show'])assert(fixture({defaultTools:[name]}).preparation.recallTools().includes(name));
});
