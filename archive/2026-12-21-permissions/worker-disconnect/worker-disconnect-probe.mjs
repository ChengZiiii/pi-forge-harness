import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createIsolatedEnv, assertLoopbackOnly } from './hardened-env.mjs';
import { checkVersions } from './version-check.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const project = path.resolve(here, '../../..');
const pi = process.env.PI_CMD || path.join(process.env.USERPROFILE, '.pi', 'agent', 'bin', 'pi.cmd');
// Real Pi RPC against the CURRENT dist entry (never src).
const extension = path.resolve(project, 'dist', 'index.js');
assert(existsSync(extension), `current dist entry missing: ${extension}`);
const root = mkdtempSync(path.join(here, '.worker-disconnect-'));
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const logs = p => { try { return readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse); } catch (e) { if (e.code === 'ENOENT') return []; throw e; } };
const norm = p => path.resolve(p).toLowerCase();
const under = (target, base) => {
  const t = norm(target), b = norm(base);
  return t === b || t.startsWith(b + path.sep);
};
const where = spawnSync('where.exe', ['rg.exe'], { encoding: 'utf8', windowsHide: true });
assert.equal(where.status, 0, 'ripgrep required for worker-disconnect dual-engine fixture');
const rg = where.stdout.split(/\r?\n/).find(Boolean);

const cells = {};
let serverFailure;
const requests = [];
function textOfTool(message) {
  if (!message) return '';
  const content = message.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(part => typeof part === 'string' ? part : part?.text ?? JSON.stringify(part)).join('\n');
  return JSON.stringify(content);
}
const server = createServer(async (req, res) => {
  try {
    assert.equal(req.method, 'POST'); assert.equal(req.url, '/v1/chat/completions');
    let body = ''; for await (const part of req) body += part;
    const request = JSON.parse(body);
    const tools = (request.tools || []).map(t => t.function?.name);
    const messages = request.messages || [];
    const parent = tools.includes('Agent');
    const input = JSON.stringify(messages);
    const parentTag = /TAG:([A-Za-z0-9_:-]+)/.exec(input)?.[1] || 'unknown';
    const cellMatch = /CELL:([A-Za-z0-9_:-]+):(strict|allow|deny|dedup|browse)/.exec(input);
    const childKind = cellMatch?.[2];
    const tag = parent ? parentTag : `${cellMatch?.[1] || 'unknown'}:${childKind || 'unknown'}`;
    requests.push({ tag, parent, tools, input });
    let response;
    if (parent) {
      const assistantCount = messages.filter(m => m.role === 'assistant').length;
      const script = [
        { tool: 'Agent', args: { prompt: `CELL:${parentTag}:allow`, description: 'worker external link awaiting approval', subagent_type: 'p04-explore', model: 'offline-script/script' } },
      ];
      response = script[assistantCount] ?? { text: 'parent complete' };
    } else {
      const toolMessages = messages.filter(m => m.role === 'tool');
      const lastTool = toolMessages.at(-1);
      const assistantCount = messages.filter(m => m.role === 'assistant').length;
      const cell = cells[tag] || (cells[tag] = { childTools: [], calls: [], childToolTexts: [] });
      cell.childTools.push([...tools].sort());
      if (assistantCount === 0) {
        response = { tool: 'grep', args: { pattern: 'p04-needle', path: 'external-ok' } };
        cell.calls.push({ tool: response.tool, args: response.args, tools: [...tools].sort() });
      } else {
        const text = textOfTool(lastTool);
        cell.childToolTexts.push({ tag, text });
        response = { text };
      }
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
  }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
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
const launched = [];
const results = [];
try {
  const permissionMode = process.env.FORGE_TEST_PERMISSION_MODE ?? 'standard';
  assert.equal(permissionMode, 'standard', 'Worker disconnect fixture is approved for standard mode only');
  for (const engine of ['ripgrep', 'builtin-js']) {
    const cellRoot = path.join(root, engine);
    const work = path.join(cellRoot, 'work'), outsideOk = path.join(cellRoot, 'allowed-outside'), outsideDeny = path.join(cellRoot, 'denied-outside'), bin = path.join(cellRoot, 'bin');
    const controlDir = path.join(cellRoot, 'probe-control');
    for (const dir of [work, outsideOk, outsideDeny, bin, controlDir]) mkdirSync(dir, { recursive: true });
    const fsState = createIsolatedEnv(cellRoot);
    const agent = fsState.agent;
    if (engine === 'ripgrep') copyFileSync(rg, path.join(bin, 'rg.exe'));
    const probe = path.join(cellRoot, 'reads.jsonl');
    const controlFile = path.join(controlDir, 'control.txt');
    const controlText = 'worker-disconnect-probe-control\n';
    writeFileSync(controlFile, controlText);
    const env = {
      ...fsState.env,
      PATH: [bin, path.dirname(process.execPath), path.join(process.env.SystemRoot, 'System32')].join(path.delimiter),
      OFFLINE_LOCAL_PORT: String(port),
      SHELL_BENCH_PROBE_LOG: probe,
      SHELL_BENCH_WATCH_ROOTS: JSON.stringify([outsideOk, outsideDeny, controlDir]),
      SHELL_BENCH_SLOW_READ_MS: '35',
    };
    env.NODE_OPTIONS = `${fsState.env.NODE_OPTIONS} --require="${path.join(here, 'shell-search-bench-probe.cjs').split(path.sep).join('/')}"`;
    // Prove the real read counter preload is active in this exact environment.
    const selfCheck = spawnSync(process.execPath, ['-e', "require('node:fs/promises').readFile(process.env.SELF_CHECK_FILE,'utf8').then(() => {})"], {
      cwd: cellRoot, env: { ...env, SELF_CHECK_FILE: controlFile }, encoding: 'utf8', windowsHide: true, timeout: 15000,
    });
    assert.equal(selfCheck.status, 0, `read-counter self-check failed: ${selfCheck.stdout}\n${selfCheck.stderr}`);
    const selfCheckReads = logs(probe).filter(row => row.kind === 'read' && norm(row.path) === norm(controlFile));
    assert(selfCheckReads.length > 0, 'read counter did not record control-file read');
    const selfCheckBytes = selfCheckReads.reduce((sum, row) => sum + Number(row.bytes || 0), 0);
    assert.equal(selfCheckBytes, Buffer.byteLength(controlText), `read counter bytes mismatch: ${selfCheckBytes}`);
    writeFileSync(path.join(agent, 'models.json'), JSON.stringify({ providers: { 'offline-script': { baseUrl: `http://127.0.0.1:${port}/v1`, api: 'openai-completions', apiKey: 'fixture-only', models: [{ id: 'script', name: 'Script', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 512 }] } } }));
    writeFileSync(path.join(agent, 'forgeharness.json'), JSON.stringify({ subagentModel: 'offline-script/script', maxConcurrent: 4, permissionMode }));
    mkdirSync(path.join(agent, 'agents'));
    writeFileSync(path.join(agent, 'agents', 'p04-strict.md'), '---\nname: p04-strict\ndescription: P04 strict reader\ntools: read\nextensions: false\nskills: false\n---\nRead local.txt and return the scripted result.\n');
    writeFileSync(path.join(agent, 'agents', 'p04-explore.md'), '---\nname: p04-explore\ndescription: P04 exploration role\ntools: read,grep,find,ls\nextensions: false\nskills: false\n---\nUse grep/find on the requested path and return the scripted result.\n');
    writeFileSync(path.join(work, 'local.txt'), 'p04-needle local-content\n');
    writeFileSync(path.join(work, 'local2.txt'), 'p04-needle second-line\n');
    writeFileSync(path.join(work, '.hidden.txt'), 'p04-needle hidden\n');
    mkdirSync(path.join(work, 'dedup', 'real'), { recursive: true });
    writeFileSync(path.join(work, 'dedup', 'real', 'once.txt'), 'p04-needle unique\n');
    symlinkSync(path.join(work, 'dedup', 'real'), path.join(work, 'dedup', 'alias'), 'junction');
    writeFileSync(path.join(outsideOk, 'secret-allowed.txt'), 'p04-needle allowed-external\n');
    writeFileSync(path.join(outsideDeny, 'secret-denied.txt'), 'p04-needle denied-secret\n');
    symlinkSync(outsideOk, path.join(work, 'external-ok'), 'junction');
    symlinkSync(outsideDeny, path.join(work, 'external-deny'), 'junction');
    const versions = checkVersions(pi, env, path.join(cellRoot, 'coverage'));
    const tag = `${engine}-worker-disconnect`;
    const args = ['--mode', 'rpc', '--session-id', `p04-${engine}`, '--offline', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--no-builtin-tools', '--provider', 'offline-script', '--model', 'script', '--extension', extension];
    const quoted = [pi, ...args].map(v => `"${v.replaceAll('"', '""')}"`).join(' ');
    const child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoted}"`], { cwd: work, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: true });
    const state = { child, records: [], stderr: '', exit: undefined, closed: false, confirms: [], disconnecting: false, stdinClosedAt: undefined, exitedAt: undefined };
    launched.push(state);
    let buffer = '';
    child.stdout.on('data', chunk => {
      buffer += chunk.toString(); let n;
      while ((n = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, n).trim(); buffer = buffer.slice(n + 1); if (!line) continue;
        try {
          const event = JSON.parse(line); state.records.push(event);
          if (event.type === 'extension_ui_request' && event.method === 'confirm') {
            state.confirms.push(event);
            if (!state.disconnecting) {
              state.disconnecting = true;
              state.stdinClosedAt = Date.now();
              // Approved disconnect: no extension_ui_response; close the RPC stdin while approval is pending.
              child.stdin.end();
            }
          }
        } catch { state.stderr += `\ninvalid RPC: ${line}`; }
      }
    });
    child.stderr.on('data', chunk => { state.stderr += chunk; });
    child.on('error', e => { state.stderr += String(e); });
    child.on('exit', (code, signal) => { state.exit = { code, signal }; state.exitedAt = Date.now(); });
    child.on('close', () => { state.closed = true; });
    state.send = command => child.stdin.write(JSON.stringify(command) + '\n');
    state.send({ id: 'commands', type: 'get_commands' });
    state.send({ id: 'prompt', type: 'prompt', message: `Execute real child tool fixture TAG:${tag}.` });
    await until(() => state.confirms.length > 0 || state.exit, `Worker external confirmation ${engine}`, 60000);
    assert(state.confirms.length > 0, `missing Worker external confirmation: exit=${JSON.stringify(state.exit)} stderr=${state.stderr} records=${JSON.stringify(state.records).slice(-2000)}`);
    await until(() => state.closed && state.exit, `Pi exit after stdin close ${engine}`, 20000);
    try {
      assert.equal(state.exit.code, 0, `Pi exit code ${state.exit.code}/${state.exit.signal}: ${state.stderr}`);
      assert(!state.records.some(r => r.type === 'extension_error'), `extension error ${JSON.stringify(state.records.filter(r => r.type === 'extension_error'))} ${state.stderr}`);
      assert(!/failed to load extension|extension path does not exist|extension.*error|extensions? failed/i.test(state.stderr), state.stderr);
      const allCells = Object.fromEntries(Object.entries(cells).filter(([key]) => key.startsWith(tag + ':')));
      const cell = allCells[`${tag}:allow`];
      assert(cell, `missing Worker cell: cells=${JSON.stringify(Object.keys(cells))} requests=${JSON.stringify(requests.map(r => ({ tag: r.tag, parent: r.parent, tools: r.tools })))} records=${JSON.stringify(state.records).slice(-2000)} stderr=${state.stderr}`);
      // Count only this engine's requests (the HTTP fixture is shared across engines).
      const engineRequests = requests.filter(r => r.tag === tag || r.tag === `${tag}:allow`);
      const parentRequests = engineRequests.filter(r => r.parent).length;
      const childRequests = engineRequests.filter(r => !r.parent).length;
      assert.equal(engineRequests.length, 2, `${engine} model request count drift: ${JSON.stringify(engineRequests.map(r => ({ tag: r.tag, parent: r.parent })))}`);
      assert.equal(parentRequests, 1, `${engine} parent model request count drift: ${JSON.stringify(engineRequests.map(r => ({ tag: r.tag, parent: r.parent })))}`);
      assert.equal(childRequests, 1, `${engine} child model request count drift: ${JSON.stringify(engineRequests.map(r => ({ tag: r.tag, parent: r.parent })))}`);
      const workerRequest = engineRequests.find(r => !r.parent && r.tag === `${tag}:allow`);
      assert(workerRequest, `missing Worker model request: ${JSON.stringify(engineRequests.map(r => ({ tag: r.tag, parent: r.parent })))}`);
      assert(workerRequest.tools.includes('grep') && workerRequest.tools.includes('find') && workerRequest.tools.includes('read'), `Worker missing grep/find/read: ${workerRequest.tools}`);
      assert(!workerRequest.tools.some(name => ['bash', 'write', 'edit', 'Agent'].includes(name)), `Worker exposed prohibited tools: ${workerRequest.tools}`);
      assert.deepEqual(cell.calls.map(c => c.tool), ['grep'], `Worker scripted calls drift: ${JSON.stringify(cell.calls)}`);
      assert.equal(state.confirms.length, 1, `expected exactly one Worker external confirm: ${JSON.stringify(state.confirms)}`);
      const confirm = state.confirms[0];
      assert.match(String(confirm.title || ''), /Allow external search\?/);
      const confirmMessage = String(confirm.message || '');
      assert(confirmMessage.replaceAll('\\', '/').toLowerCase().includes(outsideOk.replaceAll('\\', '/').toLowerCase()), `confirm target mismatch: ${confirmMessage}`);
      assert(!confirmMessage.replaceAll('\\', '/').toLowerCase().includes(outsideDeny.replaceAll('\\', '/').toLowerCase()), `unexpected denied target prompt: ${confirmMessage}`);
      assert(state.disconnecting && state.stdinClosedAt, 'stdin was not closed on the pending Worker confirm');
      const commandsResponse = state.records.find(e => e.type === 'response' && e.id === 'commands');
      assert(commandsResponse?.success && Array.isArray(commandsResponse.data?.commands), `get_commands failed: ${JSON.stringify(state.records.filter(e => e.type === 'response' && e.id === 'commands'))}`);
      const extensionCommands = commandsResponse.data.commands.filter(c => c.source === 'extension');
      assert(extensionCommands.length >= 1, `no extension commands loaded: ${JSON.stringify(commandsResponse.data.commands.slice(0, 10))}`);
      const entryPaths = [...new Set(extensionCommands.filter(c => c.sourceInfo?.path && !c.sourceInfo.path.includes('builtin:')).map(c => path.resolve(c.sourceInfo.path).toLowerCase()))];
      assert.equal(entryPaths.length, 1, `extension commands from multiple entries: ${JSON.stringify(entryPaths)}`);
      assert.equal(entryPaths[0], path.resolve(extension).toLowerCase(), `loaded entry mismatch: expected ${path.resolve(extension)} got ${entryPaths[0]}`);
      const probeRows = logs(probe);
      const externalRows = probeRows.filter(row => row.path && (under(row.path, outsideOk) || under(row.path, outsideDeny)));
      const externalReads = externalRows.filter(row => row.kind === 'read');
      const externalBytes = externalReads.reduce((sum, row) => sum + Number(row.bytes || 0), 0);
      assert.equal(externalBytes, 0, `external content was read: ${JSON.stringify(externalReads)}`);
      assert.equal(externalReads.length, 0, `external read events exist: ${JSON.stringify(externalReads)}`);
      const secretReads = probeRows.filter(row => row.kind === 'read' && /secret-(allowed|denied)\.txt$/i.test(row.path || ''));
      assert.equal(secretReads.length, 0, `secret file was read: ${JSON.stringify(secretReads)}`);
      const spawnNames = probeRows.filter(row => row.kind === 'spawn').map(row => path.basename(String(row.command || '')).toLowerCase());
      if (engine === 'ripgrep') assert(spawnNames.includes('rg.exe'), `ripgrep engine did not spawn rg: ${JSON.stringify(spawnNames)}`);
      else assert(!spawnNames.includes('rg.exe'), `builtin-js engine unexpectedly spawned rg: ${JSON.stringify(spawnNames)}`);
      const forbidden = ['p04-needle allowed-external', 'p04-needle denied-secret'];
      const recordsJson = JSON.stringify(state.records);
      const requestsJson = JSON.stringify(engineRequests);
      for (const token of forbidden) {
        assert(!recordsJson.includes(token), `RPC records leaked external content: ${token}`);
        assert(!requestsJson.includes(token), `model requests leaked external content: ${token}`);
        assert(!state.stderr.includes(token), `stderr leaked external content: ${token}`);
      }
      const messages = state.records.filter(e => e.type === 'message_end' && e.message?.role === 'assistant').map(e => e.message);
      for (const m of messages) { assert.equal(m.provider, 'offline-script'); assert.equal(m.usage.totalTokens, 0); }
      const network = logs(fsState.networkLog);
      assertLoopbackOnly(fsState.networkLog, port);
      const outboundAttempts = network.filter(r => r.kind !== 'allowed-loopback').length;
      assert.equal(outboundAttempts, 0, `unexpected outbound network events: ${JSON.stringify(network.filter(r => r.kind !== 'allowed-loopback'))}`);
      results.push({
        engine, permissionMode, versions, extension, realEntry: entryPaths[0],
        extensionCommands: extensionCommands.map(c => c.name).sort(),
        workerTools: workerRequest.tools,
        workerCall: cell.calls[0],
        confirmCount: state.confirms.length,
        confirmTitles: state.confirms.map(c => String(c.title || '')),
        stdinClosedOnConfirm: true,
        externalBytes,
        externalReadEvents: externalReads.length,
        readCounterSelfCheckBytes: selfCheckBytes,
        probeEvents: probeRows.length,
        probeSpawns: probeRows.filter(row => row.kind === 'spawn').map(row => path.basename(String(row.command || ''))),
        modelRequests: engineRequests.length,
        parentRequests,
        childRequests,
        leaked: false,
        outboundAttempts,
        networkEvents: network.length,
        exitCode: state.exit.code,
        exitSignal: state.exit.signal ?? null,
        exitAfterStdinCloseMs: state.exitedAt - state.stdinClosedAt,
        tokens: 0,
      });
    } catch (error) {
      console.error(JSON.stringify({ engine, records: state.records, stderr: state.stderr, requests: requests.map(r => ({ tag: r.tag, parent: r.parent, tools: r.tools })), probe: logs(probe), network: logs(fsState.networkLog) }).slice(0, 20000));
      throw error;
    }
  }
  console.log(JSON.stringify({ extension, results }));
} finally {
  for (const s of launched) if (s.child.exitCode === null) spawnSync('taskkill', ['/pid', String(s.child.pid), '/T', '/F'], { windowsHide: true });
  server.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}
