import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, unlinkSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ForgeLedger, canonicalClaimPath } from '../src/forge/ledger.ts';
import { missingBindings, portableWorkflowState, portableDynamic, portableProjectDefinition, listProjectWorkflowFiles, saveProjectWorkflowFile } from '../src/forge/workflows/project-workflow-files.ts';
import { renderPlan } from '../src/forge/workflows/plan-file.ts';
import { workflowPath } from '../src/forge/workflows/workflow-files.ts';

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'forge-portable-'));
  const ledger = new ForgeLedger(path.join(root, 'test.sqlite'));
  ledger.attachFiles('test', () => canonicalClaimPath(root));
  t.after(() => { ledger.close(); rmSync(root, { recursive: true, force: true }); });
  return { root, ledger };
}
const plan = { goal: '中文:标题?', context: 'brief.md', approach: 'review', risks: 'none', tasks: ['检查'], acceptance: ['完成'] };
test('portable7 migrates old ledger data by project without changing runs or ignore rules', t => {
  const { root, ledger } = fixture(t), other = fixture(t);
  const legacy = new ForgeLedger(path.join(root, 'legacy.sqlite'));
  const projects = [root, other.root].map(canonicalClaimPath);
  for (const [i, project] of projects.entries()) {
    const run = `old-${i}`;
    legacy.createRun({ runId: run, project, parentSession: 's' });
    const gen = legacy.acquireControl(run, 'owner');
    legacy.workflowBind(run, gen, 's', 'object', JSON.stringify({ object: 'object', plan: renderPlan({ ...plan, goal: `project-${i}` }, '2026-12-26') }));
  }
  const before = legacy.workflowSnapshot('old-0', 1, 's');
  const ignore = path.join(root, '.gitignore');
  writeFileSync(ignore, 'private/\n');
  const preview = legacy.exportProjectDefinitions(root).preview;
  assert.equal(preview.length, 1);
  assert.equal(preview[0].status, 'new');
  assert.equal(legacy.listProjectWorkflowFiles(root).length, 0);
  legacy.attachFiles('old-0', () => projects[0]);
  assert.ok(legacy.exportProjectDefinitions(root, true).exported.every(x => !x.error));
  assert.equal(legacy.listProjectWorkflowFiles(root)[0].item.definition.goal, 'project-0');
  assert.equal(legacy.listProjectWorkflowFiles(other.root).length, 0);
  assert.equal(legacy.exportProjectDefinitions(other.root).preview.length, 1);
  assert.equal(readFileSync(ignore, 'utf8'), 'private/\n');
  assert.deepEqual(legacy.workflowSnapshot('old-0', 1, 's'), before);
  legacy.close();
});

test('portable7 five kinds retain paths and expose progress and missing bindings after reopening', t => {
  const { root, ledger } = fixture(t), moved = fixture(t);
  const state = { object: 'p', plan: renderPlan(plan, '2026-12-26'), goal: { id: 'g', description: 'goal', completed: false } };
  const items = [...portableWorkflowState(state),
    ...['crew', 'swarm'].map(mode => portableProjectDefinition(mode, 1, { proposal: { mode, objective: mode, tasks: [{ id: 't', agent: 'worker', description: 'work', dependencies: [], acceptance: [] }] } })),
    portableDynamic('d', '1', { v: 1, body: [] }, { roles: ['reviewer'] })];
  assert.deepEqual(items.map(x => x.kind).sort(), ['crew', 'dynamic', 'goal', 'plan', 'swarm']);
  for (const item of items) {
    const first = ledger.saveWorkflowFiles(root, [item])[0];
    assert.ok(!first.error, first.error);
    const updated = { ...item, revision: typeof item.revision === 'number' ? item.revision + 1 : '2', progress: ['verified'], pending: ['unresolved'] };
    const second = ledger.saveWorkflowFiles(root, [updated])[0];
    assert.ok(!second.error, second.error);
    assert.equal(second.path, first.path);
    const text = readFileSync(path.join(root, second.path), 'utf8');
    assert.match(text, /verified/);
    assert.match(text, /unresolved/);
    assert.ok(missingBindings(updated).length);
  }
  cpSync(path.join(root, '.pi'), path.join(moved.root, '.pi'), { recursive: true });
  assert.equal(moved.ledger.listProjectWorkflowFiles(moved.root).filter(x => x.item).length, 5);
  assert.ok(missingBindings(items.find(x => x.kind === 'dynamic')).some(x => x.includes('reviewer')));
});

test('portable7 occupied project path reports failure without overwriting', t => {
  const { root, ledger } = fixture(t);
  const blocker = path.join(root, '.pi');
  writeFileSync(blocker, 'occupied');
  const [item] = portableWorkflowState({ object: 'blocked', plan: renderPlan(plan, '2026-12-26') });
  const [receipt] = ledger.saveWorkflowFiles(root, [item]);
  assert.ok(receipt.error);
  assert.equal(readFileSync(blocker, 'utf8'), 'occupied');
});

test('stable Windows-safe names; external edits, removal and damaged siblings are not overwritten', t => {
  const { root, ledger } = fixture(t);
  assert.deepEqual(listProjectWorkflowFiles(root), []);
  assert.equal(existsSync(path.join(root, '.pi')), false);
  const [one, goal] = portableWorkflowState({ object: 'A', plan: renderPlan(plan, '2026-12-26'), goal: { id: 'g', description: '中文', authorization: 'private' } });
  const items = [one, goal, { ...one, id: 'a' }, ...['crew', 'swarm'].map(mode => portableProjectDefinition('A', 1, { proposal: { mode, objective: plan.goal, tasks: [] } }))];
  assert.ok(ledger.projectWorkflowPreview(root, items).every(x => x.status === 'new'));
  assert.equal(existsSync(path.join(root, '.pi')), false);
  const files = ledger.saveWorkflowFiles(root, items);
  assert.ok(files.every(x => !x.error), JSON.stringify(files));
  assert.equal(new Set(files.map(x => x.path.toLowerCase())).size, 5);
  assert.doesNotMatch(JSON.stringify(listProjectWorkflowFiles(root)), /private/);
  const updated = ledger.saveWorkflowFiles(root, [{ ...one, revision: 2, title: 'new' }])[0];
  assert.equal(updated.path, files[0].path);
  const file = path.join(root, updated.path);
  const original = readFileSync(file, 'utf8');
  writeFileSync(file, original + 'external');
  assert.ok(ledger.saveWorkflowFiles(root, [one])[0].error);
  assert.equal(readFileSync(file, 'utf8'), original + 'external');
  unlinkSync(file);
  assert.ok(ledger.saveWorkflowFiles(root, [one])[0].error);
  assert.equal(existsSync(file), false);
  assert.throws(() => workflowPath(root, '../file'));
  assert.throws(() => workflowPath(root, '.pi/..\\file'));
  assert.throws(() => workflowPath(root, '.PI/forge/file'));
});
test('gap6 overlapping saves reject the competing revision and isolate a damaged sibling', t => {
  const { root, ledger } = fixture(t), index = ledger.workflowFileIndex(root);
  const [item] = portableWorkflowState({ object: 'A', revision: 1, plan: renderPlan(plan, '2026-12-26') });
  const sibling = saveProjectWorkflowFile(root, { ...item, id: 'B' }, index);
  const damaged = path.join(root, sibling.path);
  writeFileSync(damaged, '---\ntruncated');
  const saved = saveProjectWorkflowFile(root, item, {
    get: (...args) => index.get(...args),
    put(...args) {
      assert.throws(() => saveProjectWorkflowFile(root, { ...item, revision: 2 }, index), /already in progress/);
      index.put(...args);
    },
  });
  const listed = listProjectWorkflowFiles(root);
  assert.equal(listed.length, 2);
  assert.ok(listed.find(x => x.path === sibling.path)?.error);
  assert.equal(listed.find(x => x.path === saved.path)?.item.revision, 1);
  assert.equal(saveProjectWorkflowFile(root, { ...item, revision: 2 }, index).path, saved.path);
  assert.equal(readFileSync(damaged, 'utf8'), '---\ntruncated');
});

test('file-first interruption recovers the index and summary without dispatch or template answers', t => {
  const { root, ledger } = fixture(t), moved = fixture(t);
  const file = portableDynamic('检查', 'v1', { v: 1, body: [] }, { inputs: { input: { type: 'string', value: 'private' } } });
  assert.throws(() => saveProjectWorkflowFile(root, file, { get() {}, put() { throw new Error('index fault'); } }), /index fault/);
  const saved = ledger.saveWorkflowFiles(root, [file])[0];
  assert.ok(!saved.error, saved.error);
  const summary = path.join(root, saved.path.replace('.json', '.md'));
  unlinkSync(summary);
  assert.ok(!ledger.saveWorkflowFiles(root, [file])[0].error);
  assert.ok(existsSync(summary));
  writeFileSync(summary, 'user summary');
  assert.ok(ledger.saveWorkflowFiles(root, [file])[0].error);
  assert.equal(readFileSync(summary, 'utf8'), 'user summary');
  cpSync(path.join(root, '.pi'), path.join(moved.root, '.pi'), { recursive: true });
  const entries = moved.ledger.listProjectWorkflowFiles(moved.root);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].item.id, '检查');
  assert.doesNotMatch(JSON.stringify(entries), /private/);
});


test('same name in independent sessions saves independently and exports idempotently', t => {
  const { root, ledger } = fixture(t), project = canonicalClaimPath(root);
  for (const [run, session, goal] of [['run-a', 'a', 'first'], ['run-b', 'b', 'second']]) {
    ledger.createRun({ runId: run, project, parentSession: session });
    const generation = ledger.acquireControl(run, `owner-${session}`);
    ledger.attachFiles(run, () => project);
    ledger.workflowBind(run, generation, session, 'same', JSON.stringify({ session, object: 'same', plan: renderPlan({ ...plan, goal }, '2026-12-26') }));
    assert.ok(!ledger.fileReceipts()[0].error, JSON.stringify(ledger.fileReceipts()));
  }
  const files = ledger.listProjectWorkflowFiles(root).filter(e => e.item?.kind === 'plan');
  assert.equal(files.length, 2);
  assert.deepEqual(files.map(x => x.item.definition.goal).sort(), ['first', 'second']);
  assert.ok(ledger.exportProjectDefinitions(root).preview.every(x => x.status === 'same'));
  assert.deepEqual(ledger.exportProjectDefinitions(root, true).exported, []);
  const changed = path.join(root, files[0].path);
  writeFileSync(changed, readFileSync(changed, 'utf8') + 'external');
  assert.ok(ledger.exportProjectDefinitions(root).preview.some(x => x.status === 'conflict'));
  assert.deepEqual(ledger.exportProjectDefinitions(root, true).exported, []);
  assert.match(readFileSync(changed, 'utf8'), /external$/);
});

test('readable edits are reflected in listed definitions after moving', t => {
  const { root, ledger } = fixture(t), moved = fixture(t);
  const [item] = portableWorkflowState({ object: 'A', plan: renderPlan(plan, '2026-12-26') });
  const saved = ledger.saveWorkflowFiles(root, [item])[0];
  const file = path.join(root, saved.path);
  writeFileSync(file, readFileSync(file, 'utf8').replace('- [ ] 检查', '- [x] 新任务').replace('- 完成', '- 新验收'));
  cpSync(path.join(root, '.pi'), path.join(moved.root, '.pi'), { recursive: true });
  const entry = moved.ledger.listProjectWorkflowFiles(moved.root)[0];
  assert.deepEqual(entry.item.definition.tasks, ['新任务']);
  assert.deepEqual(entry.item.definition.acceptance, ['新验收']);
  assert.ok(moved.ledger.saveWorkflowFiles(moved.root, [item])[0].error);
});


test('committed Dynamic progress reaches JSON and Markdown and survives reindexing', t => {
  const { ledger, root } = fixture(t), project = canonicalClaimPath(root);
  ledger.createRun({ runId: 'test', project, parentSession: 'a' });
  const generation = ledger.acquireControl('test', 'owner');
  const snapshot = { root: 'root', definition: { revision: 'rev', preview: { program: { v: 1 }, bindings: {} } },
    state: { complete: true, engine: { instances: { a: { path: 'review', state: 'accepted' } } } } };
  ledger.commitDynamic('test', generation, 'root', 0, 'create', '{}', () => JSON.stringify({ snapshot }));
  const [saved] = ledger.fileReceipts();
  assert.ok(!saved.error, saved.error);
  const file = path.join(root, saved.path);
  assert.ok(JSON.parse(readFileSync(file, 'utf8')).progress.includes('review: accepted'));
  assert.match(readFileSync(file.replace('.json', '.md'), 'utf8'), /review: accepted/);
  const moved = fixture(t);
  cpSync(path.join(root, '.pi'), path.join(moved.root, '.pi'), { recursive: true });
  const [entry] = moved.ledger.listProjectWorkflowFiles(moved.root);
  assert.ok(!moved.ledger.saveWorkflowFiles(moved.root, [entry.item])[0].error);
  assert.equal(moved.ledger.workflowFileIndex(moved.root).get('dynamic', 'root').relative, saved.path);
});

test('public plan restores agreement and work notes but not execution secrets', t => {
  const { root, ledger } = fixture(t);
  const input = { ...plan, nonGoals: ['no writes'], requirements: ['swarm <= 2'], checkPurposes: ['report exists'],
    checks: [{kind:'shell', cmd:'never-export'}, {kind:'contains',file:'report.md',text:'pass'}], revisions:['v1 -> v2'], stopPoint:'review report' };
  const [item] = portableWorkflowState({object:'work', plan: renderPlan(input, 'now'), executionAuthorization: { decisionId:'never-export' },
    planCompletion:{evidence:[{criterion:'report',pass:true,evidence:'report.md'}]}});
  const saved = ledger.saveWorkflowFiles(root,[item])[0];
  assert.doesNotMatch(readFileSync(path.join(root,saved.path),'utf8'), /never-export/);
  const entry = listProjectWorkflowFiles(root)[0].item;
  assert.deepEqual(entry.definition.nonGoals, input.nonGoals);
  assert.deepEqual(entry.definition.requirements, input.requirements);
  assert.equal(entry.definition.checks[0].purpose, 'report exists');
  assert.equal(entry.definition.checks[1].file, 'report.md');
  assert.equal(entry.notes.stopPoint, input.stopPoint);
  assert.deepEqual(entry.notes.revisions, input.revisions);
  assert.match(entry.notes.results[0], /report.md/);
});

test('numbered agreement lists preserve progress and invalid list text is rejected', t => {
  const { root, ledger } = fixture(t);
  const [item] = portableWorkflowState({ object:'numbered', plan:renderPlan({ ...plan, requirements:['keep scope'], nonGoals:['no writes'], checkPurposes:['check result'] }, 'now') });
  item.notes.marks[0].done = true;
  item.notes.marks[0].evidence = ['proof'];
  const saved = ledger.saveWorkflowFiles(root, [item])[0];
  const file = path.join(root, saved.path), text = readFileSync(file, 'utf8');
  writeFileSync(file, text.replace('- keep scope', '1. keep scope').replace('- no writes', '2) no writes').replace('- check result', '* check result'));
  const parsed = listProjectWorkflowFiles(root)[0].item;
  assert.deepEqual(parsed.definition.requirements, ['keep scope']);
  assert.deepEqual(parsed.notes.marks[0].evidence, ['proof']);
  assert.equal(parsed.notes.marks[0].done, true);
  writeFileSync(file, text.replace('- keep scope', 'keep scope'));
  assert.match(listProjectWorkflowFiles(root)[0].error, /invalid list item/);
});

test('task identity survives duplicate names, reordering, manual ticks, evidence and edits', t => {
  const {root,ledger}=fixture(t), index=ledger.workflowFileIndex(root);
  const state={object:'p',plan:renderPlan({...plan,tasks:['same','same']},'now')};
  const [initial]=portableWorkflowState(state);
  const file=path.join(root,saveProjectWorkflowFile(root,initial,index).path);
  state.taskEvidence=[{n:1,text:'same',source:'tool',evidence:'one.md'}];
  state.plan=state.plan.replace('- [ ] 1.', '- [x] 1.');
  const [next]=portableWorkflowState(state);
  saveProjectWorkflowFile(root,next,index,true);
  const read=()=>listProjectWorkflowFiles(root)[0].item;
  assert.deepEqual(read().definition,initial.definition);
  const raw=readFileSync(file,'utf8');
  assert.match(raw,/- \[x\] same <!-- task:task-1/);
  const swapped=raw.replace(/(- \[x\] same .*?)\n(- \[ \] same .*?-->)/,'$2\n$1');
  writeFileSync(file,swapped.replace('- [x] same','- [ ] same'));
  assert.deepEqual(read().notes.marks.map(m=>[m.id,m.done,m.evidence]),[['task-2',false,[]],['task-1',false,['tool: one.md']]]);
  writeFileSync(file,swapped.replace('- [ ] same','- [x] same'));
  assert.equal(read().progress.length,2);
  assert.deepEqual(read().notes.results,[]);
  writeFileSync(file,swapped.replace('- [x] same','- [x] changed'));
  assert.deepEqual(read().notes.marks[1].evidence,[]);
  assert.equal(read().notes.marks[1].done,false);
  assert.deepEqual(read().notes.history[0].evidence,['tool: one.md']);
  for(const invalid of [raw.replace('task:task-2','task:task-1'), raw.replace('- [ ] same','- [?] same'),raw.replace(/- \[ \] same .+-->/,'')]) {
    writeFileSync(file,invalid);
    assert.match(listProjectWorkflowFiles(root)[0].error,/task/);
  }
});

for (const mode of ['crew', 'swarm']) test(`${mode} keeps public URLs and multiline tasks across save and read`, t => {
  const { root, ledger } = fixture(t);
  const description = 'https://one.example/a\n- https://two.example/b\n## Notes';
  const item = portableProjectDefinition('public', 1, { proposal: { mode, objective: String.raw`Review C:\Users\secret /home/local token=hidden`,
    tasks: [{ id: 'one', description, agent: 'reader', dependencies: [], acceptance: ['one\ntwo'] }] } });
  saveProjectWorkflowFile(root, item, ledger.workflowFileIndex(root));
  const saved = listProjectWorkflowFiles(root)[0].item;
  assert.equal(saved.definition.tasks[0].description, description);
  assert.deepEqual(saved.definition.tasks[0].acceptance, ['one\ntwo']);
  assert.doesNotMatch(saved.title, /secret|local|hidden/);
});
