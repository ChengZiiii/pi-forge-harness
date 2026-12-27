import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

export function projectReports(work) {
  const dir = path.join(work, '.pi', 'forge', 'reports');
  return existsSync(dir) ? readdirSync(dir).filter(name => name.endsWith('.md')).map(name => ({
    name, content: readFileSync(path.join(dir, name), 'utf8'),
  })) : [];
}

// Use the same public slash commands in RPC and in the native terminal. Each
// session owns its Plan and approvals. Only proposal data crosses the boundary.
export async function projectScenario({ open, close, command, snapshot, readProof, waitAccepted, requests, reports, readProjectFile, writeProjectFile, moveProject, projectMarkdown }) {
  const file = 'workflow-launch-tui-cross.txt';
  const marker = 'workflow-launch-tui-proof: verified for cross';
  const checks = [{ kind: 'contains', file, text: marker }];
  const plan = { goal: 'Verify the project proof', context: 'brief.md', approach: 'Write one marker', tasks: ['Write the proof'], risks: 'One isolated file', acceptance: ['Marker exists'], checks };
  const draft = async (id, input = plan) => command(`/plan write ${id} ${JSON.stringify({ plan: input })}`, /draft/i);
  const save = async (id, proposal) => command(`/workflow save ${id} plan ${JSON.stringify(proposal)}`, /"dispatched"\s*:\s*false/);
  const proposal = { kind: 'direct', mode: 'swarm', seats: 1, supervision: 'none', objective: plan.goal,
    tasks: [{ id: 'cross', description: 'workflow-launch-tui-worker-proof cross', dependencies: [], claims: [{ path: file, mode: 'write' }], acceptance: plan.acceptance, checks, agent: 'fixture-reader' }] };
  let retained, replacement, swarmFile;
  const checkRetained = () => {
    assert.equal(readProjectFile(retained.path), retained.bytes);
    assert.equal(readProjectFile(replacement.path), replacement.bytes);
  };
  await open('fixture-project-a');
  await draft('cross-crew');
  await save('cross-crew', { ...proposal, mode: 'crew', tasks: [{ ...proposal.tasks[0], wave: 1 }] });
  await draft('cross-swarm');
  const swarmSaved = await save('cross-swarm', proposal);
  if (moveProject) {
    swarmFile = JSON.parse(swarmSaved).files[0].path;
    await draft('retained');
    const { files: [file] } = JSON.parse(await save('retained', proposal));
    retained = { path: file.path, bytes: readProjectFile(file.path) };
    await command('/workflow delete retained 1', /Removed saved definition retained v1/, /Remove saved definition retained v1/);
    assert.equal(readProjectFile(file.path), retained.bytes);
  }
  await command('/workflow files', /\.pi[\\/]forge/);
  if (projectMarkdown) {
    for (const [dir, id] of [['crews', 'cross-crew'], ['swarms', 'cross-swarm']]) {
      const kind = dir === 'crews' ? 'crew' : 'swarm';
      const source = projectMarkdown(dir).find(text => text.includes(`type: ${kind}\nid: "${id}"\n`));
      assert(source?.includes(proposal.tasks[0].description) && source.includes('fixture-reader'), `${id} project task exists`);
      await command(`/workflow files view ${kind} ${id}`, /"missing"\s*:\s*\[\s*"execution decision",\s*"plan basis",\s*"cross: agent fixture-reader, claims, checks"\s*\]\s*\}/);
    }
  } else {
    const files = JSON.parse(await command('/workflow files', /cross-swarm/));
    for (const id of ['cross-crew', 'cross-swarm']) assert(files.some(entry => entry.id === id));
  }
  await draft('same-name', { ...plan, goal: 'Session A plan' });
  assert.deepEqual(reports(), [], 'drafts must not generate reports');
  const beforeHandoff = snapshot();
  await command('/plan handoff same-name other-session', /"status"\s*:\s*"not-transferred"/);
  assert.deepEqual(snapshot().workflows, beforeHandoff.workflows);
  const originalReports = reports();
  assert.equal(originalReports.length, 1);
  const [report] = originalReports;
  assert.match(report.name, /^[A-Za-z0-9_-]+\.md$/);
  const chain = report.name.slice(0, -3);
  const viewReport = async () => {
    const attempts = snapshot().attempts, count = requests();
    const checkFile = () => assert.deepEqual(reports().find(item => item.name === report.name), report);
    checkFile();
    // Terminal wrapping can split the long standalone ID; verify its full value on disk.
    const suffix = new RegExp(String.raw`${chain.slice(-16)}\.md"\s*\}\s*\}`);
    const text = await command(`/workflow report ${chain}`, suffix);
    if (moveProject) {
      const result = JSON.parse(text);
      assert.equal(result.status, 'available');
      assert.equal(result.text, report.content);
    }
    checkFile();
    assert.deepEqual(snapshot().attempts, attempts);
    assert.equal(requests(), count);
  };
  await viewReport();
  await close();
  assert.equal(snapshot().attempts.length, 0);
  assert.equal(requests(), 0);

  await open('fixture-project-b');
  if (moveProject) {
    await draft('retained');
    const { revision, files: [file] } = JSON.parse(await save('retained', { ...proposal, objective: 'Recreated in B' }));
    assert.equal(revision, 2);
    assert.notEqual(file.path, retained.path);
    replacement = { path: file.path, bytes: readProjectFile(file.path) };
    assert.match(replacement.bytes, /Recreated in B/);
    await command('/workflow delete retained 1', /stale project definition revision/);
    checkRetained();
  }
  await draft('same-name', { ...plan, goal: 'Session B plan' });
  let listedFiles;
  if (projectMarkdown) {
    const plans = projectMarkdown('plans').filter(text => /^id: "same-name:[a-f0-9]+"$/m.test(text));
    assert.equal(plans.length, 2);
    for (const session of ['A', 'B']) {
      const source = plans.find(text => text.includes(["## 目标", "", "Session " + session + " plan"].join(String.fromCharCode(10))));
      assert(source);
      const id = JSON.parse(source.match(/^id: (.+)$/m)[1]);
      await command('/workflow files view plan ' + id, /"missing"\s*:\s*\[\s*"execution decision",\s*"plan review",\s*"verification checks"\s*\]\s*\}/);
    }
  } else listedFiles = await command('/workflow files list', /same-name/);
  // RPC exposes the full page and filesystem fixture; terminal output can be truncated.
  if (moveProject) {
    const entries = JSON.parse(listedFiles);
    const same = entries.filter(entry => entry.kind === 'plan' && entry.id.startsWith('same-name:'));
    assert.equal(same.length, 2, 'independent sessions must retain both plans');
    const first = same.find(entry => readProjectFile(entry.path).includes('Session A plan'));
    assert(first);
    const original = readProjectFile(first.path);
    const editedContent = original.replace('## 目标\n\nSession A plan', '## 目标\n\nEdited session A plan');
    assert.notEqual(editedContent, original, 'editable goal body exists');
    writeProjectFile(first.path, editedContent);
    const viewed = JSON.parse(await command(`/workflow files view plan ${first.id}`, /Edited session A plan/));
    assert.equal(viewed.path, first.path);
    assert.equal(viewed.item.definition.goal, 'Edited session A plan');
    const derived = await command(`/workflow files derive plan ${first.id} derived-edited`, /"dispatched"\s*:\s*false/);
    assert.match(derived, /"dispatched"\s*:\s*false/);
    const derivedState = snapshot().workflows.map(row => JSON.parse(row.state)).find(state => state.session === 'fixture-project-b' && state.object === 'derived-edited');
    assert(derivedState, 'derived object belongs to session B');
    assert.match(derivedState.plan, /Edited session A plan/);
    const preview = JSON.parse(await command('/workflow files preview', /"preview"/));
    assert(preview.preview.some(entry => entry.status === 'conflict'));
    await command('/workflow files export', /"exported"/);
    assert.equal(readProjectFile(first.path), editedContent);
    const again = JSON.parse(await command('/workflow files export', /"exported"/));
    assert.deepEqual(again.exported, []);
  }
  const crew = await command('/workflow list cross- 1', /"definitionId" *: *"cross-crew"/);
  assert.match(crew, /"definitionId" *: *"cross-crew"/);
  const listed = await command('/workflow list cross-crew 1', /"definitionId" *: *"cross-swarm"/);
  // RPC returns a complete JSON page. On a terminal the viewport can wrap
  // or truncate values; use the same displayed proposal and definition ID.
  let selected = proposal;
  if (listed.trimStart().startsWith('{')) {
    const entry = JSON.parse(listed).items.find(item => item.definitionId === 'cross-swarm');
    const saved = typeof entry.value === 'string' ? JSON.parse(entry.value) : entry.value;
    if (saved?.proposal) {
      selected = saved.proposal;
      assert.equal(selected.mode, 'swarm');
      assert.equal(selected.tasks[0].id, 'cross');
    }
  }
  await draft('cross-run');
  await command('/plan approve cross-run', /"approvedDigest"/, /Approve displayed version only/i);
  const prepared = await command(`/workflow prepare cross-run cross-swarm plan ${JSON.stringify({ ...selected, definitionRevision: 1 })}`, /"ref"\s*:\s*"[a-f0-9-]{36}"/i);
  const ref = [...prepared.matchAll(/"ref"\s*:\s*"([a-f0-9-]{36})"/ig)].at(-1)?.[1];
  assert(ref);
  await command(`/workflow start ${ref}`, /"status"\s*:\s*"started"/, /Start prepared workflow/i);
  await waitAccepted();
  await close();
  const before = snapshot();
  assert.equal(before.attempts.length, 1);
  assert.equal(before.attempts[0].stopped, 1);
  assert.equal(before.receipts.length, 1);
  assert.equal(readProof(file), marker);
  assert.equal(requests(), 2);

  await open('fixture-project-c');
  if (moveProject) {
    checkRetained();
    const run = snapshot().workflows.map(row => JSON.parse(row.state)).find(state => state.object === 'cross-run');
    assert.equal(run.definitionSource.definitionId, 'cross-swarm');
    assert.equal(run.definitionSource.revision, 1);
    assert.match(readProjectFile(swarmFile), /已核实进度\s+- cross/);
  }
  const summary = await command('/workflow list cross-crew 1', /"definitionId"\s*:\s*"cross-swarm"/);
  const refresh = await command('/workflow list cross-crew 1', /"definitionId"\s*:\s*"cross-swarm"/);
  assert.deepEqual(snapshot().attempts, before.attempts);
  await draft('cross-next', { ...plan, context: `brief.md and ${file}: ${readProof(file)}`, approach: 'Review prior output without rewriting it', tasks: ['Read existing proof'] });
  await save('cross-next', { ...proposal, tasks: [{ ...proposal.tasks[0], id: 'review', description: `Review ${file}`, claims: [{ path: file, mode: 'read' }] }] });
  await close();
  const after = snapshot();
  const next = after.workflows.map(row => JSON.parse(row.state)).find(state => state.object === 'cross-next');
  assert(next?.plan);
  for (const field of ['goal', 'executionAuthorization', 'swarm']) assert.equal(next[field], undefined);
  assert.deepEqual(after.attempts, before.attempts);
  assert.deepEqual(after.receipts, before.receipts);
  assert.equal(requests(), 2);
  if (moveProject) {
    moveProject();
    await open('fixture-project-moved');
    await viewReport();
    const moved = JSON.parse(await command('/workflow files list', /same-name/));
    const edited = moved.find(entry => entry.kind === 'plan' && entry.id.startsWith('same-name:') && readProjectFile(entry.path).includes('Edited session A plan'));
    checkRetained();
    for (const file of [retained, replacement]) assert(moved.some(row => row.path === file.path));
    assert(edited, 'edited definition survives project-data migration');
    await command(`/workflow files derive plan ${edited.id} moved-derived`, /"dispatched"\s*:\s*false/);
    const state = snapshot().workflows.map(row => JSON.parse(row.state)).find(row => row.object === 'moved-derived');
    assert.match(state.plan, /Edited session A plan/);
    assert.equal(state.executionAuthorization, undefined);
    await close();
    assert.deepEqual(snapshot().attempts, before.attempts);
    assert.equal(requests(), 2);
  }
  // A definition index without an execution summary is not live status.
  for (const view of [summary, refresh]) {
    assert.match(view, /fixture-project-b/);
    assert.match(view, /"lastStatus"\s*:\s*"accepted"/);
    assert.match(view, /"accepted"\s*:\s*1/);
    assert.doesNotMatch(view, /executionAuthorization|fixture-project-a-secret/);
  }
}
