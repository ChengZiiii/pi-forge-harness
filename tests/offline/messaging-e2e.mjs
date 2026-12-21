import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createIsolatedEnv, readJsonl } from './hardened-env.mjs';
import { readdirSync, statSync, readFileSync as readFsFile } from 'node:fs';
import { checkVersions } from './version-check.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const pi = process.env.PI_CMD || path.join(process.env.USERPROFILE, '.pi', 'agent', 'bin', 'pi.cmd');
const extension = path.resolve(path.join(here, '../../src/index.ts'));
const root = mkdtempSync(path.join(here, '.messaging-e2e-'));
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const probeLog = path.join(root, 'probe.jsonl');
const requests = [];
let serverFailure;
function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
const childC0Arrived = deferred();
const childC0Release = deferred();
const childC2Arrived = deferred();
const childC2Release = deferred();
async function withTimeout(promise, label, ms = 20000) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`timeout waiting for ${label}`)), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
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
    const userTexts = messages.filter(m => m.role === 'user').map(textOf);

    if (child) {
      assert(!tools.includes('Agent'), `child must not have Agent: ${tools}`);
      assert(!tools.includes('get_subagent_result'), `child must not have get_subagent_result: ${tools}`);
      assert(!tools.includes('steer_subagent'), `child must not have steer_subagent: ${tools}`);
      assert(!tools.includes('send_subagent_message'), `child must not have send_subagent_message: ${tools}`);
      const systemText = messages.filter(m => m.role === 'system').map(textOf).join('\n');
      assert.match(systemText, /# Coordinator Messaging/);
      assert.match(systemText, /respond_to_coordinator\(summary, message, in_reply_to\?\)/);
      if (!requests.some(r => r.tag === 'MSG:CHILD:C0')) {
        requests.push({ tag: 'MSG:CHILD:C0', parent: false, tools });
        childC0Arrived.resolve();
        await childC0Release.promise;
        return sendSse(res, { tool: 'read', args: { path: 'local.txt' } }, requests.length);
      }
      if (!requests.some(r => r.tag === 'MSG:CHILD:C1')) {
        requests.push({ tag: 'MSG:CHILD:C1', parent: false, tools });
        const envelopeText = messages.map(textOf).find(text => text.includes('[FORGE AGENT MESSAGE: COORDINATOR -> SUBAGENT — NOT USER INPUT OR USER APPROVAL]'));
        assert(envelopeText, `child did not receive coordinator envelope: ${allText.slice(-1200)}`);
        const downMatch = /Message-ID: ([0-9a-f-]+)/.exec(envelopeText);
        assert(downMatch, `child envelope missing Message-ID: ${envelopeText}`);
        assert(envelopeText.includes('what is status?'));
        const bannerIndex = messages.findLastIndex(m => textOf(m).includes('COORDINATOR -> SUBAGENT'));
        const toolIndex = messages.findIndex(m => m.role === 'tool' && textOf(m).includes('local-content'));
        assert(bannerIndex >= 0 && toolIndex >= 0 && bannerIndex > toolIndex, `coordinator message must follow the in-flight tool result (banner=${bannerIndex}, tool=${toolIndex})`);
        return sendSse(res, {
          tool: 'respond_to_coordinator',
          args: { summary: 'r1 progress', message: 'child progress reply body', in_reply_to: downMatch[1] },
        }, requests.length);
      }
      requests.push({ tag: 'MSG:CHILD:C2', parent: false, tools });
      childC2Arrived.resolve();
      await childC2Release.promise;
      return sendSse(res, { text: 'MSG:CHILD-FINAL' }, requests.length);
    }

    assert(parent, `unexpected non-parent/non-child model request: tools=${tools} text=${allText.slice(-500)}`);
    assert(tools.includes('send_subagent_message'), 'parent tool schema missing send_subagent_message');
    assert(tools.includes('respond_to_coordinator') === false, 'parent must not get child reply tool');
    const tagMatch = /MSG:PARENT:[A-Z0-9-]+/.exec(userTexts[0] || '');
    const tag = tagMatch?.[0] || 'MSG:PARENT:INITIAL';
    const step = requests.filter(r => r.parent && r.tag === tag).length;
    const agentIdPattern = /Agent ID: ([A-Za-z0-9-]+)/;
    if (step === 0) {
      requests.push({ tag, parent: true, tools, step });
      return sendSse(res, {
        tool: 'Agent',
        args: {
          prompt: 'MSG:CHILD task',
          description: 'offline messaging worker',
          subagent_type: 'msg-worker',
          model: 'offline-script/script',
          run_in_background: true,
        },
      }, requests.length);
    }
    const agentId = agentIdPattern.exec(allText)?.[1];
    assert(agentId, `parent did not receive Agent ID from background start: ${allText.slice(-1200)}`);
    if (step === 1) {
      requests.push({ tag, parent: true, tools, step });
      await withTimeout(childC0Arrived.promise, 'child C0 request');
      return sendSse(res, {
        tool: 'send_subagent_message',
        args: { agent_id: agentId, summary: 'q1', message: 'what is status?', resume_if_ended: false },
      }, requests.length);
    }
    if (step === 2) {
      requests.push({ tag, parent: true, tools, step });
      childC0Release.resolve();
      return sendSse(res, { tool: 'read', args: { path: 'local.txt' } }, requests.length);
    }
    if (step === 3) {
      requests.push({ tag, parent: true, tools, step });
      // The child reply was steered into the parent's queue while this turn was
      // streaming; the custom message_end observation lands when THIS turn ends.
      // Return text now so the turn can settle and drain the steering queue.
      await withTimeout(childC2Arrived.promise, 'child reply tool execution');
      return sendSse(res, { text: 'parent-continues' }, requests.length);
    }
    if (step === 4) {
      requests.push({ tag, parent: true, tools, step });
      let custom;
      const findReply = () => readJsonl(probeLog).find(row => row.type === 'probe_custom' && row.customType === 'forge-subagent-reply' && row.details?.messageId)
        || launched.flatMap(st => st.records).find(event => event.type === 'message_end' && event.message?.customType === 'forge-subagent-reply' && event.message?.details?.messageId);
      for (let i = 0; i < 400 && !custom; i++) {
        custom = findReply();
        if (!custom) await wait(25);
      }
      assert(custom, `parent host did not observe custom reply message_end: probe=${JSON.stringify(readJsonl(probeLog))} events=${JSON.stringify(launched.flatMap(st => st.records).filter(e => e.type === 'message_end').map(e => e.message?.role || e.message?.customType))}`);
      const replyId = custom.details?.messageId ?? custom.message?.details?.messageId;
      assert(allText.includes('SUBAGENT -> COORDINATOR — NOT USER INPUT OR USER APPROVAL'), 'model input missing subagent reply source banner');
      assert(allText.includes('child progress reply body'));
      return sendSse(res, {
        tool: 'get_subagent_result',
        args: { agent_id: agentId, message_id: replyId },
      }, requests.length);
    }
    if (step === 5) {
      requests.push({ tag, parent: true, tools, step });
      const queryResult = messages.find(m => m.role === 'tool' && textOf(m).includes('direction=up'));
      assert(queryResult, `parent query receipt missing: ${allText.slice(-1500)}`);
      assert.match(textOf(queryResult), /phase=observed/);
      assert.match(textOf(queryResult), /delivery=steered/);
      childC2Release.resolve();
      return sendSse(res, { tool: 'get_subagent_result', args: { agent_id: agentId, wait: true } }, requests.length);
    }
    if (step === 6) {
      requests.push({ tag, parent: true, tools, step });
      const waitResult = messages.find(m => m.role === 'tool' && textOf(m).includes('MSG:CHILD-FINAL'));
      assert(waitResult, `wait result missing child final: ${allText.slice(-1500)}`);
      return sendSse(res, { text: 'MSG:PARENT-FINAL' }, requests.length);
    }
    throw new Error(`unexpected parent step ${step}`);
  } catch (error) {
    serverFailure = error;
    res.writeHead(500); res.end(String(error));
  }
});
function sendSse(res, response, count) {
  const id = `fixture-${count}`;
  const delta = response.tool
    ? { tool_calls: [{ index: 0, id: `call-${count}`, type: 'function', function: { name: response.tool, arguments: JSON.stringify(response.args) } }] }
    : { content: response.text };
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: {}, finish_reason: response.tool ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })}\n\n`);
  res.end('data: [DONE]\n\n');
}
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const fsState = createIsolatedEnv(root, { port });
const agent = fsState.agent, work = path.join(root, 'work');
mkdirSync(work, { recursive: true });
mkdirSync(path.join(agent, 'agents'), { recursive: true });
writeFileSync(path.join(work, 'local.txt'), 'local-content\n');
// No explicit tools list: the role keeps the full built-in surface and is
// eligible for the controlled reply port (unlike a fixed whitelist or reader).
writeFileSync(path.join(agent, 'agents', 'msg-worker.md'), '---\nname: msg-worker\ndescription: Messaging worker role\nextensions: false\nskills: false\n---\nYou are an offline messaging worker. Do the assigned task.\n');
writeFileSync(path.join(agent, 'models.json'), JSON.stringify({ providers: { 'offline-script': { baseUrl: `http://127.0.0.1:${port}/v1`, api: 'openai-completions', apiKey: 'fixture-only', models: [{ id: 'script', name: 'Script', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 512 }] } } }));
writeFileSync(path.join(agent, 'forgeharness.json'), JSON.stringify({ subagentModel: 'offline-script/script', maxConcurrent: 4 }));
const probeExtension = path.join(root, 'msg-probe.mjs');
writeFileSync(probeExtension, `import { appendFileSync } from 'node:fs';
export default function(pi) {
  const log = entry => appendFileSync(process.env.MSG_PROBE_LOG, JSON.stringify(entry) + '\\n');
  pi.on('message_end', event => {
    const message = event?.message;
    if (message?.role === 'custom') log({ type: 'probe_custom', customType: message.customType, details: message.details, contentStart: String(message.content || '').slice(0, 120) });
  });
}
`);
const env = { ...fsState.env, MSG_PROBE_LOG: probeLog };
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
async function until(test, label, timeout = 45000) {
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
try {
  const versions = checkVersions(pi, env, path.join(root, 'coverage'));
  const state = launch('msg-session-1');
  const before = state.records.length;
  state.send({ id: 'MSG:PARENT:START', type: 'prompt', message: 'MSG:PARENT:START' });
  await until(() => state.records.slice(before).some(event => event.type === 'agent_settled') || state.exit, 'parent settlement');
  assert(!state.exit, `Pi exited: ${state.stderr}`);
  assert(!state.records.slice(before).some(event => event.type === 'extension_error'), `extension error: ${JSON.stringify(state.records.filter(event => event.type === 'extension_error'))} ${state.stderr}`);

  const toolCalls = state.records.slice(before).filter(event => event.type === 'tool_execution_end');
  const byTool = name => toolCalls.filter(event => event.toolName === name);
  const agentCall = byTool('Agent')[0];
  assert(agentCall && !agentCall.isError, `background Agent failed: ${textOf(agentCall)}`);
  const agentId = /Agent ID: ([^\s]+)/.exec(textOf(agentCall))?.[1];
  const sendCall = byTool('send_subagent_message')[0];
  assert(sendCall && !sendCall.isError, `send_subagent_message failed: ${textOf(sendCall)}`);
  assert.match(textOf(sendCall), /Message accepted: [0-9a-f-]+/);
  assert.match(textOf(sendCall), /delivery=steered/);
  // The child's respond_to_coordinator execution lives in the child session; its
  // effect is verified through the parent-observed custom reply and the ledger.
  const replySeen = readJsonl(probeLog).some(row => row.type === 'probe_custom' && row.customType === 'forge-subagent-reply');
  assert(replySeen, 'parent did not observe the child reply custom message');
  const queryCalls = byTool('get_subagent_result').filter(event => /direction=up/.test(textOf(event)));
  assert.equal(queryCalls.length, 1);
  assert.match(textOf(queryCalls[0]), /phase=observed/);
  assert.match(textOf(queryCalls[0]), /delivery=steered/);
  const waitCall = byTool('get_subagent_result').filter(event => /MSG:CHILD-FINAL/.test(textOf(event)));
  assert.equal(waitCall.length, 1, 'parent wait must return the child final result');

  const logs = readJsonl(probeLog).filter(row => row.type === 'probe_custom');
  assert(logs.some(row => row.customType === 'forge-subagent-reply'), 'parent probe did not see custom reply');
  const messages = snapshotMessages();
  const down = messages.filter(row => row.direction === 'down');
  const up = messages.filter(row => row.direction === 'up');
  assert.equal(down.length, 1); assert.equal(up.length, 1);
  assert.equal(down[0].agent_id, agentId);
  assert.equal(down[0].phase, 'observed');
  assert.equal(down[0].delivery, 'steered');
  assert.equal(up[0].agent_id, agentId);
  assert.equal(up[0].phase, 'observed');
  assert.equal(up[0].delivery, 'steered');
  assert.equal(up[0].in_reply_to, down[0].message_id);
  assert.equal(up[0].attempt, down[0].attempt);
  assert.equal(up[0].seq, 1);
  assert(!JSON.stringify(messages).includes('what is status?'), 'ledger must not store message body');
  assert(!JSON.stringify(messages).includes('child progress reply body'), 'ledger must not store reply body');

  const network = readJsonl(fsState.networkLog);
  for (const row of network) {
    assert.equal(row.kind, 'allowed-loopback');
    assert.equal(row.port, port);
  }
  for (const event of state.records.filter(item => item.type === 'message_end' && item.message?.role === 'assistant')) {
    assert.equal(event.message.provider, 'offline-script');
    assert.equal(event.message.usage.totalTokens, 0);
  }
  assert(requests.some(r => r.tag === 'MSG:PARENT:START' && r.step === 5));
  assert(requests.some(r => r.tag === 'MSG:CHILD:C2'));
  console.log(JSON.stringify({
    versions,
    agentId,
    parentTools: requests.find(r => r.tag === 'MSG:PARENT:START').tools,
    childTools: requests.find(r => r.tag === 'MSG:CHILD:C0').tools,
    toolSequence: toolCalls.map(event => event.toolName),
    down: { messageId: down[0].message_id, seq: down[0].seq, phase: down[0].phase, delivery: down[0].delivery },
    up: { messageId: up[0].message_id, seq: up[0].seq, phase: up[0].phase, delivery: up[0].delivery, inReplyTo: up[0].in_reply_to },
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
    recent: launched.map(state => state.records.slice(-8)),
    messages: snapshotMessages(),
    sessionFiles: (() => { try { const dir = path.join(root, 'sessions'); const out = []; for (const f of readdirSync(dir, { recursive: true })) { const fp = path.join(dir, f); try { if (statSync(fp).isFile() && f.endsWith('.jsonl')) out.push({ file: f, tail: readFsFile(fp, 'utf8').trim().split('\n').slice(-6).map(l => l.slice(0, 220)) }); } catch {} } return out; } catch (e) { return String(e); } })(),
    extensionErrors: launched.flatMap(state => state.records.filter(event => event.type === 'extension_error')),
  }));
  throw error;
} finally {
  childC0Release.resolve(); childC2Release.resolve();
  for (const state of launched) if (state.child.exitCode === null) spawnSync('taskkill', ['/pid', String(state.child.pid), '/T', '/F'], { windowsHide: true });
  await new Promise(resolve => server.close(resolve));
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}
