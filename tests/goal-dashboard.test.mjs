import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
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
const { percentageOf, renderGoalDashboard, goalPresentation, Box, fit } = await import('../src/forge/workflows/goal-dashboard.ts');
const { goalDigest, markGoalLive } = await import('../src/forge/workflows/workflow-state.ts');
const { visibleWidth } = await import('@earendil-works/pi-tui');
const { registerWorkflows } = await import('../src/forge/workflows/index.ts');
const { registerWorkflowCommands } = await import('../src/forge/workflows/commands.ts');

// Adapted from pi-goal-x 0.36.4 tests/goal-dashboard-model.test.ts: budget percentages.
test('budget percentage handles zero and clamps', () => {
  assert.equal(percentageOf(18200, 50000), 36);
  assert.equal(percentageOf(0, 0), 0);
  assert.equal(percentageOf(12, 10), 100);
  assert.equal(percentageOf(-1, 10), 0);
});

// Adapted from pi-goal-x tests/dashboard-box.test.ts, box widths and truncation.
test('box respects column width and truncates', () => {
  for (const width of [24, 60]) {
    const box = new Box(width);
    for (const row of [box.header('title '.repeat(30)), box.line('内容 '.repeat(30)), box.footer()]) assert.equal(visibleWidth(row), width);
  }
  assert.equal(fit('short', 10), 'short');
  assert.equal(visibleWidth(fit('a longer string than that', 10)), 10);
});

test('supervision status reflects queue, active time, checks and blockers', () => {
  const goal = { id:'goal-x', binding:{provider:'test',modelId:'test',source:'explicit'}, maxMinutes:60, elapsedMinutes:10, maxTurns:10, turnsUsed:2, noProgress:0, description:'ship', checks:[{kind:'contains',file:'x',text:'y'}], startedAt:1 };
  goal.authorization = goalDigest(goal);
  const state = { session:'s', object:'x', generation:0, mode:'solo', paused:false, stopped:false, consumed:[], goal };
  assert.equal(goalPresentation(state, 120000).status, 'queued');
  goal.activeSince = 60000;
  assert.equal(goalPresentation(state, 120000).status, 'blocked: supervision unverified');
  goal.activity = { wakeId:'dashboard-test', turns:[] };
  markGoalLive('dashboard-test', true);
  try {
  assert.deepEqual(goalPresentation(state, 120000), { status:'active', elapsed:11 });
  goal.completionRequested = true; assert.equal(goalPresentation(state, 120000).status, 'pending checks');
  delete goal.completionRequested;
  goal.elapsedMinutes = 59; assert.equal(goalPresentation(state, 120000).status, 'blocked: time budget');
  goal.elapsedMinutes = 10; goal.turnsUsed = 10; assert.equal(goalPresentation(state, 120000).status, 'blocked: turn budget');
  goal.turnsUsed = 2; goal.noProgress = 2; assert.equal(goalPresentation(state, 120000).status, 'blocked: no progress');
  goal.noProgress = 0; state.paused = true; assert.equal(goalPresentation(state, 120000).status, 'paused');
  } finally { markGoalLive('dashboard-test', false); }
});

test('goal dashboard projects session state without mutation or dispatch', async () => {
  const commands = new Map();
  const pi = { registerCommand(name, value) { commands.set(name, value); }, registerTool() {}, on() {} };
  const workflows = registerWorkflows(pi);
  workflows.bind({ session:'s', object:'first', generation:0, mode:'solo', paused:true, stopped:false, consumed:[], goal:{ maxMinutes:60, elapsedMinutes:15, maxTurns:10, turnsUsed:2, noProgress:1, description:'ship', completionFailures:['missing proof'] } });
  workflows.bind({ session:'other', object:'private', generation:0, mode:'solo', paused:false, stopped:false, consumed:[], goal:{ maxMinutes:60, elapsedMinutes:0, maxTurns:10, turnsUsed:0, noProgress:0 } });
  const before = workflows.snapshot('s');
  const notifications = [];
  const ctx = { sessionManager:{ getSessionId:() => 's' }, ui:{ notify:(text, type) => notifications.push([text, type]) } };
  registerWorkflowCommands(pi, workflows);
  await commands.get('goal').handler('', ctx);
  assert.match(notifications[0][0], /Goal ─ first/);
  assert.match(notifications[0][0], /Status: unapproved/);
  assert.match(notifications[0][0], /Turns: 2 \/ 10 · 20%/);
  assert.match(notifications[0][0], /Check failed: missing proof/);
  assert.doesNotMatch(notifications[0][0], /private/);
  assert.deepEqual(workflows.snapshot('s'), before);
  assert.equal(renderGoalDashboard([]), 'Goals\nNo goals in this session.');
});
