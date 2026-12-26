import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';

function snapshot(root) {
  const db = new DatabaseSync(path.join(root, 'forge', 'ledger.sqlite'), { readOnly: true });
  try {
    return ['workflows', 'attempts', 'dynamic_roots'].map(table => db.prepare(`SELECT * FROM ${table}`).all());
  } finally { db.close(); }
}

export async function inspectorRpc(proc, root, prepared) {
  const before = snapshot(root), start = proc.records.length;
  const id = `inspector-${start}`;
  proc.send({ id, type: 'prompt', message: '/agents' });
  async function choose(pattern) {
    const e = await proc.waitUi('select');
    if (!pattern) return proc.respond(e, { cancelled: true });
    const value = e.options.find(o => pattern.test(o));
    assert(value, `${pattern}: ${JSON.stringify(e.options)}`);
    proc.respond(e, { value });
  }
  await choose(/^Runs$/);
  await choose(/^Workflow inspector$/);
  await choose(/body\/scan$/);
  await choose(/^Back$/);
  await choose(); await choose(); await choose();
  assert((await proc.waitResponse(id)).success);
  const events = proc.records.slice(start).filter(e => e.type === 'extension_ui_request');
  assert(!events.some(e => e.method === 'confirm'));
  const frames = events.filter(e => e.method === 'setWidget' && e.widgetKey === 'pi-forge-workflow-inspector');
  assert(frames.length >= 3);
  assert.equal(frames.at(-1).widgetLines, undefined);
  for (const frame of frames.slice(0, -1)) {
    assert.equal(frame.widgetPlacement, 'aboveEditor');
    assert(Array.isArray(frame.widgetLines));
    assert(frame.widgetLines.every(s => typeof s === 'string' && !/[\p{Cc}]/u.test(s)));
  }
  const text = frames[1].widgetLines.join('\n');
  for (const s of [prepared.rootId, 'body/scan', 'parallel join', 'deps', 'pending fill', 'unknown', 'fixture-reader', 'scan.txt', 'Budget', 'Expected', 'Evidence', 'Artifacts']) assert(text.includes(s), s);
  assert.deepEqual(snapshot(root), before);
  console.log('Inspector RPC: select → preview → details → own widget cleared; SQLite unchanged');
}

export async function inspectorTui({ command, visible, wait, key }, root, preview) {
  const before = snapshot(root);
  await command('/agents');
  await visible(/Top widget/);
  await key('\r');
  await visible(/Running & queued list/);
  for (let i = 0; i < 8; i++) await key('\x1b[B');
  await visible(/Workflow inspector/);
  await key('\r');
  await visible(/select\/scroll/);
  if (preview) await visible(/Preview sample-root/);
  else await wait('inspector run title', lines => /\brun\s+\S+/.test(lines.join(' ')));
  await key('\x1b[B');
  await visible(/>\s*(?:├─ )?body\/inspect/);
  await key('\r');
  await visible(/Details body\/inspect/);
  await wait('stage details', lines => ['fixture-reader', 'sample.txt', 'Budget', 'Checks', 'Expected', 'Attempt', 'Blocked', 'Evidence', 'Artifacts', 'unknown'].every(word => lines.join(' ').includes(word)));
  await key('\x1b');
  await wait('return preserves selection', lines => !lines.some(l => l.includes('Details body/inspect')) && lines.some(l => />\s*(?:├─ )?body\/inspect/.test(l)));
  await key('\x1b'); await visible(/Running & queued list/);
  await key('\x1b'); await visible(/Top widget/); await key('\x1b');
  await wait('inspector menus dismissed', lines => !lines.some(l => /Top widget|select\/scroll/.test(l)));
  assert.deepEqual(snapshot(root), before);
  console.log('Inspector TUI: keyboard details and return; SQLite unchanged');
}
