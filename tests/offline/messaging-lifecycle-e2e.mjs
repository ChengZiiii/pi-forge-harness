// Real Pi 1.10.0 offline RPC fixture for the remaining Batch A messaging legs:
//   Q — capacity-queued delivery (queued receipt -> nextTurn envelope on start -> observed/queued)
//   R — controlled background continuation (resume_if_ended on a completed ordinary
//       background agent -> successor fork -> resumed_background envelope -> successor id)
//   S — stop reconciliation (submitted steered message to a running child that is then
//       stopped via the public cross-extension RPC -> unknown receipt, no re-delivery)
// Zero real model inference: a local scripted SSE provider answers every request,
// the network guard allows loopback only, and every usage reports 0 tokens.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, readdirSync, statSync, readFileSync as readFsFile } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createIsolatedEnv, readJsonl } from './hardened-env.mjs';
import { checkVersions } from './version-check.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const pi = process.env.PI_CMD || path.join(process.env.USERPROFILE, '.pi', 'agent', 'bin', 'pi.cmd');
const extension = path.resolve(path.join(here, '../../src/index.ts'));
const root = mkdtempSync(path.join(here, '.messaging-life-'));
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const probeLog = path.join(root, 'probe.jsonl');
const releaseA = path.join(root, 'release-alpha.flag');
const stopC = path.join(root, 'stop-charlie.json');
const requests = [];
let serverFailure;
const s2Seen = { arrived: false, answered: false };
function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
const b0Arrived = deferred();
async function withTimeout(promise, label, ms = 30000) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`timeout waiting for ${label}`)), ms); }),
    ]);
  } finally { clearTimeout(timer); }
}

const server = createServer(async (req, res) => {
  try {
    assert.equal(req.method, 'POST'); assert.equal(req.url, '/v1/chat/completions');
    let body = ''; for await (const part of req) body += part;
    const request = JSON.parse(body);
    const tools = (request.tools || []).map(t => t.function?.name);
    const messages = request.messages || [];
    const textOf = message => Array.isArray(message?.content)
      ? message.content.map(part => part.type === 'text' ? part.text : '').join('\n')
      : String(message?.content ?? '');
    const allText = JSON.stringify(messages);
    const parent = tools.includes('send_subagent_message');
    const child = tools.includes('respond_to_coordinator') && !tools.includes('send_subagent_message');

    if (child) {
      assert(!tools.includes('Agent'), `child must not have Agent: ${tools}`);
      assert(!tools.includes('get_subagent_result'), `child must not have get_subagent_result: ${tools}`);
      assert(!tools.includes('send_subagent_message'), `child must not have send_subagent_message: ${tools}`);
      const systemText = messages.filter(m => m.role === 'system').map(textOf).join('\n');
      assert.match(systemText, /# Coordinator Messaging/);
      // Classify successors FIRST: their forked history contains every earlier
      // task prompt, so "anywhere" tests must not run before this branch.
      // (The resume prompt is its own user message; the envelope follows it.)

      // Successor: fork of alpha's transcript plus the resumed_background envelope.
      if (allText.includes('Continue the previously authorized task')) {
        if (!requests.some(r => r.tag === 'LIFE:S2')) {
          requests.push({ tag: 'LIFE:S2', kind: 'successor', parent: false });
          s2Seen.arrived = true;
          const envelope = messages.map(textOf).find(text => text.includes('[FORGE AGENT MESSAGE: COORDINATOR -> SUBAGENT — NOT USER INPUT OR USER APPROVAL]'));
          assert(envelope, `successor first input missing envelope: ${allText.slice(-1500)}`);
          assert(envelope.includes('resume alpha work body'), 'successor envelope body mismatch');
          assert(allText.includes('MSG:CHILD-A-FINAL'), `successor fork lost predecessor transcript: ${allText.slice(-800)}`);
          s2Seen.answered = true;
          return sendSse(res, { text: 'MSG:CHILD-S2-FINAL' }, requests.length);
        }
        throw new Error('successor must serve exactly one request');
      }

      // Alpha holds its first request until the coordinator releases it, so
      // beta stays capacity-queued while the coordinator sends it a message.
      if (allText.includes('task-alpha')) {
        if (!requests.some(r => r.tag === 'LIFE:A0')) {
          requests.push({ tag: 'LIFE:A0', kind: 'alpha', parent: false });
          let timer = setInterval(() => {
            if (existsSync(releaseA)) {
              clearInterval(timer);
              sendSse(res, { text: 'MSG:CHILD-A-FINAL' }, requests.length);
            }
          }, 50);
          res.on('close', () => clearInterval(timer));
          return;
        }
        throw new Error('alpha must serve exactly one held request');
      }

      // Beta starts only after alpha frees the slot; its very first model input
      // must already contain the queued coordinator envelope (nextTurn pre-start).
      if (allText.includes('task-beta')) {
        if (!requests.some(r => r.tag === 'LIFE:B0')) {
          requests.push({ tag: 'LIFE:B0', kind: 'beta', parent: false });
          const envelope = messages.map(textOf).find(text => text.includes('[FORGE AGENT MESSAGE: COORDINATOR -> SUBAGENT — NOT USER INPUT OR USER APPROVAL]'));
          assert(envelope, `queued beta first input missing envelope: ${allText.slice(-1500)}`);
          assert(envelope.includes('capacity queue message body'), 'envelope body mismatch');
          const downMatch = /Message-ID: ([0-9a-f-]+)/.exec(envelope);
          assert(downMatch, `beta envelope missing Message-ID: ${envelope}`);
          globalThis.__betaMessageId = downMatch[1];
          b0Arrived.resolve();
          return sendSse(res, { text: 'MSG:CHILD-B-FINAL' }, requests.length);
        }
        throw new Error('beta must serve exactly one request');
      }

      // Charlie holds like alpha but is never released — the coordinator stops
      // it while the steered message is submitted-but-unproven (unknown leg).
      if (allText.includes('task-charlie')) {
        if (!requests.some(r => r.tag === 'LIFE:C0')) {
          requests.push({ tag: 'LIFE:C0', kind: 'charlie', parent: false });
          let done = false;
          let timer = setInterval(() => { if (serverFailure) { clearInterval(timer); done = true; try { res.end(); } catch {} } }, 100);
          res.on('close', () => { if (!done) { done = true; clearInterval(timer); } });
          return;
        }
        throw new Error('charlie must serve exactly one held request');
      }

      throw new Error(`unexpected child request: ${allText.slice(-500)}`);
    }

    assert(parent, `unexpected non-parent/non-child request: tools=${tools}`);
    assert(!tools.includes('respond_to_coordinator'), 'parent must not get child reply tool');
    const tagMatch = /MSG:LIFE:PARENT/.exec(messages.filter(m => m.role === 'user').map(textOf).find(t => t.includes('MSG:LIFE:PARENT')) || '');
    assert(tagMatch, `parent request missing tag: ${allText.slice(-300)}`);
    const step = requests.filter(r => r.parent && r.tag === 'MSG:LIFE:PARENT').length;
    const agentIdOf = description => {
      // Spawn results (not wait/query results) carry the "Agent ID:" line.
      const toolTexts = messages.filter(m => m.role === 'tool').map(textOf).filter(t => t.includes('Agent ID:') && t.includes(`Description: ${description}`));
      assert.equal(toolTexts.length, 1, `missing spawn result for ${description}: ${allText.slice(-1200)}`);
      const id = /Agent ID: ([^\s]+)/.exec(toolTexts[0])?.[1];
      assert(id, `no agent id for ${description}: ${toolTexts[0]}`);
      return id;
    };
    const messageReceiptId = () => {
      const accepted = messages.filter(m => m.role === 'tool').map(textOf).filter(t => t.includes('Message accepted:'));
      const last = accepted.at(-1);
      assert(last, `no message receipt in input: ${allText.slice(-1200)}`);
      const id = /Message accepted: ([0-9a-f-]+)/.exec(last)?.[1];
      assert(id, `receipt missing message id: ${last}`);
      return id;
    };

    if (step === 0) {
      requests.push({ tag: 'MSG:LIFE:PARENT', parent: true, step, tools });
      return sendSse(res, {
        toolCalls: [
          { name: 'Agent', args: { prompt: 'MSG:LIFE task-alpha: hold and finish when released', description: 'life worker alpha', subagent_type: 'msg-worker', model: 'offline-script/script', run_in_background: true } },
          { name: 'Agent', args: { prompt: 'MSG:LIFE task-beta: finish promptly', description: 'life worker beta', subagent_type: 'msg-worker', model: 'offline-script/script', run_in_background: true } },
        ],
      }, requests.length);
    }
    if (step === 1) {
      // Exactly one of the two spawns must be capacity-queued; that is beta.
      const queuedTexts = messages.filter(m => m.role === 'tool').map(textOf).filter(t => t.includes('Agent queued in background'));
      const startedTexts = messages.filter(m => m.role === 'tool').map(textOf).filter(t => t.includes('Agent started in background'));
      assert.equal(queuedTexts.length, 1, `expected one queued spawn: ${allText.slice(-1500)}`);
      assert.equal(startedTexts.length, 1, `expected one running spawn: ${allText.slice(-1500)}`);
      const betaId = agentIdOf('life worker beta');
      requests.push({ tag: 'MSG:LIFE:PARENT', parent: true, step, betaId });
      return sendSse(res, { tool: 'send_subagent_message', args: { agent_id: betaId, summary: 'capq', message: 'capacity queue message body', resume_if_ended: false } }, requests.length);
    }
    if (step === 2) {
      const receipt = messages.filter(m => m.role === 'tool').map(textOf).find(t => t.includes('Message accepted:'));
      assert.match(receipt, /phase=queued/, `send to queued beta must report phase=queued: ${receipt}`);
      assert.match(receipt, /delivery=queued/, `send to queued beta must report delivery=queued: ${receipt}`);
      const mB = messageReceiptId();
      requests.push({ tag: 'MSG:LIFE:PARENT', parent: true, step, mB });
      return sendSse(res, { tool: 'get_subagent_result', args: { agent_id: /agent=(\S+)/.exec(receipt)?.[1], message_id: mB } }, requests.length);
    }
    if (step === 3) {
      const query = messages.filter(m => m.role === 'tool').map(textOf).find(t => t.includes('direction=down'));
      assert.match(query, /phase=queued/, `query while queued must stay phase=queued: ${query}`);
      // Release alpha; its slot lets beta start and receive the envelope nextTurn.
      writeFileSync(releaseA, 'release\n');
      requests.push({ tag: 'MSG:LIFE:PARENT', parent: true, step });
      await withTimeout(b0Arrived.promise, 'beta first request with envelope');
      return sendSse(res, { tool: 'get_subagent_result', args: { agent_id: /agent=(\S+)/.exec(query)?.[1], wait: true } }, requests.length);
    }
    if (step === 4) {
      const waitResult = messages.filter(m => m.role === 'tool').map(textOf).find(t => t.includes('MSG:CHILD-B-FINAL'));
      assert(waitResult, `wait=true must return beta final: ${allText.slice(-1500)}`);
      const mB = requests.filter(r => r.parent).at(-1).mB ?? messageReceiptId();
      requests.push({ tag: 'MSG:LIFE:PARENT', parent: true, step });
      return sendSse(res, { tool: 'get_subagent_result', args: { agent_id: /agent=(\S+)/.exec(waitResult)?.[1] || agentIdOf('life worker beta'), message_id: mB } }, requests.length);
    }
    if (step === 5) {
      const mB = requests.filter(r => r.parent && r.mB).at(-1).mB;
      const query = messages.filter(m => m.role === 'tool').map(textOf).findLast(t => t.includes(`Message accepted: ${mB}`) && t.includes('direction=down'));
      assert.match(query, /phase=observed/, `beta message must be observed after start: ${query}`);
      requests.push({ tag: 'MSG:LIFE:PARENT', parent: true, step });
      // Leg R pre-check: the old completed result stays retrievable.
      return sendSse(res, { tool: 'get_subagent_result', args: { agent_id: agentIdOf('life worker alpha') } }, requests.length);
    }
    if (step === 6) {
      const oldResult = messages.filter(m => m.role === 'tool').map(textOf).find(t => t.includes('MSG:CHILD-A-FINAL'));
      assert(oldResult, `alpha old result must remain queryable: ${allText.slice(-1500)}`);
      requests.push({ tag: 'MSG:LIFE:PARENT', parent: true, step });
      return sendSse(res, { tool: 'send_subagent_message', args: { agent_id: agentIdOf('life worker alpha'), summary: 'resume', message: 'resume alpha work body', resume_if_ended: true } }, requests.length);
    }
    if (step === 7) {
      const receipt = messages.filter(m => m.role === 'tool').map(textOf).filter(t => t.includes('Message accepted:')).at(-1);
      assert.match(receipt, /successor=[0-9a-f-]+/, `resume receipt must name a successor: ${receipt}`);
      requests.push({ tag: 'MSG:LIFE:PARENT', parent: true, step, successor: /successor=(\S+)/.exec(receipt)?.[1] });
      // Wait until the successor actually consumed its envelope before querying.
      await withTimeout(waitFor(() => s2Seen.answered, 'successor answered'), 'successor answered');
      const mR = messageReceiptId();
      return sendSse(res, { tool: 'get_subagent_result', args: { agent_id: agentIdOf('life worker alpha'), message_id: mR } }, requests.length);
    }
    if (step === 8) {
      const query = messages.filter(m => m.role === 'tool').map(textOf).findLast(t => t.includes('delivery=resumed_background'));
      assert.match(query, /phase=observed/, `resume message must be observed: ${query}`);
      const successorId = requests.filter(r => r.parent && r.successor).at(-1).successor;
      assert.match(query, new RegExp(`successor=${successorId}`), 'query must repeat the successor id');
      requests.push({ tag: 'MSG:LIFE:PARENT', parent: true, step });
      // Leg S: spawn charlie once the successor settled so the slot is free.
      await withTimeout(waitFor(() => s2Seen.answered && recordSettled(path.join(root, 'forge', 'ledger.sqlite'), successorId), 'successor settled'), 'successor settled');
      return sendSse(res, { tool: 'Agent', args: { prompt: 'MSG:LIFE task-charlie: hold until stopped', description: 'life worker charlie', subagent_type: 'msg-worker', model: 'offline-script/script', run_in_background: true } }, requests.length);
    }
    if (step === 9) {
      const charlieId = agentIdOf('life worker charlie');
      const started = messages.filter(m => m.role === 'tool').map(textOf).find(t => t.includes('Description: life worker charlie'));
      assert.match(started, /Agent started in background/, 'charlie must start running, not queue');
      requests.push({ tag: 'MSG:LIFE:PARENT', parent: true, step, charlieId });
      // Send only after charlie's session actually started, so the message is
      // steered into a running child (the stop leg needs submitted, not queued).
      await withTimeout(waitFor(() => requests.some(r => r.tag === 'LIFE:C0'), 'charlie started'), 'charlie started');
      await wait(400);
      return sendSse(res, { tool: 'send_subagent_message', args: { agent_id: charlieId, summary: 'hold', message: 'hold msg for stop leg', resume_if_ended: false } }, requests.length);
    }
    if (step === 10) {
      const receipt = messages.filter(m => m.role === 'tool').map(textOf).filter(t => t.includes('Message accepted:')).at(-1);
      assert.match(receipt, /phase=submitted/, `send to running charlie must be submitted: ${receipt}`);
      assert.match(receipt, /delivery=steered/, `send to running charlie must be steered: ${receipt}`);
      const charlieId = requests.filter(r => r.parent && r.charlieId).at(-1).charlieId;
      requests.push({ tag: 'MSG:LIFE:PARENT', parent: true, step, mC: messageReceiptId(), charlieId });
      // Stop charlie through the public cross-extension RPC while the steered
      // message sits submitted-but-unproven, then wait for the stop to settle.
      writeFileSync(stopC, JSON.stringify({ agentId: charlieId }));
      await withTimeout(waitFor(() => readJsonl(probeLog).some(row => row.type === 'stop_result'), 'rpc stop result'), 'rpc stop result');
      return sendSse(res, { tool: 'get_subagent_result', args: { agent_id: charlieId, wait: true } }, requests.length);
    }
    if (step === 11) {
      const { charlieId, mC } = requests.filter(r => r.parent && r.mC).at(-1);
      requests.push({ tag: 'MSG:LIFE:PARENT', parent: true, step });
      return sendSse(res, { tool: 'get_subagent_result', args: { agent_id: charlieId, message_id: mC } }, requests.length);
    }
    if (step >= 12) {
      if (!requests.some(r => r.parent && r.step === 12)) {
        const query = messages.filter(m => m.role === 'tool').map(textOf).find(t => t.includes('Message not accepted') || t.includes('unknown'));
        assert(query, `stopped charlie message must be queryable as unknown: ${allText.slice(-1500)}`);
        assert.match(query, /stopped before delivery/, `unknown reason must explain the stop: ${query}`);
        assert.doesNotMatch(query, /hold msg for stop leg/, 'receipts must not leak message bodies');
        requests.push({ tag: 'MSG:LIFE:PARENT', parent: true, step: 12 });
      } else {
        requests.push({ tag: 'MSG:LIFE:PARENT', parent: true, step });
      }
      return sendSse(res, { text: 'MSG:LIFE-DONE' }, requests.length);
    }
    throw new Error(`unexpected parent step ${step}`);
  } catch (error) {
    serverFailure = error;
    // A retry of a failed step lands here a second time; never crash the
    // fixture process on an already-errored/ended response.
    try { if (!res.headersSent) res.writeHead(500); if (!res.writableEnded) res.end(String(error)); } catch {}
  }
});
async function waitFor(test, label, timeout = 30000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (serverFailure) throw serverFailure;
    if (test()) return true;
    await wait(40);
  }
  throw new Error(`timeout waiting for ${label}`);
}
/** True once the given dispatch attempt row is terminal in the forge ledger. */
function recordSettled(ledgerFile, agentId) {
  if (!existsSync(ledgerFile)) return false;
  let db;
  try {
    db = new DatabaseSync(ledgerFile, { readOnly: true });
    const row = db.prepare('SELECT state FROM attempts WHERE dispatch_id = ?').get(agentId);
    return !!row && ['reported', 'not-started'].includes(String(row.state));
  } catch { return false; }
  finally { try { db?.close(); } catch {} }
}
function sendSse(res, response, count) {
  const id = `fixture-${count}`;
  const calls = response.toolCalls ?? (response.tool ? [{ name: response.tool, args: response.args }] : undefined);
  const delta = calls
    ? { tool_calls: calls.map((call, i) => ({ index: i, id: `call-${count}-${i}`, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } })) }
    : { content: response.text };
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: {}, finish_reason: calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })}\n\n`);
  res.end('data: [DONE]\n\n');
}
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const fsState = createIsolatedEnv(root, { port });
const agent = fsState.agent, work = path.join(root, 'work');
mkdirSync(work, { recursive: true });
mkdirSync(path.join(agent, 'agents'), { recursive: true });
writeFileSync(path.join(work, 'local.txt'), 'local-content\n');
// No tools: field keeps the full built-in surface, so the reply port is
// eligible for every child in this fixture.
writeFileSync(path.join(agent, 'agents', 'msg-worker.md'), '---\nname: msg-worker\ndescription: Messaging lifecycle worker role\nextensions: false\nskills: false\n---\nYou are an offline messaging worker. Do the assigned task.\n');
writeFileSync(path.join(agent, 'models.json'), JSON.stringify({ providers: { 'offline-script': { baseUrl: `http://127.0.0.1:${port}/v1`, api: 'openai-completions', apiKey: 'fixture-only', models: [{ id: 'script', name: 'Script', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 512 }] } } }));
// async join keeps every spawn an ordinary background agent (no smart-batch
// terminal semantics), which messaging continuation is allowed to resume.
writeFileSync(path.join(agent, 'forgeharness.json'), JSON.stringify({ subagentModel: 'offline-script/script', maxConcurrent: 1, defaultJoinMode: 'async' }));
const probeExtension = path.join(root, 'life-probe.mjs');
writeFileSync(probeExtension, `import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
export default function(pi) {
  const log = entry => appendFileSync(process.env.MSG_PROBE_LOG, JSON.stringify(entry) + '\\n');
  pi.on('message_end', event => {
    const message = event?.message;
    if (message?.role === 'custom') log({ type: 'probe_custom', customType: message.customType, details: message.details });
  });
  const timer = setInterval(() => {
    try {
      const file = process.env.MSG_STOP_FILE;
      if (!file || !existsSync(file)) return;
      const body = JSON.parse(readFileSync(file, 'utf8'));
      if (body.done) return;
      const api = globalThis[Symbol.for('pi-subagents:api')];
      if (!api?.rpc?.stop) return;
      writeFileSync(file, JSON.stringify({ ...body, done: true }));
      log({ type: 'stop_issued', agentId: body.agentId });
      Promise.resolve(api.rpc.stop({ agentId: body.agentId }))
        .then(() => log({ type: 'stop_result', ok: true }))
        .catch(error => log({ type: 'stop_result', ok: false, error: String(error) }));
    } catch { /* probe must never break the host */ }
  }, 40);
  process.on('exit', () => clearInterval(timer));
}
`);
const env = { ...fsState.env, MSG_PROBE_LOG: probeLog, MSG_STOP_FILE: stopC };
const launched = [];
function launch(session) {
  const args = ['--mode', 'rpc', '--session-id', session, '--offline', '--approve', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--tools', 'read,write,edit,bash,Agent,get_subagent_result,steer_subagent,send_subagent_message,computer_status', '--provider', 'offline-script', '--model', 'script', '--extension', extension, '--extension', probeExtension];
  const quoted = [pi, ...args].map(v => `"${v.replaceAll('"', '""')}"`).join(' ');
  const child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoted}"`], { cwd: work, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: true });
  const state = { child, records: [], stderr: '', exit: undefined }; launched.push(state);
  let buffer = '';
  child.stdout.on('data', chunk => {
    buffer += chunk.toString(); let n;
    while ((n = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, n).trim(); buffer = buffer.slice(n + 1); if (!line) continue;
      try { state.records.push(JSON.parse(line)); } catch { state.stderr += `\ninvalid RPC: ${line}`; }
    }
  });
  child.stderr.on('data', chunk => { state.stderr += chunk; });
  child.on('error', event => { state.stderr += String(event); });
  child.on('exit', (code, signal) => { state.exit = { code, signal }; });
  state.send = command => child.stdin.write(JSON.stringify(command) + '\n');
  return state;
}
async function until(test, label, timeout = 60000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (serverFailure) throw serverFailure;
    const value = await test();
    if (value) return value;
    await wait(50);
  }
  throw new Error(`timeout waiting for ${label}`);
}
function textOf(event) {
  return (event?.result?.content || []).map(part => part.text ?? '').join('\n') || JSON.stringify(event?.result || '');
}
function snapshotMessages() {
  const file = path.join(root, 'forge', 'ledger.sqlite');
  if (!existsSync(file)) return [];
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare('SELECT message_id, parent_session, direction, agent_id, attempt, seq, phase, delivery, in_reply_to, reason, successor_agent_id FROM messages ORDER BY direction, seq').all();
  } finally { db.close(); }
}
function snapshotAttempts() {
  const file = path.join(root, 'forge', 'ledger.sqlite');
  if (!existsSync(file)) return [];
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare('SELECT dispatch_id, task_id, attempt, child_id, state, stopped FROM attempts ORDER BY rowid').all();
  } finally { db.close(); }
}
try {
  const versions = checkVersions(pi, env, path.join(root, 'coverage'));
  const state = launch('life-session-1');
  const before = state.records.length;
  state.send({ id: 'MSG:LIFE:PARENT', type: 'prompt', message: 'MSG:LIFE:PARENT run the lifecycle scenario' });
  await until(() => state.records.slice(before).some(event => event.type === 'agent_settled') || state.exit, 'parent settlement');
  assert(!state.exit, `Pi exited: ${state.stderr}`);
  assert(!state.records.slice(before).some(event => event.type === 'extension_error'), `extension error: ${JSON.stringify(state.records.filter(event => event.type === 'extension_error'))} ${state.stderr}`);

  const toolCalls = state.records.slice(before).filter(event => event.type === 'tool_execution_end');
  const byTool = name => toolCalls.filter(event => event.toolName === name);
  const fails = toolCalls.filter(event => event.isError);
  assert.deepEqual(fails.map(event => ({ tool: event.toolName, result: textOf(event).slice(0, 300) })), [], `no tool call may fail: ${JSON.stringify(fails.map(event => ({ tool: event.toolName, result: textOf(event).slice(0, 300) })))}`);

  const sendCalls = byTool('send_subagent_message');
  assert.equal(sendCalls.length, 3, `expected three sends: ${sendCalls.map(event => textOf(event).slice(0, 120))}`);
  assert.match(textOf(sendCalls[0]), /phase=queued/);
  assert.match(textOf(sendCalls[0]), /delivery=queued/);
  assert.match(textOf(sendCalls[1]), /successor=[0-9a-f-]+/);
  assert.match(textOf(sendCalls[2]), /phase=submitted/);
  assert.match(textOf(sendCalls[2]), /delivery=steered/);

  const messageQueries = byTool('get_subagent_result').filter(event => /direction=down/.test(textOf(event)));
  assert.equal(messageQueries.length, 4, `expected four message queries: ${messageQueries.map(event => textOf(event).slice(0, 120))}`);
  assert.match(textOf(messageQueries[0]), /phase=queued/);
  assert.match(textOf(messageQueries[1]), /phase=observed/);
  assert.match(textOf(messageQueries[2]), /phase=observed/);
  assert.match(textOf(messageQueries[2]), /delivery=resumed_background/);
  assert.match(textOf(messageQueries[2]), /successor=[0-9a-f-]+/);
  assert.match(textOf(messageQueries[3]), /unknown/);
  assert.match(textOf(messageQueries[3]), /stopped before delivery/);

  // Stop leg hygiene: the RPC stop went through the public API and the child never got a second request.
  const stopRows = readJsonl(probeLog).filter(row => row.type === 'stop_issued' || row.type === 'stop_result');
  assert(stopRows.some(row => row.type === 'stop_issued'), 'probe never issued the rpc stop');
  assert(stopRows.some(row => row.type === 'stop_result' && row.ok === true), `rpc stop did not succeed: ${JSON.stringify(stopRows)}`);
  assert.equal(requests.filter(r => r.kind === 'charlie').length, 1, 'stopped charlie must not get a second provider request');

  const messages = snapshotMessages();
  const down = messages.filter(row => row.direction === 'down');
  const up = messages.filter(row => row.direction === 'up');
  assert.equal(down.length, 3, `expected three down messages: ${JSON.stringify(messages)}`);
  assert.equal(up.length, 0, 'no child replies were sent in this scenario');
  const queuedRow = down.find(row => row.phase === 'observed' && row.delivery === 'queued');
  assert(queuedRow, `queued-delivery row missing: ${JSON.stringify(messages)}`);
  const resumeRow = down.find(row => row.delivery === 'resumed_background');
  assert(resumeRow, `resumed_background row missing: ${JSON.stringify(messages)}`);
  assert.equal(resumeRow.phase, 'observed');
  assert.match(resumeRow.successor_agent_id ?? '', /^[0-9a-f-]+$/, 'resume row must carry the successor id');
  const unknownRow = down.find(row => row.phase === 'unknown');
  assert(unknownRow, `unknown row missing: ${JSON.stringify(messages)}`);
  assert.match(unknownRow.reason ?? '', /stopped before delivery/);
  assert(!JSON.stringify(messages).includes('capacity queue message body'), 'ledger must not store message bodies');
  assert(!JSON.stringify(messages).includes('resume alpha work body'), 'ledger must not store message bodies');
  assert(!JSON.stringify(messages).includes('hold msg for stop leg'), 'ledger must not store message bodies');

  const network = readJsonl(fsState.networkLog);
  for (const row of network) {
    assert.equal(row.kind, 'allowed-loopback');
    assert.equal(row.port, port);
  }
  for (const event of state.records.filter(item => item.type === 'message_end' && item.message?.role === 'assistant')) {
    assert.equal(event.message.provider, 'offline-script');
    assert.equal(event.message.usage.totalTokens, 0);
  }
  assert(requests.some(r => r.tag === 'MSG:LIFE:PARENT' && r.step === 12), 'parent scenario must reach the final step');
  console.log(JSON.stringify({
    versions,
    agentId: /Agent ID: ([^\s]+)/.exec(textOf(byTool('Agent')[0]))?.[1],
    toolSequence: toolCalls.map(event => event.toolName),
    queued: { phase: queuedRow.phase, delivery: queuedRow.delivery },
    resume: { phase: resumeRow.phase, delivery: resumeRow.delivery, successor: resumeRow.successor_agent_id },
    stop: { phase: unknownRow.phase, reason: (unknownRow.reason ?? '').slice(0, 80) },
    providerRequests: requests.length,
    parentRequests: requests.filter(r => r.parent).length,
    childRequests: requests.filter(r => r.parent === false).length,
    realModelRequests: 0,
    tokens: 0,
    outboundNonLoopback: 0,
  }));
  state.child.stdin.end();
  await until(() => state.exit, 'Pi exit', 20000);
  assert.equal(state.exit.code, 0, state.stderr);
} catch (error) {
  console.error(JSON.stringify({
    error: String(error),
    stderr: launched.map(state => state.stderr),
    requests,
    probe: readJsonl(probeLog),
    calls: launched.map(state => state.records.filter(event => event.type === 'tool_execution_end').map(event => ({ tool: event.toolName, isError: event.isError, result: textOf(event).slice(0, 900) }))),
    eventTypes: launched.map(state => state.records.map(event => event.type + (event.message?.role ? ':' + event.message.role : ''))),
    recent: launched.map(state => state.records.slice(-10)),
    messages: snapshotMessages(),
    attempts: snapshotAttempts(),
    sessionFiles: (() => { try { const dir = path.join(root, 'sessions'); const out = []; for (const f of readdirSync(dir, { recursive: true })) { const fp = path.join(dir, f); try { if (statSync(fp).isFile() && f.endsWith('.jsonl')) out.push({ file: f, tail: readFsFile(fp, 'utf8').trim().split('\n').slice(-6).map(l => l.slice(0, 220)) }); } catch {} } return out; } catch (e) { return String(e); } })(),
    extensionErrors: launched.flatMap(state => state.records.filter(event => event.type === 'extension_error')),
  }));
  throw error;
} finally {
  try { writeFileSync(releaseA, 'release\n'); } catch {}
  for (const state of launched) if (state.child.exitCode === null) spawnSync('taskkill', ['/pid', String(state.child.pid), '/T', '/F'], { windowsHide: true });
  await new Promise(resolve => server.close(resolve));
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}
