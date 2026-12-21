import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createIsolatedEnv, assertLoopbackOnly } from './hardened-env.mjs';
import { checkVersions } from './version-check.mjs';
import { ForgeLedger, canonicalClaimPath, runIdFor } from '../../src/forge/ledger.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const pi = process.env.PI_CMD || path.join(process.env.USERPROFILE, '.pi', 'agent', 'bin', 'pi.cmd');
const extension = path.resolve(path.join(here, '../../src/index.ts'));
const root = mkdtempSync(path.join(here, '.stage3-integration-'));
const fsState = createIsolatedEnv(root);
const agent = fsState.agent;
const work = path.join(root, 'work');
mkdirSync(work);
writeFileSync(path.join(work, 'input.txt'), 'stage3 input\n');
writeFileSync(path.join(work, 'beta.txt'), 'stage3 beta\n');
mkdirSync(path.join(agent, 'agents'));
writeFileSync(path.join(agent, 'agents', 'fixture-reader.md'), '---\nname: fixture-reader\ndescription: Stage3 fixture reader\ntools: read\nextensions: false\nskills: false\n---\nRead input.txt and return the scripted result.\n');
writeFileSync(path.join(agent, 'agents', 'fixture-writer.md'), '---\nname: fixture-writer\ndescription: Stage3 fixture writer\ntools: read,write,edit\nextensions: false\nskills: false\n---\nWrite the requested scripted output.\n');
for (const role of ['role-alpha', 'role-beta', 'role-gamma']) {
  const tools = role === 'role-beta' ? 'read,write,edit' : 'read';
  writeFileSync(path.join(agent, 'agents', `${role}.md`), `---\nname: ${role}\ndescription: Stage3 ${role}\ntools: ${tools}\nextensions: false\nskills: false\n---\n${role} prompt.\n`);
}

let scenario = 'a01';
let a01Background = false;
const launched = [];
const requests = [];
const childHolds = new Map();
const childActive = { current: 0, peak: 0 };
let serverFailure;
function holdChild(key) {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  childHolds.set(key, { promise, resolve });
  return () => { const h = childHolds.get(key); childHolds.delete(key); h?.resolve(); };
}
const server = createServer(async (req, res) => {
  let isChild = false;
  try {
    assert.equal(req.method, 'POST'); assert.equal(req.url, '/v1/chat/completions');
    let body = ''; for await (const part of req) body += part;
    const request = JSON.parse(body);
    const tools = (request.tools || []).map(t => t.function?.name);
    const messages = request.messages || [];
    const parent = tools.includes('Agent');
    const input = JSON.stringify(messages);
    if (!parent) {
      isChild = true;
      childActive.current++; childActive.peak = Math.max(childActive.peak, childActive.current);
    }
    const record = { scenario, parent, tools, input };
    requests.push(record);
    let response;
    if (parent) {
      const results = messages.filter(m => m.role === 'tool');
      if (scenario === 'a01') {
        if (results.length === 0) {
          response = { tool: 'Agent', args: { prompt: 'review the plan, compare alternatives and implement', description: 'A01 review plan compare', subagent_type: 'fixture-reader', model: 'offline-script/script', run_in_background: a01Background } };
        } else if (a01Background && results.length === 1) {
          const match = JSON.stringify(results[0]).match(/Agent ID: ([a-zA-Z0-9_-]+)/);
          assert(match, 'missing background agent id');
          response = { tool: 'get_subagent_result', args: { agent_id: match[1], wait: true } };
        } else {
          assert(JSON.stringify(results.at(-1)).includes('worker-a01'), 'single worker result missing');
          response = { text: 'a01-done' };
        }
      } else if (scenario === 'a02' || scenario === 'a05') {
        const tasks = scenario === 'a02'
          ? [['fixture-writer', 'stage3-writer-one'], ['fixture-writer', 'stage3-writer-two'], ['fixture-reader', 'stage3-reader']]
          : [['fixture-reader', 'stage3-queue-1'], ['fixture-reader', 'stage3-queue-2'], ['fixture-reader', 'stage3-queue-3'], ['fixture-reader', 'stage3-queue-4']];
        if (results.length < tasks.length) {
          const [role, prompt] = tasks[results.length];
          response = { tool: 'Agent', args: { prompt, description: `Stage3 ${prompt}`, subagent_type: role, model: 'offline-script/script', run_in_background: true } };
        } else if (results.length < tasks.length * 2) {
          const idx = results.length - tasks.length;
          const match = JSON.stringify(results[idx]).match(/Agent ID: ([a-zA-Z0-9_-]+)/);
          assert(match, 'missing background agent id');
          response = { tool: 'get_subagent_result', args: { agent_id: match[1], wait: true } };
        } else {
          response = { text: `${scenario}-done` };
        }
      } else {
        response = { text: 'unexpected-parent' };
      }
    } else {
      const writer = /stage3-writer-(one|two)/.exec(input);
      const reader = /stage3-reader/.exec(input);
      const queued = /stage3-queue-(\d)/.exec(input);
      const roleTask = /Subtask (alpha|beta|gamma):/.exec(input);
      const key = scenario === 'a01' ? 'a01' : writer ? `stage3-writer-${writer[1]}` : reader ? 'stage3-reader' : queued ? `stage3-queue-${queued[1]}` : roleTask ? roleTask[1] : undefined;
      assert(key, `unknown child prompt: ${input.slice(0, 300)}`);
      const hold = childHolds.get(key);
      if (hold) await hold.promise;
      response = { text: scenario === 'a01' ? 'worker-a01' : roleTask ? `role-result-${roleTask[1]}` : `result-${key}` };
    }
    const id = `fixture-${requests.length}`;
    const delta = response.tool
      ? { tool_calls: [{ index: 0, id: `call-${requests.length}`, type: 'function', function: { name: response.tool, arguments: JSON.stringify(response.args) } }] }
      : { content: response.text };
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: {}, finish_reason: response.tool ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })}\n\n`);
    res.end('data: [DONE]\n\n');
  } catch (error) {
    serverFailure = error;
    res.writeHead(500); res.end(String(error));
  } finally {
    if (isChild) childActive.current--;
  }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
writeFileSync(path.join(agent, 'models.json'), JSON.stringify({ providers: { 'offline-script': { baseUrl: `http://127.0.0.1:${port}/v1`, api: 'openai-completions', apiKey: 'fixture-only', models: [{ id: 'script', name: 'Script', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 512 }] } } }));
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(test, label, timeout = 30000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (serverFailure) throw serverFailure;
    const value = await test();
    if (value) return value;
    await wait(50);
  }
  throw new Error(`timeout waiting for ${label}`);
}
function writeSettings(extra) {
  writeFileSync(path.join(agent, 'forgeharness.json'), JSON.stringify({ subagentModel: 'offline-script/script', maxConcurrent: 4, ...extra }));
}
function launch(name, session, promptMessage) {
  const dataDir = path.join(root, `forge-${name}`);
  const env = {
    ...fsState.env,
    PI_FORGE_DATA_DIR: dataDir,
    PI_CODING_AGENT_SESSION_DIR: path.join(root, `sessions-${name}`),
    OFFLINE_LOCAL_PORT: String(port),
  };
  const args = ['--mode', 'rpc', '--session-id', session, '--offline', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--no-builtin-tools', '--provider', 'offline-script', '--model', 'script', '--extension', extension];
  const quoted = [pi, ...args].map(v => `"${v.replaceAll('"', '""')}"`).join(' ');
  const child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoted}"`], { cwd: work, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: true });
  const state = { child, records: [], stderr: '', exit: undefined, dataDir, session }; launched.push(state);
  let buffer = '';
  child.stdout.on('data', chunk => {
    buffer += chunk.toString(); let n;
    while ((n = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, n).trim(); buffer = buffer.slice(n + 1); if (!line) continue;
      try {
        const event = JSON.parse(line); state.records.push(event);
        if (promptMessage && event.type === 'agent_settled') {
          if (!state.closing) { state.closing = true; child.stdin.end(); }
        }
      } catch { state.stderr += `\ninvalid RPC: ${line}`; }
    }
  });
  child.stderr.on('data', chunk => { state.stderr += chunk; });
  child.on('error', e => { state.stderr += String(e); });
  child.on('exit', (code, signal) => { state.exit = { code, signal }; });
  state.send = command => child.stdin.write(JSON.stringify(command) + '\n');
  if (promptMessage) state.send({ id: 'prompt', type: 'prompt', message: promptMessage });
  return state;
}
async function close(state) {
  if (state.exit) return;
  if (!state.closing) state.child.stdin.end();
  await until(() => state.exit, 'Pi exit', 20000);
  assert.equal(state.exit.code, 0, state.stderr);
  assert(!state.records.some(r => r.type === 'extension_error'), `extension error: ${JSON.stringify(state.records.filter(r => r.type === 'extension_error'))} ${state.stderr}`);
}
function db(dataDir) {
  const file = path.join(dataDir, 'ledger.sqlite');
  return existsSync(file) ? new DatabaseSync(file, { readOnly: true }) : undefined;
}
function snapshot(dataDir) {
  const d = db(dataDir);
  if (!d) return { attempts: [], claims: [], receipts: [], intents: [] };
  try {
    return {
      attempts: d.prepare('SELECT * FROM attempts ORDER BY rowid').all(),
      claims: d.prepare('SELECT * FROM claims ORDER BY rowid').all(),
      receipts: d.prepare('SELECT * FROM receipts ORDER BY rowid').all(),
      intents: d.prepare('SELECT * FROM request_intents ORDER BY rowid').all(),
    };
  } finally { d.close(); }
}
function childRequests() { return requests.filter(r => !r.parent); }
let passed = false;
const report = {};
try {
  const versions = checkVersions(pi, envForVersion(), path.join(root, 'coverage'));

  // A01: four legacy orchestrationMode values plus foreground/background join keyword calls stay single dispatch and never rewrite config.
  const a01 = [];
  for (const [mode, background, join] of [['auto', false, 'smart'], ['single', false, 'group'], ['crew', false, 'smart'], ['swarm', false, 'swarm'], ['swarm', true, 'swarm']]) {
    writeSettings({ orchestrationMode: mode, defaultJoinMode: join });
    const settingsFile = path.join(agent, 'forgeharness.json');
    const before = readFileSync(settingsFile);
    scenario = 'a01'; a01Background = background;
    const beforeChildren = childRequests().length;
    const session = randomUUID();
    const state = launch(`a01-${mode}-${background ? 'bg' : 'fg'}`, session, 'Run the predefined A01 dispatch fixture.');
    await until(() => state.records.some(r => r.type === 'response' && r.id === 'prompt' && r.success), 'A01 prompt response');
    await until(() => state.records.some(r => r.type === 'agent_settled'), 'A01 settled');
    await close(state);
    const snap = snapshot(state.dataDir);
    assert.equal(childRequests().length - beforeChildren, 1, `A01 ${mode}/${background}: exactly one child request`);
    assert.equal(snap.attempts.length, 1, `A01 ${mode}/${background}: one attempt`);
    assert.equal(snap.receipts.length, 1, `A01 ${mode}/${background}: one receipt`);
    assert.equal(readFileSync(settingsFile).equals(before), true, 'A01 settings bytes changed');
    a01.push({ mode, join, background, children: 1, attempts: snap.attempts.length, configUnchanged: true });
  }
  report.a01 = a01;

  // A02: real Pi launches two ordinary writable workers and one read-only worker concurrently with zero implicit claims.
  writeSettings({ maxConcurrent: 4, subagentModel: 'offline-script/script' });
  scenario = 'a02';
  const writerOneHold = holdChild('stage3-writer-one');
  const writerTwoHold = holdChild('stage3-writer-two');
  const readerHold = holdChild('stage3-reader');
  const a02 = launch('a02', randomUUID(), 'Run the predefined A02 fixture.');
  const a02Active = await until(() => {
    const snap = snapshot(a02.dataDir);
    const active = snap.attempts.filter(a => a.state === 'running');
    return active.length === 3 && childRequests().filter(r => r.scenario === 'a02').length >= 3 ? { snap, active } : undefined;
  }, 'A02 three active ordinary workers');
  assert.equal(a02Active.snap.claims.length, 0, 'A02 ordinary agents must have zero implicit claims');
  assert.equal(a02Active.snap.attempts.filter(a => a.unknown_write === 1 && a.auto_task === 0).length, 2, 'A02 two ordinary writable workers carry unknown-write markers');
  assert.equal(a02Active.snap.attempts.filter(a => a.unknown_write === 0).length, 1, 'A02 read-only worker is not marked unknown write');
  const a02Children = childRequests().filter(r => r.scenario === 'a02');
  const a02WriterTools = a02Children.filter(r => r.tools.includes('write'));
  const a02Reader = a02Children.find(r => r.input.includes('stage3-reader'));
  assert.equal(a02WriterTools.length, 2, 'two writable workers must expose write tool');
  assert(a02Reader && !a02Reader.tools.includes('write') && a02Reader.tools.includes('read'), 'reader must expose read without write');
  assert(a02Children.every(r => !r.tools.includes('Agent') && !r.tools.includes('get_subagent_result')), 'child must not expose dispatch tools');
  writerOneHold(); writerTwoHold(); readerHold();
  await until(() => a02.records.some(r => r.type === 'agent_settled'), 'A02 settled');
  await close(a02);
  const a02Final = snapshot(a02.dataDir);
  assert.equal(a02Final.attempts.length, 3); assert.equal(a02Final.receipts.length, 3); assert.equal(a02Final.claims.length, 0);
  report.a02 = { active: a02Active.active.length, attempts: a02Final.attempts.length, receipts: a02Final.receipts.length, claims: a02Final.claims.length, writerTools: a02WriterTools.length, readerTools: a02Reader.tools };

  // A05: capacity 3 with four background workers keeps the fourth queued without claims or an attempt, then runs it after a seat frees.
  writeSettings({ maxConcurrent: 3, subagentModel: 'offline-script/script' });
  scenario = 'a05';
  const qHolds = ['stage3-queue-1', 'stage3-queue-2', 'stage3-queue-3', 'stage3-queue-4'].map(key => holdChild(key));
  const a05 = launch('a05', randomUUID(), 'Run the predefined A05 fixture.');
  const a05Waiting = await until(() => {
    const snap = snapshot(a05.dataDir);
    const queued = snap.intents.filter(i => i.state === 'queued');
    const active = snap.attempts.filter(a => ['reserved', 'running'].includes(a.state));
    return queued.length === 1 && active.length === 3 && childRequests().filter(r => r.scenario === 'a05').length >= 3 ? { snap, active, queued } : undefined;
  }, 'A05 fourth request queued');
  assert.equal(a05Waiting.snap.claims.length, 0, 'A05 waiting/active ordinary workers hold no file claims');
  assert.equal(a05Waiting.snap.attempts.length, 3, 'A05 queued request has no attempt before capacity');
  assert.match(a05Waiting.queued[0].reason || '', /capacity limit reached/);
  qHolds[0]();
  const a05Fourth = await until(() => {
    const snap = snapshot(a05.dataDir);
    return snap.attempts.length === 4 && childRequests().filter(r => r.scenario === 'a05').length >= 4 ? snap : undefined;
  }, 'A05 fourth worker admitted after seat freed');
  assert.equal(a05Fourth.claims.length, 0, 'A05 admitted workers still declare no implicit claims');
  assert(childActive.peak <= 3, `A05 concurrency exceeded capacity: peak=${childActive.peak}`);
  qHolds[1](); qHolds[2](); qHolds[3]();
  await until(() => a05.records.some(r => r.type === 'agent_settled'), 'A05 settled');
  await close(a05);
  const a05Final = snapshot(a05.dataDir);
  assert.equal(a05Final.attempts.length, 4); assert.equal(a05Final.receipts.length, 4); assert.equal(a05Final.claims.length, 0);
  assert.equal(a05Final.intents.filter(i => ['queued', 'rejected', 'cancelled'].includes(i.state)).length, 0, 'A05 all requests transitioned');
  report.a05 = { seats: 3, requests: 4, attemptsWhileWaiting: 3, claimsWhileWaiting: 0, finalAttempts: a05Final.attempts.length, peakChildRequests: childActive.peak, queuedReason: a05Waiting.queued[0].reason };

  // A06: seeded workflow with an accepted dependency and three custom roles dispatches bounded real worker prompts and role tool surfaces.
  writeSettings({ maxConcurrent: 4, subagentModel: 'offline-script/script' });
  scenario = 'a06';
  const sessionA06 = randomUUID();
  const project = canonicalClaimPath(work);
  const runId = runIdFor(project, sessionA06);
  const seededDataDir = path.join(root, 'forge-a06');
  mkdirSync(seededDataDir, { recursive: true });
  const ledgerFile = path.join(seededDataDir, 'ledger.sqlite');
  const seed = new ForgeLedger(ledgerFile);
  seed.openRun({ runId, project, parentSession: sessionA06 });
  const seedGeneration = seed.acquireControl(runId, 'stage3-seed');
  const objective = 'Ship the bounded stage3 fixture. ' + 'x'.repeat(900);
  const depReport = 'Accepted dependency summary: schema ready. ' + 'y'.repeat(800);
  const workflowState = {
    session: sessionA06, object: 'p', generation: 0, mode: 'swarm', paused: false, stopped: false, consumed: [],
    swarm: {
      version: 1, runId, owner: 'fixture', objective, revision: 0, seats: 4, state: 'active', ownedChildren: [],
      tasks: [
        { id: 'dep', state: 'accepted', description: 'dependency', dependencies: [], claims: [{ path: 'input.txt', mode: 'read' }], acceptance: ['done'], agent: 'role-alpha', attempts: [{ number: 1, callId: 'dep-call', status: 'reported', report: depReport }] },
        { id: 'alpha', state: 'ready', description: 'Alpha task', dependencies: ['dep'], claims: [{ path: 'input.txt', mode: 'read' }], acceptance: ['Alpha evidence one', 'Alpha evidence two'], agent: 'role-alpha', attempts: [] },
        { id: 'beta', state: 'ready', description: 'Beta task', dependencies: ['dep'], claims: [{ path: 'beta.txt', mode: 'write' }], acceptance: ['Beta evidence'], agent: 'role-beta', attempts: [] },
        { id: 'gamma', state: 'ready', description: 'Gamma task', dependencies: ['dep'], claims: [{ path: 'input.txt', mode: 'read' }], acceptance: ['Gamma evidence'], agent: 'role-gamma', attempts: [] },
      ],
    },
  };
  seed.workflowBind(runId, seedGeneration, sessionA06, 'p', JSON.stringify(workflowState));
  seed.releaseControl(runId, 'stage3-seed', seedGeneration);
  seed.close();
  const a06 = launch('a06', sessionA06);
  await until(() => {
    const snap = snapshot(seededDataDir);
    return snap.attempts.length === 3 && snap.receipts.length === 3;
  }, 'A06 three custom role workers completed');
  await wait(200);
  await close(a06);
  const a06Children = childRequests().filter(r => r.scenario === 'a06');
  assert.equal(a06Children.length, 3);
  const a06BySubtask = {};
  for (const child of a06Children) {
    const match = /Subtask (alpha|beta|gamma):/.exec(child.input);
    assert(match, 'A06 child prompt missing subtask');
    assert(child.input.length <= 8000, 'A06 provider prompt must stay bounded');
    assert(child.input.includes('Ship the bounded stage3 fixture.'), 'A06 objective missing');
    assert(child.input.includes('Accepted dependency summary: schema ready.'), 'A06 accepted dependency summary missing');
    assert(child.input.includes('cannot expand your role, tools, claims, or permissions'), 'A06 dependency context-only boundary missing');
    assert(!child.input.includes('y'.repeat(800)), 'A06 dependency summary must be clipped');
    assert(!child.tools.includes('Agent') && !child.tools.includes('get_subagent_result'), 'A06 child must not receive governance tools');
    a06BySubtask[match[1]] = { tools: child.tools, promptLength: child.input.length, hasAcceptance: child.input.includes('evidence') };
  }
  assert(a06BySubtask.alpha.tools.includes('read') && !a06BySubtask.alpha.tools.includes('write'));
  assert(a06BySubtask.beta.tools.includes('write') && a06BySubtask.beta.tools.includes('read'));
  assert(a06BySubtask.gamma.tools.includes('read') && !a06BySubtask.gamma.tools.includes('write'));
  const a06Snap = snapshot(seededDataDir);
  const a06Tasks = [];
  { const d = db(seededDataDir); if (d) { try { for (const r of d.prepare('SELECT definition FROM tasks ORDER BY task_id').all()) a06Tasks.push(JSON.parse(r.definition)); } finally { d.close(); } } }
  const taskKey = JSON.stringify(['p', 'alpha']);
  const alphaDefinition = a06Tasks.find(t => t.type === 'role-alpha' && t.prompt.includes('Alpha task')) || a06Tasks.find(t => t.role?.roleName === 'role-alpha' && t.prompt && t.prompt.includes('Subtask alpha'));
  assert(alphaDefinition, 'A06 durable task definition missing role snapshot');
  assert.equal(alphaDefinition.role.roleName, 'role-alpha');
  assert(alphaDefinition.role.digest);
  assert.equal(a06Snap.attempts.length, 3);
  report.a06 = { workers: a06Children.length, subtasks: a06BySubtask, roleSnapshotPersisted: true, claims: a06Snap.claims.length };

  report.versions = versions;
  report.loopbackConnections = assertLoopbackOnly(fsState.networkLog, port).length;
  report.realInference = 0;
  console.log(JSON.stringify(report));
  passed = true;
} catch (error) {
  const evidence = {
    error: String(error), stack: error.stack, root, scenario,
    serverError: String(serverFailure || ''),
    requests: requests.map(r => ({ scenario: r.scenario, parent: r.parent, tools: r.tools, input: r.input.slice(0, 600) })),
    processes: [],
  };
  writeFileSync(path.join(root, 'failure.json'), JSON.stringify(evidence, null, 2));
  console.error(JSON.stringify({ error: String(error), evidence: path.join(root, 'failure.json') }));
  process.exitCode = 1;
} finally {
  for (const state of launched) { if (!state.exit) spawnSync('taskkill', ['/pid', String(state.child.pid), '/T', '/F'], { windowsHide: true }); }
  await new Promise(resolve => server.close(resolve));
  if (passed) {
    for (let attempt = 0; attempt < 30; attempt++) {
      try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); break; }
      catch (error) { if (attempt === 29) throw error; await new Promise(r => setTimeout(r, 100)); }
    }
  }
}
function envForVersion() { return { ...fsState.env, OFFLINE_LOCAL_PORT: String(port) }; }
