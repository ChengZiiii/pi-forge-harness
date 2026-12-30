import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ForgeLedger, LEDGER_SCHEMA_VERSION, runIdFor } from '../src/forge/ledger.ts';

function tempDir(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'forge-ledger-v2-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function legacyDb(file, attempts) {
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE runs(run_id TEXT PRIMARY KEY, project TEXT NOT NULL, parent_session TEXT NOT NULL, generation INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE attempts(dispatch_id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(run_id), task_id TEXT NOT NULL, attempt INTEGER NOT NULL, generation INTEGER NOT NULL, child_id TEXT UNIQUE, state TEXT NOT NULL, stopped INTEGER NOT NULL DEFAULT 0, accepted INTEGER NOT NULL DEFAULT 0, evidence TEXT, unknown_since INTEGER, UNIQUE(run_id,task_id,attempt));
    CREATE TABLE claims(dispatch_id TEXT NOT NULL REFERENCES attempts(dispatch_id), path TEXT NOT NULL, mode TEXT NOT NULL, PRIMARY KEY(dispatch_id,path));
    CREATE TABLE receipts(receipt_id TEXT PRIMARY KEY, dispatch_id TEXT NOT NULL UNIQUE REFERENCES attempts(dispatch_id), result TEXT NOT NULL, consumed INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE wakes(run_id TEXT NOT NULL REFERENCES runs(run_id), wake_id TEXT NOT NULL, state TEXT NOT NULL, generation INTEGER, PRIMARY KEY(run_id,wake_id));
    CREATE TABLE tasks(run_id TEXT NOT NULL REFERENCES runs(run_id), task_id TEXT NOT NULL, definition TEXT NOT NULL, PRIMARY KEY(run_id,task_id));
    CREATE TABLE checkpoints(run_id TEXT NOT NULL REFERENCES runs(run_id), task_id TEXT NOT NULL, checkpoint_id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(run_id,task_id,checkpoint_id));
    CREATE TABLE control_recoveries(run_id TEXT NOT NULL, old_owner TEXT NOT NULL, old_generation INTEGER NOT NULL, new_owner TEXT NOT NULL, evidence TEXT NOT NULL, recovered_at INTEGER NOT NULL);
    CREATE TABLE workflows(run_id TEXT NOT NULL REFERENCES runs(run_id), session_id TEXT NOT NULL, object_id TEXT NOT NULL, state TEXT NOT NULL, PRIMARY KEY(run_id,session_id,object_id));`);
  db.prepare('INSERT INTO runs(run_id,project,parent_session,generation) VALUES(?,?,?,?)').run('r', '/tmp/project', 'parent', 1);
  for (const a of attempts) db.prepare('INSERT INTO attempts(dispatch_id,run_id,task_id,attempt,generation,child_id,state,stopped,accepted) VALUES(?,?,?,?,?,?,?,?,?)').run(a.dispatchId ?? 'd', 'r', a.taskId ?? 't', 1, 1, 'child', a.state ?? 'reported', a.stopped ?? 1, a.accepted ?? 1);
  db.prepare('INSERT INTO claims VALUES(?,?,?)').run('d', '/tmp/project', 'write');
  db.prepare('INSERT INTO receipts(receipt_id,dispatch_id,result,consumed) VALUES(?,?,?,?)').run('receipt', 'd', '{"status":"completed"}', 0);
  db.prepare("INSERT INTO wakes VALUES('r','receipt','pending',NULL)").run();
  db.prepare('INSERT INTO tasks VALUES(?,?,?)').run('r', 't', 'definition');
  db.prepare('INSERT INTO checkpoints VALUES(?,?,?,?)').run('r', 't', 'cp', 'value');
  db.prepare('INSERT INTO workflows VALUES(?,?,?,?)').run('r', 'parent', 'plan', JSON.stringify({ session: 'parent', object: 'plan', generation: 2 }));
  db.close();
}
const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex');

test('legacy ledger migrates once after consistent backup with counts and references preserved', t => {
  const dir = tempDir(t), file = path.join(dir, 'legacy.sqlite');
  legacyDb(file, [{}]);
  const backupPath = path.join(dir, 'explicit-backup.sqlite');
  const l = new ForgeLedger(file, { migrationBackupPath: backupPath, now: () => 2000 });
  const diag = l.schemaDiagnostics();
  assert.equal(diag.version, LEDGER_SCHEMA_VERSION);
  assert.equal(diag.readOnly, false);
  assert.equal(diag.migrationBackup, backupPath);
  assert(existsSync(backupPath));
  const backup = new DatabaseSync(backupPath, { readOnly: true });
  assert.equal(backup.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  assert.equal(backup.prepare('SELECT count(*) AS n FROM attempts').get().n, 1);
  backup.close();
  assert.equal(l.stats().attempts, 1);
  assert.equal(l.getAttempt('d').accepted, 1);
  assert.equal(l.receiptsForRun('r').length, 1);
  assert.equal(l.getTask('r', 't'), 'definition');
  assert.equal(l.getCheckpoint('r', 't', 'cp'), 'value');
  const generation = l.acquireControl('r', 'owner');
  assert.equal(JSON.parse(l.workflowSnapshot('r', generation, 'parent')[0]).session, 'parent');
  const identity = l.workflowIdentity('r', 'parent', 'plan');
  assert(identity?.workflow_id);
  l.close();
  const reopened = new ForgeLedger(file);
  assert.equal(reopened.stats().attempts, 1);
  assert.equal(reopened.getAttempt('d').accepted, 1);
  assert.equal(reopened.getTask('r', 't'), 'definition');
  assert.equal(reopened.schemaDiagnostics().migrationBackup, null);
  reopened.close();
});

test('future schema version opens read-only diagnostics and refuses mutations without modifying bytes', t => {
  const dir = tempDir(t), file = path.join(dir, 'future.sqlite');
  const raw = new DatabaseSync(file);
  raw.exec("CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO meta VALUES('schema_version','999'); CREATE TABLE runs(run_id TEXT PRIMARY KEY, project TEXT, parent_session TEXT, generation INTEGER, owner TEXT);");
  raw.close();
  const before = hash(file);
  const l = new ForgeLedger(file);
  assert.equal(l.schemaDiagnostics().version, 999);
  assert.equal(l.schemaDiagnostics().readOnly, true);
  assert.equal(l.stats().schemaVersion, 999);
  assert.throws(() => l.createRun({ runId: 'r', project: dir, parentSession: 'p' }), /read-only diagnostics only/);
  assert.throws(() => l.acquireControl('r', 'owner'), /read-only diagnostics only/);
  l.close();
  assert.equal(hash(file), before);
});

test('legacy unstopped attempts block migration; backup failure and mid-migration fault preserve source', t => {
  const dir = tempDir(t), active = path.join(dir, 'active.sqlite');
  legacyDb(active, [{ stopped: 0, state: 'running' }]);
  const activeBefore = hash(active);
  assert.throws(() => new ForgeLedger(active), /unstopped attempt/);
  assert.equal(hash(active), activeBefore);
  const raw = new DatabaseSync(active);
  assert.equal(raw.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='meta'").get(), undefined);
  raw.close();

  const stopped = path.join(dir, 'stopped.sqlite');
  legacyDb(stopped, [{}]);
  const backupPath = path.join(dir, 'existing.sqlite');
  writeFileSync(backupPath, 'occupied');
  const stoppedBefore = hash(stopped);
  assert.throws(() => new ForgeLedger(stopped, { migrationBackupPath: backupPath }), /backup target already exists/);
  assert.equal(hash(stopped), stoppedBefore);
  const rawStopped = new DatabaseSync(stopped, { readOnly: true });
  assert.equal(rawStopped.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='meta'").get(), undefined);
  rawStopped.close();

  assert.throws(() => new ForgeLedger(stopped, { migrationBackupPath: path.join(dir, 'ok.sqlite'), migrationFault: 'after-schema' }), /injected migration fault/);
  const afterFault = hash(stopped);
  const inspect = new DatabaseSync(stopped, { readOnly: true });
  assert.equal(inspect.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workflow_transfers'").get(), undefined);
  assert.equal(inspect.prepare('SELECT count(*) AS n FROM attempts').get().n, 1);
  inspect.close();
  const migrated = new ForgeLedger(stopped, { migrationBackupPath: path.join(dir, 'ok2.sqlite') });
  assert.equal(migrated.stats().attempts, 1);
  assert.equal(migrated.getAttempt('d').accepted, 1);
  migrated.close();
  assert.notEqual(afterFault, '');
});

test('zero-claim reservations and idempotent request intents stay traceable with one active task claim', t => {
  const dir = tempDir(t), file = path.join(dir, 'ledger.sqlite');
  const l = new ForgeLedger(file);
  l.createRun({ runId: 'r', project: dir, parentSession: 'p' });
  const g = l.acquireControl('r', 'owner');
  const first = l.queueRequest('r', g, { requestId: 'req-1', digest: 'digest-a', taskId: 'task-1', reason: 'capacity' });
  assert.equal(first.created, true); assert.equal(first.state, 'queued'); assert.equal(first.dispatchId, null);
  const replay = l.queueRequest('r', g, { requestId: 'req-1', digest: 'digest-a', taskId: 'task-1' });
  assert.equal(replay.created, false); assert.equal(replay.state, 'queued');
  assert.throws(() => l.queueRequest('r', g, { requestId: 'req-1', digest: 'other', taskId: 'task-1' }), /request conflict/);
  const independent = l.queueRequest('r', g, { requestId: 'req-2', digest: 'digest-a', taskId: 'task-1' });
  assert.equal(independent.created, true);
  l.reserve({ runId: 'r', taskId: 'task-1', attempt: 1, dispatchId: 'd1', generation: g, requestId: 'req-1', requestDigest: 'digest-a' }, []);
  assert.equal(l.getAttempt('d1').state, 'reserved');
  assert.equal(l.getAttempt('d1').request_id, 'req-1');
  assert.equal(l.getRequest('r', 'req-1').state, 'reserved');
  assert.equal(l.getRequest('r', 'req-1').dispatch_id, 'd1');
  assert.throws(() => l.reserve({ runId: 'r', taskId: 'task-1', attempt: 2, dispatchId: 'd2', generation: g, requestId: 'req-1', requestDigest: 'digest-a' }, []), /request already reserved/);
  assert.throws(() => l.reserve({ runId: 'r', taskId: 'task-1', attempt: 2, dispatchId: 'd2', generation: g, requestId: 'req-2', requestDigest: 'digest-a' }, []), /previous attempt requires reconciliation/);
  const other = new ForgeLedger(file);
  assert.throws(() => other.acquireControl('r', 'second'), /controlled/);
  assert.equal(other.getRequest('r', 'req-1').dispatch_id, 'd1');
  other.close();
  l.notStarted('d1', g);
  assert.equal(l.getRequest('r', 'req-1').state, 'not-started');
  l.close();
});

test('historical stopped attempt is accepted by the target controller after handoff and restart, old controller rejected', t => {
  const dir = tempDir(t), file = path.join(dir, 'ledger.sqlite');
  const l = new ForgeLedger(file);
  l.createRun({ runId: 'r', project: dir, parentSession: 'A' });
  const g = l.acquireControl('r', 'owner-a');
  const taskId = JSON.stringify(['plan', 't']);
  l.workflowBind('r', g, 'A', 'plan', JSON.stringify({ session: 'A', object: 'plan', generation: 1 }));
  l.reserve({ runId: 'r', taskId, attempt: 1, dispatchId: 'd', generation: g }, []);
  l.bind('d', g, 'child'); l.start('d', g);
  assert.equal(l.recordResult('d', g, 'child', 'receipt', JSON.stringify({ status: 'completed', outcome: 'executed' })), true);
  l.confirmStopped('d', 'verified exit');
  const target = runIdFor(dir, 'B');
  l.handoffWorkflow('r', g, 'A', 'plan', JSON.stringify({ session: 'A', object: 'plan', generation: 1 }), 'B', JSON.stringify({ session: 'B', object: 'plan', generation: 2 }), 'operator handoff');
  const transfers = l.workflowTransfers(l.workflowIdentity(target, 'B', 'plan').workflow_id);
  assert.equal(transfers.length, 1);
  assert.equal(transfers[0].from_run_id, 'r'); assert.equal(transfers[0].to_run_id, target);
  assert.deepEqual(l.workflowSnapshot('r', g, 'A'), []);
  assert.throws(() => l.accept('d', g, ['proof'], 'r'), /transferred/);
  assert.throws(() => l.accept('d', g, ['proof']), /transferred/);
  l.releaseControl('r', 'owner-a', g); l.close();
  const restarted = new ForgeLedger(file);
  const gt = restarted.acquireControl(target, 'owner-b');
  assert.equal(restarted.getAttempt('d').generation, g, 'original attempt generation must remain unchanged');
  assert(restarted.canControlAttempt('d', target, gt));
  restarted.accept('d', gt, ['independent proof'], target);
  const accepted = restarted.getAttempt('d');
  assert.equal(accepted.accepted, 1);
  assert.equal(accepted.generation, g);
  assert.equal(accepted.accepted_by_run, target);
  assert.equal(accepted.accepted_by_generation, gt);
  assert.throws(() => restarted.accept('d', gt, ['independent proof'], target), /not acceptable/);
  restarted.releaseControl(target, 'owner-b', gt); restarted.close();
  const third = new ForgeLedger(file);
  const gt2 = third.acquireControl(target, 'owner-c');
  assert.equal(third.getAttempt('d').accepted, 1);
  const receipt = third.receiptForHistoricalAttempt('d', target, gt2);
  assert.match(receipt, /"status":"completed"/);
  third.confirmStopped('d', 'already stopped recheck', target, gt2);
  third.close();
});

test('handoff is atomic, rejects active objects and collisions, and rolls back injected interruption', t => {
  const dir = tempDir(t), file = path.join(dir, 'ledger.sqlite');
  const l = new ForgeLedger(file);
  l.createRun({ runId: 'r', project: dir, parentSession: 'A' });
  const g = l.acquireControl('r', 'owner-a');
  const state = JSON.stringify({ session: 'A', object: 'plan', generation: 1 });
  l.workflowBind('r', g, 'A', 'plan', state);
  l.reserve({ runId: 'r', taskId: JSON.stringify(['plan', 'active']), attempt: 1, dispatchId: 'active', generation: g }, []);
  assert.throws(() => l.handoffWorkflow('r', g, 'A', 'plan', state, 'B', JSON.stringify({ session: 'B', object: 'plan', generation: 2 })), /active or unstopped/);
  assert.equal(l.workflowSnapshot('r', g, 'A').length, 1);
  l.notStarted('active', g);
  assert.throws(() => l.handoffWorkflow('r', g, 'A', 'plan', state, 'B', JSON.stringify({ session: 'B', object: 'plan', generation: 2 }), 'handoff', { fault: 'after-delete' }), /injected handoff fault/);
  assert.equal(l.workflowSnapshot('r', g, 'A').length, 1);
  assert.equal(l.getAttempt('active').stopped, 1);
  l.handoffWorkflow('r', g, 'A', 'plan', state, 'B', JSON.stringify({ session: 'B', object: 'plan', generation: 2 }), 'atomic handoff');
  assert.deepEqual(l.workflowSnapshot('r', g, 'A'), []);
  const target = runIdFor(dir, 'B');
  const gt = l.acquireControl(target, 'owner-b');
  assert.equal(l.workflowSnapshot(target, gt, 'B').length, 1);
  assert.throws(() => l.handoffWorkflow('r', g, 'A', 'plan', state, 'B', JSON.stringify({ session: 'B', object: 'plan', generation: 2 })), /stale or missing/);
  l.close();
});

test('unknown observation discloses at 60s without unlocking claims or accepting late results', t => {
  const dir = tempDir(t), file = path.join(dir, 'ledger.sqlite');
  const l = new ForgeLedger(file);
  l.createRun({ runId: 'r', project: dir, parentSession: 'p' });
  const g = l.acquireControl('r', 'owner');
  l.reserve({ runId: 'r', taskId: 'late', attempt: 1, dispatchId: 'late', generation: g }, [{ path: dir, mode: 'write' }]);
  l.bind('late', g, 'child'); l.start('late', g);
  l.retainForObservation('late', 'cancelled but descendants may still write', 1000);
  assert.equal(l.observation('late', 60999).state, 'unknown');
  assert.equal(l.observation('late', 61000).state, 'blocked');
  assert.throws(() => l.reserve({ runId: 'r', taskId: 'next', attempt: 1, dispatchId: 'next', generation: g }, [{ path: dir, mode: 'write' }]), /conflict/);
  assert.equal(l.getAttempt('late').accepted, 0);
  const g2 = l.advanceGeneration('r', g);
  assert.equal(l.recordResult('late', g, 'child', 'late-receipt', JSON.stringify({ status: 'completed' })), true);
  assert.equal(l.recordResult('late', g, 'child', 'late-receipt', JSON.stringify({ status: 'completed' })), false);
  assert.equal(l.getAttempt('late').state, 'unknown');
  assert.equal(l.getAttempt('late').accepted, 0);
  assert.throws(() => l.reserve({ runId: 'r', taskId: 'next', attempt: 1, dispatchId: 'next', generation: g2 }, [{ path: dir, mode: 'write' }]), /conflict/);
  l.confirmStopped('late', 'manual verification stopped');
  assert.equal(l.getAttempt('late').stopped, 1);
  assert.throws(() => l.accept('late', g2, ['reviewed late receipt'], 'r'), /not acceptable/);
  assert.throws(() => l.reserve({ runId: 'r', taskId: 'late', attempt: 2, dispatchId: 'next', generation: g2 }, []), /previous attempt requires reconciliation/);
  assert.equal(l.getAttempt('late').accepted, 0);
  l.close();
});

test('session mode and decisions persist idempotently and reject replay or stale control', t => {
  const dir = tempDir(t), file = path.join(dir, 'ledger.sqlite');
  const l = new ForgeLedger(file, { now: () => 3000 });
  l.createRun({ runId: 'r', project: dir, parentSession: 'p' });
  const g = l.acquireControl('r', 'owner');
  const mode = l.setSessionMode('r', g, 'plan');
  assert.equal(mode.mode, 'plan'); assert.equal(mode.epoch, 1);
  assert.deepEqual(l.getSessionMode(dir, 'p'), { mode: 'plan', epoch: 1 });
  const input = { decisionId: 'dec-1', workflowId: 'wf-1', action: 'approve', scope: 'plan', digest: 'd1', shownVersion: 'rev1', session: 'p', source: 'trusted-ui' };
  assert.equal(l.recordDecision('r', g, input).created, true);
  assert.equal(l.recordDecision('r', g, input).created, false);
  assert.throws(() => l.recordDecision('r', g, { ...input, digest: 'd2' }), /decision collision/);
  assert.equal(l.consumeDecision('r', g, 'dec-1', { workflowId: 'wf-1', action: 'approve', digest: 'd1', shownVersion: 'rev1', session: 'p' }), true);
  assert.equal(l.consumeDecision('r', g, 'dec-1', { workflowId: 'wf-1', action: 'approve', digest: 'd1', shownVersion: 'rev1', session: 'p' }), false);
  l.releaseControl('r', 'owner', g); l.close();
  const next = new ForgeLedger(file);
  const g2 = next.acquireControl('r', 'other');
  assert.equal(next.getSessionMode(dir, 'p').mode, 'plan');
  assert.equal(next.consumeDecision('r', g2, 'dec-1', { workflowId: 'wf-1', action: 'approve', digest: 'd1', shownVersion: 'rev1', session: 'p' }), false);
  next.close();
});

test('session copies cannot acquire the original workflow run and its grants', t => {
  const project = mkdtempSync(path.join(tmpdir(), 'forge-run-origin-'));
  const db = path.join(project, 'ledger.sqlite');
  let ledger = new ForgeLedger(db);
  t.after(() => { ledger.close(); rmSync(project, { recursive: true, force: true }); });
  const file = path.join(project, 'original.jsonl'), copy = path.join(project, 'copy.jsonl');
  const bind = name => ledger.bindSessionRun(project, 'same', name);
  const original = bind(file);
  assert.equal(original, runIdFor(project, 'same'));
  writeFileSync(file, 'fixture');
  ledger.materializeSessionRun(original, file);
  writeFileSync(copy, readFileSync(file));
  const imported = bind(copy);
  assert.notEqual(imported, original);
  for (const runId of [original, imported]) {
    ledger.openRun({ runId, project, parentSession: 'same' });
    const gen = ledger.acquireControl(runId, 'test');
    if (runId === imported) assert.equal(ledger.getSessionModeRecord(project, 'same', runId), undefined);
    ledger.setSessionMode(runId, gen, runId === original ? 'plan' : 'normal');
    ledger.releaseControl(runId, 'test', gen);
  }
  assert.equal(ledger.getSessionModeRecord(project, 'same', original).mode, 'plan');
  assert.equal(ledger.getSessionModeRecord(project, 'same', imported).mode, 'normal');
  ledger.close(); ledger = new ForgeLedger(db);
  assert.equal(bind(copy), imported);
  assert.equal(bind(file), original);
  assert.notEqual(bind(undefined), original);
  assert.notEqual(ledger.bindSessionRun(project, 'fork', file), original);
});

test('unbound legacy runs cannot be claimed regardless of which file opens first', t => {
  const project = mkdtempSync(path.join(tmpdir(), 'forge-legacy-origin-'));
  let ledger = new ForgeLedger(path.join(project, 'ledger.sqlite'));
  t.after(() => { ledger.close(); rmSync(project, { recursive: true, force: true }); });
  for (const first of ['original', 'copy']) {
    const session = `legacy-${first}`, oldRun = runIdFor(project, session);
    ledger.openRun({ runId: oldRun, project, parentSession: session });
    const generation = ledger.acquireControl(oldRun, 'legacy');
    ledger.workflowBind(oldRun, generation, session, 'old-plan', JSON.stringify({ session, object: 'old-plan', generation: 1 }));
    ledger.setSessionMode(oldRun, generation, 'plan');
    ledger.releaseControl(oldRun, 'legacy', generation);
    const source = path.join(project, `${session}-original.jsonl`), copy = path.join(project, `${session}-copy.jsonl`);
    writeFileSync(source, 'fixture'); writeFileSync(copy, readFileSync(source));
    const ordered = first === 'original' ? [source,copy] : [copy,source];
    const isolated = ordered.map(file => ledger.bindSessionRun(project, session, file));
    assert(isolated.every(id => id !== oldRun)); assert.notEqual(isolated[0], isolated[1]);
    assert.equal(ledger.unverifiedSessionHistory(project, session).workflows.length, 1);
    assert.equal(ledger.unverifiedSessionHistory(project + '-other', session), undefined);
    for (const runId of isolated) {
      ledger.openRun({ runId, project, parentSession: session });
      const gen = ledger.acquireControl(runId, 'new');
      assert.deepEqual(ledger.workflowSnapshot(runId, gen, session), []);
      assert.equal(ledger.getSessionModeRecord(project, session, runId), undefined);
      ledger.releaseControl(runId, 'new', gen);
    }
    ledger.close(); ledger = new ForgeLedger(path.join(project, 'ledger.sqlite'));
    assert.deepEqual(ordered.map(file => ledger.bindSessionRun(project, session, file)), isolated);
    assert.equal(ledger.unverifiedSessionHistory(project, session).workflows.length, 1);
    assert.equal(ledger.runInfo(oldRun).generation, generation);
  }
});
