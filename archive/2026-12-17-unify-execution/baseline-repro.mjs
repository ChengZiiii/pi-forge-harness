import { ForgeLedger, canonicalClaimPath } from '../../dist/forge/ledger.js';
import { resolveOrchestrationMode } from '../../dist/orchestration-dispatch.js';
import { registerWorkflows, digestPlan, goalDigest } from '../../dist/forge/workflows/index.js';
import { parsePlan, renderPlan, transitionStatus } from '../../dist/forge/workflows/plan-file.js';
import { AgentManager } from '../../dist/agent-manager.js';
const out = {}, cwd = canonicalClaimPath(process.cwd());
out.A01 = {
  auto_review_plan: resolveOrchestrationMode({ mode: 'auto', prompt: 'review plan for module', description: 'x', subagentType: 'general-purpose' }).kind,
  crew: resolveOrchestrationMode({ mode: 'crew', prompt: 'do work', description: 'x', subagentType: 'general-purpose' }).kind,
  swarm: resolveOrchestrationMode({ mode: 'swarm', prompt: 'do work', description: 'x', subagentType: 'general-purpose' }).kind,
};
{
  const ledger = new ForgeLedger(':memory:'), runId = 'run-a02';
  ledger.createRun({ runId, project: cwd, parentSession: 'sess-a02' });
  const gen = ledger.acquireControl(runId, 'owner-a02'), manager = new AgentManager();
  manager.setPersistence(ledger, runId, gen); manager.enableDispatch();
  const pi = { events: { emit() {} } }, ctx = { cwd, sessionManager: { getSessionId: () => 'sess-a02' } };
  let started = 0; manager.startAgent = async () => { started++; return new Promise(() => {}); };
  const trySpawn = (d) => { try { manager.spawn(pi, ctx, 'general-purpose', d, { description: d, isBackground: true }); return 'ok'; } catch (e) { return String(e.message); } };
  out.A02 = { first: trySpawn('one'), second: trySpawn('two'), started };
}
const handlers = {}, pi = { on(n, f) { handlers[n] = f; }, registerCommand() {}, registerTool() {} };
const wf = registerWorkflows(pi, { verifyDecision: () => true, now: () => 1000 });
const newPlan = renderPlan({ goal: 'g', context: 'c', approach: 'a', tasks: ['t1'], risks: 'r', acceptance: ['ok'] }, new Date(0).toISOString());
const swarm = (obj) => ({ version: 1, runId: obj, owner: 'x', objective: 'o', revision: 1, seats: 2, state: 'active', tasks: [{ id: 'a', description: 'd', dependencies: [], claims: [], acceptance: ['ok'], state: 'ready', attempts: [] }], ownedChildren: [] });
wf.bind({ session: 's1', object: 'planA', generation: 0, plan: newPlan, mode: 'solo', paused: false, stopped: false, consumed: [] });
const p01 = await handlers.tool_call({ toolName: 'Agent', toolCallId: 't' }, { sessionManager: { getSessionId: () => 's1' } });
out.P01 = { AgentBlocked: p01?.block === true };
// F03
wf.bind({ session: 's2', object: 'p2', generation: 0, plan: newPlan, mode: 'solo', paused: false, stopped: false, consumed: [] });
let st = wf.getState('s2', 'p2');
st.plan = transitionStatus(st.plan, 'approved', new Date(0).toISOString()); st.approvedDigest = digestPlan(st.plan); st.swarm = swarm('p2');
st = wf.replace(st, st.generation);
out.F03 = { readyBefore: wf.dispatch('s2', 'p2').length };
wf.tick('s2', 'p2', 1);
const accepted = await wf.accept('s2', 'p2', [{ criterion: 'ok', pass: true, evidence: 'done' }]);
out.F03 = { ...out.F03, failures: accepted.failures, planStatus: parsePlan(wf.getState('s2', 'p2').plan).status, accepted, dispatchAfter: wf.dispatch('s2', 'p2').length };
// G01
for (const [session, obj] of [['g1', 'first'], ['g1', 'second']]) {
  const gplan = renderPlan({ goal: obj, context: 'c', approach: 'a', tasks: ['t'], risks: 'r', acceptance: ['ok'] }, new Date(0).toISOString());
  wf.bind({ session, object: obj, generation: 0, plan: gplan, mode: 'solo', paused: false, stopped: false, consumed: [] });
  let gs = wf.getState(session, obj);
  gs.plan = transitionStatus(gs.plan, 'approved', new Date(0).toISOString()); gs.approvedDigest = digestPlan(gs.plan);
  const goal = { maxMinutes: 4320, maxTurns: 5, elapsedMinutes: 0, turnsUsed: 0, noProgress: 0, description: obj, checks: [{ kind: 'contains', file: 'proof.txt', text: 'x' }], startedAt: 1 };
  goal.authorization = goalDigest(goal); gs.goal = goal; gs.swarm = swarm(obj);
  wf.replace(gs, gs.generation);
}
out.G01 = { firstDispatch: wf.dispatch('g1', 'first').length, secondDispatch: wf.dispatch('g1', 'second').length };


// G02: progress accounting only recognizes write/edit/plan_tick
for (let i = 1; i <= 2; i++) {
  handlers.turn_end({ messageEntryId: `turn-${i}`, toolResults: [{ toolName: 'get_subagent_result', isError: false }] }, { sessionManager: { getSessionId: () => 'g1' } });
  handlers.agent_settled({ aborted: false }, { sessionManager: { getSessionId: () => 'g1' } });
  out[`G02_turn${i}`] = wf.getState('g1', 'first').goal.noProgress;
}

// F02: completed + not_executed with pre-existing file content is accepted
{
  const os = await import('node:os'); const fsm = await import('node:fs'); const pathm = await import('node:path');
  const { WorkflowReconciler } = await import('../../dist/forge/reconcile.js');
  const { ForgeLedger: FL, runIdFor } = await import('../../dist/forge/ledger.js');
  const project = fsm.mkdtempSync(pathm.join(os.tmpdir(), 'forge-f02-'));
  fsm.writeFileSync(pathm.join(project, 'proof.txt'), 'hello');
  const projectKey = canonicalClaimPath(project), session = 's-f02', runId = runIdFor(projectKey, session);
  const ledger = new FL(':memory:'); ledger.createRun({ runId, project: projectKey, parentSession: session });
  const gen = ledger.acquireControl(runId, 'owner-f02');
  const h2 = {}, pi2 = { on(n, f) { h2[n] = f; }, registerCommand() {}, registerTool() {} };
  const w2 = registerWorkflows(pi2, { verifyDecision: () => true, verifySnapshot: () => true }); w2.attach(ledger, runId, gen, session);
  const object = 'o', taskId = 't1', callId = 'dispatch-f02';
  const sw = { version: 1, runId: object, owner: session, objective: 'o', revision: 1, seats: 1, state: 'active',
    tasks: [{ id: taskId, description: 'd', dependencies: [], claims: [{ path: projectKey, mode: 'read' }], acceptance: ['ok'], checks: [{ kind: 'contains', file: 'proof.txt', text: 'hello' }], state: 'reserved', attempts: [{ number: 1, callId, agent: 'Explore', status: 'reserved', checks: [{ kind: 'contains', file: 'proof.txt', text: 'hello' }] }] }], ownedChildren: [] };
  w2.bind({ session, object, generation: 0, mode: 'swarm', paused: false, stopped: false, consumed: [], swarm: sw });
  ledger.reserve({ runId, taskId: JSON.stringify([object, taskId]), attempt: 1, dispatchId: callId, generation: gen }, [{ path: projectKey, mode: 'read' }]);
  ledger.bind(callId, gen, 'child-f02'); ledger.start(callId, gen);
  ledger.recordResult(callId, gen, 'child-f02', callId, JSON.stringify({ status: 'completed', outcome: 'not_executed', reason: 'Agent completed without producing output or executing any tools.', result: '' }));
  ledger.confirmStopped(callId, 'fixture stopped');
  const manager = { getRecord: () => undefined };
  const rec = new WorkflowReconciler(pi2, manager, w2, ledger, runId, gen, session, { cwd: project });
  rec.reconcile();
  out.F02 = { workflowTaskState: w2.getState(session, object).swarm.tasks[0].state, ledgerAccepted: ledger.getAttempt(callId).accepted };
  fsm.rmSync(project, { recursive: true, force: true });
}


// R01: startup order — reconcile before enableDispatch fails ready tasks
{
  const { WorkflowReconciler } = await import('../../dist/forge/reconcile.js');
  const { ForgeLedger: FL, runIdFor } = await import('../../dist/forge/ledger.js');
  const session = 's-r01', runId = runIdFor(cwd, session);
  const ledger = new FL(':memory:'); ledger.createRun({ runId, project: cwd, parentSession: session });
  const gen = ledger.acquireControl(runId, 'owner-r01');
  const h3 = {}, pi3 = { on(n, f) { h3[n] = f; }, registerCommand() {}, registerTool() {} };
  const w3 = registerWorkflows(pi3, { verifyDecision: () => true, verifySnapshot: () => true }); w3.attach(ledger, runId, gen, session);
  const plan = transitionStatus(newPlan, 'approved', new Date(0).toISOString());
  const swR01 = swarm('o'); swR01.tasks[0].claims = [{ path: cwd, mode: 'read' }];
  w3.bind({ session, object: 'o', generation: 0, plan, approvedDigest: digestPlan(plan), mode: 'swarm', paused: false, stopped: false, consumed: [], swarm: swR01 });
  const manager3 = new AgentManager(); manager3.setPersistence(ledger, runId, gen); manager3.stopDispatch();
  const rec = new WorkflowReconciler(pi3, manager3, w3, ledger, runId, gen, session, { cwd, sessionManager: { getSessionId: () => session } });
  rec.reconcile();
  out.R01 = { taskState: w3.getState(session, 'o').swarm.tasks[0].state, report: w3.getState(session, 'o').swarm.tasks[0].attempts[0]?.report };
}
// R02: history acceptance after a controller generation change
{
  const { WorkflowReconciler } = await import('../../dist/forge/reconcile.js');
  const { ForgeLedger: FL, runIdFor } = await import('../../dist/forge/ledger.js');
  const session = 's-r02', runId = runIdFor(cwd, session);
  const ledger = new FL(':memory:'); ledger.createRun({ runId, project: cwd, parentSession: session });
  const gen = ledger.acquireControl(runId, 'owner-r02');
  const h4 = {}, pi4 = { on(n, f) { h4[n] = f; }, registerCommand() {}, registerTool() {} };
  const w4 = registerWorkflows(pi4, { verifyDecision: () => true, verifySnapshot: () => true }); w4.attach(ledger, runId, gen, session);
  const object = 'o', taskId = 'a', callId = 'dispatch-r02';
  const sw = { ...swarm(object), tasks: [{ id: taskId, description: 'd', dependencies: [], claims: [], acceptance: ['ok'], state: 'reported', attempts: [{ number: 1, callId, agent: 'Explore', status: 'reported', report: 'done' }] }] };
  w4.bind({ session, object, generation: 0, mode: 'swarm', paused: false, stopped: false, consumed: [], swarm: sw });
  ledger.reserve({ runId, taskId: JSON.stringify([object, taskId]), attempt: 1, dispatchId: callId, generation: gen }, [{ path: cwd, mode: 'read' }]);
  ledger.bind(callId, gen, 'child-r02'); ledger.start(callId, gen);
  ledger.recordResult(callId, gen, 'child-r02', callId, JSON.stringify({ status: 'completed', outcome: 'executed', result: 'done' }));
  ledger.confirmStopped(callId, 'fixture stopped');
  ledger.releaseControl(runId, 'owner-r02', gen);
  const gen2 = ledger.acquireControl(runId, 'owner-new'); w4.attach(ledger, runId, gen2, session);
  const rec = new WorkflowReconciler(pi4, { getRecord: () => undefined }, w4, ledger, runId, gen2, session, { cwd });
  try { rec.accept(session, object, taskId, ['independent evidence']); out.R02 = 'accepted'; } catch (e) { out.R02 = String(e.message); }
}


console.log(JSON.stringify(out, null, 2));
