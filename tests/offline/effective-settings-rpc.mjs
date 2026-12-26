import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createIsolatedEnv, assertLoopbackOnly } from './hardened-env.mjs';
import { defaultPi, offlineDir, spawnPiRpc, until } from './rpc-harness.mjs';
import { checkVersions } from './version-check.mjs';

const root = mkdtempSync(path.join(offlineDir, '.effective-settings-'));
const work = path.join(root, 'work');
const extension = path.resolve(offlineDir, '../../dist/index.js');
const project = path.join(work, '.pi', 'forgeharness.json');
const capture = path.join(work, '.pi', 'custom-debug');
const manifest = dir => path.join(dir, 'manifest.json');
const write = (file, data) => writeFileSync(file, JSON.stringify(data));
const read = file => readFileSync(file, 'utf8');
const requests = [], workers = new Map();
let nextCall, held, serverError, proc, seq = 0;
// The parent emits one requested call; each worker needs three turns. A 1+1
// budget must interrupt after two, whereas max_turns: 0 must reach the end.
const server = createServer(async (req, res) => {
  try {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { tools, messages } = JSON.parse(body);
    const parent = tools.find(t => t.function.name === 'Agent');
    const id = `req-${++seq}`;
    function reply(call) {
      const delta = call ? { tool_calls: [{ index: 0, id: `${id}-call`, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] } : { content: 'fixture complete' };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = (delta, finish_reason) => res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
      chunk({ role: 'assistant', ...delta }, null);
      chunk({}, call ? 'tool_calls' : 'stop');
      res.end('data: [DONE]\n\n');
    }
    if (parent) {
      requests.push(parent.function);
      const call = nextCall;
      nextCall = undefined;
      reply(call);
    } else {
      const text = JSON.stringify(messages);
      const key = text.match(/WORK_[A-Z]+/)?.[0];
      assert(key, text.slice(-500));
      const turns = workers.get(key) ?? [];
      workers.set(key, turns);
      turns.push(text.includes('You have reached your turn budget'));
      const send = () => reply(turns.length < 3 ? { name: 'read', args: { path: 'proof.txt' } } : undefined);
      if (key === 'WORK_HOLD' && turns.length === 1) held = send;
      else send();
    }
  } catch (error) { serverError = error; res.writeHead(500); res.end(); }
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const { port } = server.address();
const { agent, env, networkLog } = createIsolatedEnv(root, { port });
const globalFile = path.join(agent, 'forgeharness.json');
const args = ['--mode', 'rpc', '--offline', '--approve', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--no-builtin-tools', '--provider', 'offline-script', '--model', 'script', '--extension', extension];
async function rpc(type, data = {}) {
  const id = `rpc-${++seq}`;
  proc.send({ type, id, ...data });
  const response = await proc.waitResponse(id);
  assert(response.success, JSON.stringify(response));
  return response.data;
}
async function start(disabled) {
  proc = spawnPiRpc({ args, cwd: work, env: disabled ? { ...env, PI_FORGE_SCHEDULE_ENABLED: '0' } : env });
  const { commands } = await rpc('get_commands');
  assert.equal(path.resolve(commands.find(c => c.name === 'agents').sourceInfo.path).toLowerCase(), extension.toLowerCase());
}
async function stop() {
  assert.equal(await proc.stop(), 0);
  assert.deepEqual(proc.extensionErrors(), []);
  proc = undefined;
}
async function menu(group, expected, toggle = false) {
  const id = `menu-${++seq}`;
  proc.send({ id, type: 'prompt', message: '/agents' });
  const overview = await proc.waitUi('select');
  let event = overview;
  for (const value of ['Settings & schedules', 'Settings', `${group} (project)`]) {
    assert(event.options.includes(value), JSON.stringify(event));
    proc.respond(event, { value });
    event = await proc.waitUi('select');
  }
  const choice = event.options.find(value => expected.test(value));
  assert(choice, JSON.stringify(event));
  if (toggle) {
    proc.respond(event, { value: choice });
    event = await proc.waitUi('select');
    assert(event.options.some(v => /Scheduling.*enabled.*PI_FORGE_SCHEDULE_ENABLED=0/.test(v)), JSON.stringify(event));
    assert(proc.uiRequests('notify').some(n => /preference.*enabled.*PI_FORGE_SCHEDULE_ENABLED=0/i.test(n.message)), JSON.stringify(proc.uiRequests('notify')));
  }
  for (let i = 0; i < 4; i++) {
    proc.respond(event, { cancelled: true });
    if (i < 3) event = await proc.waitUi('select');
  }
  assert((await proc.waitResponse(id)).success);
  return overview.title;
}
async function health(active, mode) {
  const id = `health-${++seq}`;
  proc.send({ id, type: 'prompt', message: '/agents' });
  for (const value of ['Health & diagnostics', 'Health check report']) {
    const page = await proc.waitUi('select');
    assert(page.options.includes(value));
    proc.respond(page, { value });
  }
  const editor = await proc.waitUi('editor');
  const text = editor.prefill ?? editor.text;
  assert.match(text, active ? /runtime\s+: running/ : /runtime\s+: stopped/);
  assert.match(text, active ? /schedulingEnabled\s+: true/ : /schedulingEnabled\s+: false/);
  if (mode) {
    assert.match(text, new RegExp(`orchestrationMode\\s+: ${mode} `));
    assert.match(text, /single\s+: [1-9]/);
    assert.match(text, /swarm\s+: 0/);
    assert.match(text, /crew\s+: 0/);
    assert.match(text, mode === 'crew' ? /defaultMaxTurns\s+: 1\b/ : /defaultMaxTurns\s+: 30\b/);
  }
  proc.respond(editor, { cancelled: true });
  for (let i = 0; i < 2; i++) proc.respond(await proc.waitUi('select'), { cancelled: true });
  assert((await proc.waitResponse(id)).success);
}
async function dispatch(prompt, role, extra = {}) {
  const start = proc.records.length, before = requests.length;
  nextCall = { name: 'Agent', args: { prompt, description: prompt, subagent_type: role, isolated: true, ...extra } };
  await rpc('prompt', { message: `Run fixture ${seq}` });
  await proc.waitRecordFrom(start, e => e.type === 'agent_settled', prompt);
  assert.ifError(serverError);
  const ends = proc.records.slice(start).filter(e => e.type === 'tool_execution_end' && e.toolName === 'Agent');
  assert.equal(ends.length, 1, JSON.stringify(ends));
  assert(requests.length > before);
  return { declaration: requests[before], result: ends[0].result, error: ends[0].isError };
}
async function scheduled(enabled, tag) {
  const { declaration, result, error } = await dispatch(tag, 'fixture-zero', { schedule: '+1h' });
  const visible = !!declaration.parameters.properties.schedule;
  const text = JSON.stringify(result.content);
  console.log({ tag, visible, text });
  assert.equal(visible, enabled);
  assert.equal(declaration.description.includes('`schedule`'), enabled);
  assert.match(text, enabled ? /Scheduled .*id:/ : /Scheduling is disabled/);
  assert(!error);
  assert(!workers.has(tag));
}
async function slash(role, prompt, state) {
  const id = `slash-${++seq}`;
  proc.send({ type: 'prompt', id, message: '/agent' });
  const picker = await proc.waitUi('select');
  const value = picker.options.find(v => v.includes(role));
  assert(value, JSON.stringify(picker));
  proc.respond(picker, { value });
  proc.respond(await proc.waitUi('input'), { value: prompt });
  const confirm = await proc.waitUi('select');
  assert(confirm.options.includes('Confirm background dispatch'));
  proc.respond(confirm, { value: 'Confirm background dispatch' });
  assert((await proc.waitResponse(id)).success);
  assert(proc.uiRequests('notify').some(n => n.message.includes(`Dispatched ${role} in background`) && n.message.includes(`status: ${state}`)), JSON.stringify(proc.uiRequests('notify')));
}
async function completed(prompt) {
  await until(() => {
    const db = new DatabaseSync(path.join(env.PI_FORGE_DATA_DIR, 'ledger.sqlite'), { readOnly: true });
    try {
      return db.prepare('SELECT t.definition FROM tasks t JOIN attempts a ON t.task_id=a.task_id JOIN receipts r ON r.dispatch_id=a.dispatch_id').all().some(row => JSON.parse(row.definition).prompt === prompt);
    } finally { db.close(); }
  }, `receipt ${prompt}`);
}
function budget(key, unlimited) {
  const turns = workers.get(key);
  console.log(key, turns);
  assert.deepEqual(turns, unlimited ? [false, false, false] : [false, true]);
}
try {
  mkdirSync(path.dirname(project), { recursive: true });
  mkdirSync(path.join(agent, 'agents'), { recursive: true });
  writeFileSync(path.join(work, 'proof.txt'), 'fixture');
  for (const role of ['fixture-zero', 'fixture-inherit']) {
    writeFileSync(path.join(agent, 'agents', `${role}.md`), `---\nname: ${role}\ndescription: Offline reader\ntools: read\n${role === 'fixture-zero' ? 'max_turns: 0\n' : ''}extensions: false\nskills: false\n---\nRead the fixture.\n`);
  }
  write(path.join(agent, 'settings.json'), { defaultProjectTrust: 'always' });
  write(path.join(agent, 'models.json'), { providers: { 'offline-script': {
    baseUrl: `http://127.0.0.1:${port}/v1`, api: 'openai-completions', apiKey: 'fixture-only',
    models: [{ id: 'script', name: 'Script', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 512 }],
  } } });
  console.log(checkVersions(defaultPi, env, path.join(root, 'coverage')), extension);
  const prefs = { schedulingEnabled: false, maxConcurrent: 1, defaultMaxTurns: 1, graceTurns: 1, defaultJoinMode: 'async', orchestrationMode: 'crew', debugCapture: true, debugCapturePaths: { project: capture }, showTokenUsage: false };
  write(project, prefs);
  write(globalFile, { schedulingEnabled: true, language: 'en' });
  const originalGlobal = read(globalFile);
  await start(false);
  await dispatch('WORK_LIMIT', 'fixture-inherit');
  budget('WORK_LIMIT', false);
  await dispatch('WORK_ZERO', 'fixture-zero');
  budget('WORK_ZERO', true);
  await slash('fixture-inherit', 'WORK_HOLD', 'running');
  await until(() => held, 'slash worker started');
  await slash('fixture-zero', 'WORK_QUEUE', 'queued');
  assert(!workers.has('WORK_QUEUE'));
  held();
  await completed('WORK_HOLD');
  await completed('WORK_QUEUE');
  budget('WORK_HOLD', false);
  budget('WORK_QUEUE', true);
  await scheduled(false, 'WORK_DISABLED');
  await health(false, 'crew');
  assert.match(await menu('Subagent runs', /Background agent reporting \(current: async\)/), /Schedule off/);
  await menu('Interface & display', /Token usage display \(current: disabled\)/);
  const previous = read(manifest(capture));
  assert.equal(read(project), JSON.stringify(prefs));
  assert.equal(read(globalFile), originalGlobal);
  rmSync(project);
  const pid = proc.child.pid;
  await rpc('new_session');
  assert.equal(proc.child.pid, pid);
  await dispatch('WORK_RESET', 'fixture-inherit');
  budget('WORK_RESET', true);
  await scheduled(true, 'WORK_RESTORED');
  await health(true, 'single');
  assert.match(await menu('Subagent runs', /Background agent reporting \(current: smart\)/), /Schedule enabled/);
  await menu('Interface & display', /Token usage display \(current: enabled\)/);
  assert.equal(read(manifest(capture)), previous);
  assert(!existsSync(manifest(path.join(work, '.pi', 'subagent-debug'))));
  assert(!existsSync(project));
  assert.equal(read(globalFile), originalGlobal);
  write(project, { debugCapture: true });
  await rpc('new_session');
  assert(existsSync(manifest(path.join(work, '.pi', 'subagent-debug'))));
  assert.equal(read(manifest(capture)), previous);
  assert.equal(read(project), JSON.stringify({ debugCapture: true }));
  await stop();
  write(globalFile, { schedulingEnabled: false, language: 'en' });
  write(project, { schedulingEnabled: false, showTokenUsage: false });
  const globalBefore = read(globalFile);
  await start(true);
  assert.match(await menu('Subagent runs', /Scheduling.*disabled.*PI_FORGE_SCHEDULE_ENABLED=0/, true), /Schedule off/);
  assert.deepEqual(JSON.parse(read(project)), { schedulingEnabled: true, showTokenUsage: false });
  const saved = read(project);
  await scheduled(false, 'WORK_BLOCKED');
  await health(false);
  await stop();
  await start(false);
  await scheduled(true, 'WORK_RELEASED');
  await health(true);
  assert.match(await menu('Subagent runs', /Scheduling \(current: enabled\)/), /Schedule enabled/);
  await stop();
  assert.equal(read(project), saved);
  assert.equal(read(globalFile), globalBefore);
  console.log({ ok: true, loopbackEvents: assertLoopbackOnly(networkLog, port).length, realModel: false });
} finally {
  try { await proc?.stop(); } finally {
    server.close(); server.closeAllConnections();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}
