import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ForgeLedger } from '../../src/forge/ledger.ts';

test('ack settles only its pending wake atomically and preserves claimed delivery', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'wake-ledger-')), file = path.join(dir, 'ledger.sqlite');
  const l = new ForgeLedger(file); t.after(() => { l.close(); rmSync(dir, { recursive: true, force: true }); });
  for (const runId of ['r', 'other']) { l.createRun({ runId, project: dir, parentSession: runId }); l.acquireControl(runId, runId); }
  function report(id, runId = 'r') {
    l.reserve({ runId, taskId: id, attempt: 1, dispatchId: id, generation: 1 }, [{ path: dir, mode: 'read' }]);
    l.bind(id, 1, `child-${id}`); l.start(id, 1); l.recordResult(id, 1, `child-${id}`, `receipt-${id}`, 'result');
  }
  report('pending'); report('claimed'); report('other', 'other'); report('rollback');
  assert.equal(l.claimWake('r', 1, 'receipt-claimed'), true);
  assert.equal(l.ack('receipt-other', 'r'), false);
  assert.equal(l.getWake('other', 'receipt-other').state, 'pending');
  assert.equal(l.ack('receipt-pending', 'r'), true);
  assert.equal(l.getWake('r', 'receipt-pending').state, 'settled');
  assert.equal(l.ack('receipt-pending', 'r'), false);
  assert.equal(l.ack('receipt-claimed', 'r'), true);
  assert.deepEqual(l.getWake('r', 'receipt-claimed'), { state: 'claimed', generation: 1 });
  assert.equal(l.settleWake('r', 1, 'receipt-claimed'), true);
  const db = new DatabaseSync(file);
  db.exec("CREATE TRIGGER fail_wake BEFORE UPDATE ON wakes WHEN OLD.wake_id='receipt-rollback' BEGIN SELECT RAISE(ABORT, 'injected failure'); END");
  assert.throws(() => l.ack('receipt-rollback', 'r'), /injected failure/);
  assert.equal(l.pendingReceipt('r', 'receipt-rollback'), 'result');
  assert.equal(l.getWake('r', 'receipt-rollback').state, 'pending');
  db.exec('DROP TRIGGER fail_wake'); db.close();
});

test('opening repairs historical consumed pending wakes scoped by run, not claimed or unconsumed', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'wake-reopen-')), file = path.join(dir, 'ledger.sqlite');
  const l = new ForgeLedger(file); t.after(() => { l.close(); rmSync(dir, { recursive: true, force: true }); });
  for (const runId of ['r', 'other']) { l.createRun({ runId, project: dir, parentSession: runId }); l.acquireControl(runId, runId); }
  for (const id of ['old', 'claimed', 'unconsumed']) {
    l.reserve({ runId: 'r', taskId: id, attempt: 1, dispatchId: id, generation: 1 }, [{ path: dir, mode: 'read' }]);
    l.bind(id, 1, `child-${id}`); l.start(id, 1); l.recordResult(id, 1, `child-${id}`, `receipt-${id}`, 'result');
  }
  l.queueWake('other', 1, 'receipt-old');
  assert.equal(l.claimWake('r', 1, 'receipt-claimed'), true);
  const db = new DatabaseSync(file);
  db.prepare("UPDATE receipts SET consumed=1 WHERE receipt_id IN ('receipt-old','receipt-claimed')").run(); db.close();
  const reopened = new ForgeLedger(file);
  try {
    assert.deepEqual(reopened.getWake('r', 'receipt-old'), { state: 'settled', generation: null });
    assert.deepEqual(reopened.getWake('r', 'receipt-claimed'), { state: 'claimed', generation: 1 });
    assert.equal(reopened.getWake('r', 'receipt-unconsumed').state, 'pending');
    assert.equal(reopened.getWake('other', 'receipt-old').state, 'pending');
  } finally { reopened.close(); }
  assert.equal(l.settleWake('r', 1, 'receipt-claimed'), true);
});
