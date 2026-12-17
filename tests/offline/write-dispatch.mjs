import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { checkVersions, checkExecutedSdk } from './version-check.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const pi = process.env.PI_CMD || path.join(process.env.USERPROFILE, '.pi', 'agent', 'bin', 'pi.cmd');
const extension = path.resolve(process.argv.slice(2).find(arg => !arg.startsWith('--')) || path.join(here, '../../src/index.ts'));
const background = false;
const shell = process.argv.includes('--shell');
const deadline = process.argv.includes('--deadline');
if (deadline && !shell) throw new Error('--deadline requires --shell');
const role = 'fixture-writer';
const root = mkdtempSync(path.join(here, '.dispatch-'));
const agent = path.join(root, 'agent'); mkdirSync(agent);
mkdirSync(path.join(agent, 'agents'));
writeFileSync(path.join(agent, 'agents', 'fixture-writer.md'), '---\nname: fixture-writer\ndescription: Restricted fixture writer\ntools: read,write,bash\nextensions: false\nskills: false\n---\nReturn the scripted result.\n');
const networkLog = path.join(root, 'network.jsonl');
const requests = [], records = [], childTools = []; let stderr = '', failure;
const server = createServer(async (req, res) => {
  try {
    assert.equal(req.method, 'POST'); assert.equal(req.url, '/v1/chat/completions');
    let body = ''; for await (const c of req) body += c;
    const request = JSON.parse(body); requests.push(request);
    assert.equal(request.model, 'script');
    const tools = (request.tools || []).map(t => t.function?.name);
    const messages = request.messages || [];
    const parent = tools.includes('Agent');
    let response;
    if (parent) {
      const results = messages.filter(m => m.role === 'tool');
      const dispatch = (number) => ({ tool: 'Agent', args: { prompt: `fixture-task-${number}`, description: `Fixture task ${number}`, subagent_type: role, isolated: false, model: 'offline-script/script', run_in_background: background } });
      const wait = (result) => {
        const match = JSON.stringify(result).match(/Agent ID: ([a-zA-Z0-9_-]+)/);
        assert(match, 'missing background agent ID');
        return { tool: 'get_subagent_result', args: { agent_id: match[1], wait: true } };
      };
      if (results.length === 0) response = dispatch('one');
      else if (background && results.length === 1) response = wait(results[0]);
      else if (results.length === (background ? 2 : 1)) {
        assert(JSON.stringify(results.at(-1)).includes('worker-result-one'), 'first result was not consumed by parent');
        response = dispatch('two');
      } else if (background && results.length === 3) response = wait(results[2]);
      else {
        assert.equal(results.length, 2);
        if (shell) assert.match(JSON.stringify(results.at(-1)), /conflict/i);
        else assert(JSON.stringify(results.at(-1)).includes('worker-result-two'));
        response = { text: 'parent-consumed-both' };
      }
    } else {
      childTools.push(tools);
      assert(!tools.includes('Agent') && !tools.includes('get_subagent_result') && !tools.includes('offline_probe'), `unexpected child tools: ${tools}`);
      assert(tools.includes('write') && tools.includes('bash'), `writer tools missing: ${tools}`);
      const input = JSON.stringify(messages);
      const one = input.includes('fixture-task-one');
      assert(one !== input.includes('fixture-task-two'), 'unknown child prompt');
      const results = messages.filter(m => m.role === 'tool');
      if (!results.length) response = shell ? { tool: 'bash', args: { command: 'echo fixture-safe' } } : { tool: 'write', args: { path: path.join(root, one ? 'one.txt' : 'two.txt'), content: one ? 'first' : 'second' } };
      else { assert(!JSON.stringify(results).includes('isError')); response = { text: one ? 'worker-result-one' : 'worker-result-two' }; }
    }
    const id = `fixture-${requests.length}`;
    const delta = response.tool ? { tool_calls: [{ index: 0, id: `call-${requests.length}`, type: 'function', function: { name: response.tool, arguments: JSON.stringify(response.args) } }] } : { content: response.text };
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: {}, finish_reason: response.tool ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })}\n\n`);
    res.end('data: [DONE]\n\n');
  } catch (error) { failure = error; res.writeHead(500); res.end(String(error)); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
writeFileSync(path.join(agent, 'models.json'), JSON.stringify({ providers: { 'offline-script': { baseUrl: `http://127.0.0.1:${port}/v1`, api: 'openai-completions', apiKey: 'fixture-only', models: [{ id: 'script', name: 'Script', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 512 }] } } }));
const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, ComSpec: process.env.ComSpec, PATH: process.env.PATH, PATHEXT: process.env.PATHEXT,
  HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, TEMP: root, TMP: root,
  XDG_CONFIG_HOME: root, XDG_DATA_HOME: root, XDG_STATE_HOME: root, XDG_CACHE_HOME: root,
  PI_CODING_AGENT_DIR: agent, PI_CODING_AGENT_SESSION_DIR: path.join(root, 'sessions'), PI_FORGE_DATA_DIR: path.join(root, 'forge'), PI_OFFLINE: '1',
  OFFLINE_NETWORK_LOG: networkLog, OFFLINE_LOCAL_PORT: String(port), NODE_OPTIONS: `--require="${path.join(here, 'network-guard.cjs').replaceAll('\\', '/')}"` };
const coverageDir = path.join(root, 'coverage');
let versions;
try { versions = checkVersions(pi, env, coverageDir); }
catch (error) { await new Promise(resolve => server.close(resolve)); rmSync(root, { recursive: true, force: true }); throw error; }
env.NODE_V8_COVERAGE = coverageDir;
const args = ['--mode', 'rpc', '--no-session', '--offline', '--approve', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--no-builtin-tools', '--provider', 'offline-script', '--model', 'script', '--extension', extension];
const quoted = [pi, ...args].map(v => `"${v.replaceAll('"', '""')}"`).join(' ');
const child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoted}"`], { cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: true });
try {
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }); reject(new Error('dispatch timeout')); }, deadline ? 90000 : 60000);
    let buffer = ''; child.on('error', reject); child.stderr.on('data', chunk => { stderr += chunk; });
    child.stdout.on('data', chunk => { buffer += chunk.toString(); let n; while ((n = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, n).trim(); buffer = buffer.slice(n + 1); if (!line) continue;
      try { const event = JSON.parse(line); records.push(event); if (event.type === 'agent_settled') { if (deadline) setTimeout(() => child.stdin.end(), 63_000); else child.stdin.end(); } } catch (e) { reject(e); }
    }});
    child.on('exit', code => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error(`Pi exit ${code}: ${stderr}`)); });
    child.stdin.write(JSON.stringify({ id: 'commands', type: 'get_commands' }) + '\n');
    child.stdin.write(JSON.stringify({ id: 'prompt', type: 'prompt', message: 'Run the predefined dispatch fixture.' }) + '\n');
  });
  if (failure) throw failure;
  assert(!records.some(r => r.type === 'extension_error')); assert(!/failed to load extension|extension.*error/i.test(stderr), stderr);
  assert(records.some(r => r.type === 'response' && r.id === 'commands' && r.success && r.data.commands.some(c => c.name === 'agents' && path.resolve(c.sourceInfo?.path || '').toLowerCase() === extension.toLowerCase())));
  assert(records.some(r => r.type === 'response' && r.id === 'prompt' && r.success));
  const calls = records.filter(r => r.type === 'tool_execution_end' && r.toolName === 'Agent');
  assert.equal(calls.length, 2); assert(!calls[0].isError); if (shell) assert.match(JSON.stringify(calls[1]), /conflict/i); else assert(!calls[1].isError);
  const resultCalls = background ? records.filter(r => r.type === 'tool_execution_end' && r.toolName === 'get_subagent_result') : calls;
  assert.equal(resultCalls.length, 2);
  assert(JSON.stringify(resultCalls[0]).includes('worker-result-one'));
  if (!shell) { assert(JSON.stringify(resultCalls[1]).includes('worker-result-two')); assert.equal(readFileSync(path.join(root, 'one.txt'), 'utf8'), 'first'); assert.equal(readFileSync(path.join(root, 'two.txt'), 'utf8'), 'second'); }
  assert(records.some(r => r.type === 'message_end' && r.message?.role === 'assistant' && r.message.content?.some(c => c.text === 'parent-consumed-both')));
  const messages = records.filter(r => r.type === 'message_end' && r.message?.role === 'assistant').map(r => r.message);
  assert(messages.every(m => m.provider === 'offline-script' && m.usage.totalTokens === 0));
  assert.equal(requests.length, shell ? 5 : 7);
  const network = readFileSync(networkLog, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
  assert(network.every(e => e.kind === 'allowed-loopback' && e.port === port));
  const db = new DatabaseSync(path.join(root, 'forge', 'ledger.sqlite'), { readOnly: true });
  let ledger;
  try {
    const runs = db.prepare('SELECT * FROM runs').all();
    const attempts = db.prepare('SELECT * FROM attempts ORDER BY rowid').all();
    const receipts = db.prepare('SELECT * FROM receipts ORDER BY rowid').all();
    const claims = db.prepare('SELECT * FROM claims ORDER BY rowid').all();
    // Stage 2+ zero-claim semantics: ad-hoc ordinary Agent writes reserve with
    // unknown_write=1 and no synthetic claims rows (contract A02: claims=0);
    // conflicts are checked against the real physical cwd instead.
    assert.equal(runs.length, 1); assert.equal(attempts.length, shell ? 1 : 2); assert.equal(receipts.length, attempts.length); assert.equal(claims.length, 0);
    assert.equal(new Set(attempts.map(a => a.dispatch_id)).size, attempts.length);
    assert.equal(new Set(attempts.map(a => a.child_id)).size, attempts.length);
    for (const [i, a] of attempts.entries()) {
      assert.equal(a.run_id, runs[0].run_id); assert.equal(a.generation, runs[0].generation);
      assert.equal(a.attempt, 1); assert(a.child_id); assert.equal(a.state, 'reported'); assert.equal(a.stopped, shell ? 0 : 1, `unexpected stop state: ${JSON.stringify(a)}`);
      if (shell) { assert.match(a.observation_reason, /bash/); assert.equal(a.observation_state, deadline ? 'blocked' : 'unknown'); } else assert.match(a.stop_evidence, /all observed/);
      assert.equal(a.accepted, 0, 'receipt consumption is not acceptance');
      const receipt = receipts.find(r => r.dispatch_id === a.dispatch_id); assert(receipt);
      assert.equal(receipt.receipt_id, a.dispatch_id); assert.equal(receipt.consumed, 1, `receipt not acknowledged: ${JSON.stringify(receipt)}`);
      const result = JSON.parse(receipt.result);
      assert.equal(result.id, a.dispatch_id); assert.equal(result.status, 'completed');
      assert.equal(result.description, `Fixture task ${i ? 'two' : 'one'}`);
      assert.equal(result.result.trim(), `worker-result-${i ? 'two' : 'one'}`);
      // Ordinary writable dispatches record the unknown-write reservation with
      // the real physical scope root instead of a synthetic exclusive claim.
      assert.equal(a.unknown_write, 1);
      assert.match(a.scope_root, /dispatch-/i);
    }
    ledger = attempts.map(a => ({ dispatch: a.dispatch_id, child: a.child_id, state: a.state, stopped: a.stopped, accepted: a.accepted, consumed: receipts.find(r => r.dispatch_id === a.dispatch_id).consumed, result: JSON.parse(receipts.find(r => r.dispatch_id === a.dispatch_id).result).result }));
  } finally { db.close(); }
  const executedSdk = checkExecutedSdk(coverageDir);
  console.log(JSON.stringify({ versions, executedSdk, extension, role, background, parentRequests: background ? 5 : 3, childRequests: 2, dispatches: 2, ledger, parentConsumed: true, childTools, localConnections: network.length, blockedOutboundAttempts: 0, reportedParentTokens: 0, realInference: 0 }));
} catch (e) { console.error(JSON.stringify({ error: String(e), stack: e.stack, stderr, serverError: String(failure || '') })); throw e; }
finally { await new Promise(resolve => server.close(resolve)); rmSync(root, { recursive: true, force: true }); }
