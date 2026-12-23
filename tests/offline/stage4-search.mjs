import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createIsolatedEnv, assertLoopbackOnly } from './hardened-env.mjs';
import { checkVersions } from './version-check.mjs';

// Independent real Pi RPC main/child scope matrix (accelerate-native-project-search
// 2.1/2.4). Runs before any original mode state exists and never changes the
// behavior of the existing --catalog/--candidate/--baseline paths.
if (process.argv.includes('--scope-matrix')) {
  await runScopeMatrix();
  process.exit(0);
}

const here = path.dirname(fileURLToPath(import.meta.url));
const pi = process.env.PI_CMD || path.join(process.env.USERPROFILE, '.pi', 'agent', 'bin', 'pi.cmd');
const catalog = process.argv.includes('--catalog');
const old = process.argv.includes('--baseline');
const declarations = { defaults: '', wildcard: "tools: '*'", explicit: 'tools: read,bash,edit,write,grep', none: 'tools: none', denied: `tools: read,grep,find,ls
disallowed_tools: ls,find` };
const project = path.resolve(here, '../..');
// Default entry stays the TS source; --candidate <dir> opts into the packaged
// candidate loaded through the official install path (pi install -> settings).
const candidateArgIndex = process.argv.indexOf('--candidate');
const candidateValue = candidateArgIndex >= 0 ? process.argv[candidateArgIndex + 1] : undefined;
const candidateDir = candidateValue ? path.resolve(candidateValue) : null;
if (candidateArgIndex >= 0 && (!candidateValue || !existsSync(path.join(candidateDir, 'package.json')))) {
  console.error('--candidate requires a path to a package dir containing package.json');
  process.exit(2);
}

// ---- optional candidate install leg (official load path) ----
// Stage the candidate into a fresh install dir and make it self-contained
// like a real npm install: the workspace node_modules is the offline
// stand-in for the registry dependency closure, copied next to dist/ so
// every bare specifier resolves from the install location itself (never
// the repo ancestors). Then `pi install` it under an isolated HOME. Each
// engine cell registers the installed package in its own isolated
// settings.json and launches WITHOUT --extension/--no-extensions, so the
// package loads from settings.json exactly like a user machine.
let installedPkgDir = null, installRecord = null, installRoot = null;
if (candidateDir) {
  installRoot = mkdtempSync(path.join(here, '.stage4-search-install-'));
  installedPkgDir = path.join(installRoot, 'candidate');
  cpSync(candidateDir, installedPkgDir, { recursive: true });
  // Offline stand-in for `npm install`: place the full workspace
  // node_modules next to dist/ so every bare specifier resolves from the
  // install location itself (never the repo ancestors).
  cpSync(path.join(project, 'node_modules'), path.join(installedPkgDir, 'node_modules'), { recursive: true });
  const installEnv = createIsolatedEnv(installRoot);
  writeFileSync(path.join(installEnv.agent, 'settings.json'), JSON.stringify({ defaultProjectTrust: 'always' }));
  const installQuote = v => `"${String(v).replaceAll('"', '""')}"`;
  const installLine = [pi, 'install', installedPkgDir].map(installQuote).join(' ');
  const installed = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${installLine}"`], {
    cwd: installRoot, env: installEnv.env, encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true, timeout: 120000,
  });
  assert.equal(installed.status, 0, `pi install failed: ${installed.stdout}\n${installed.stderr}\n${installed.error || ''}`);
  const installSettings = JSON.parse(readFileSync(path.join(installEnv.agent, 'settings.json'), 'utf8'));
  const registeredPackages = installSettings.packages ?? [];
  assert(registeredPackages.some(entry => path.resolve(installEnv.agent, entry).toLowerCase() === installedPkgDir.toLowerCase()),
    `install must register the package path: ${JSON.stringify(registeredPackages)}`);
  // The installed manifest must declare the packaged entry.
  const manifest = JSON.parse(readFileSync(path.join(installedPkgDir, 'package.json'), 'utf8'));
  assert.deepEqual(manifest.pi?.extensions, ['./dist/index.js'], `candidate manifest pi.extensions drift: ${manifest.pi}`);
  installRecord = { stagedFrom: candidateDir, stagedTo: installedPkgDir, piInstallExit: installed.status, registeredPackages };
}
const extension = installedPkgDir
  ? path.join(installedPkgDir, 'dist', 'index.js')
  : path.resolve(process.env.PI_FORGE_DIST || path.join(here, '../../src/index.ts'));
const root = mkdtempSync(path.join(here, '.stage4-search-'));
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const logs = p => { try { return readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse); } catch (e) { if (e.code === 'ENOENT') return []; throw e; } };
const where = spawnSync('where.exe', ['rg.exe'], { encoding: 'utf8', windowsHide: true });
assert.equal(where.status, 0, 'ripgrep required for P04 dual-engine fixture');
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
  let isChild = false;
  try {
    assert.equal(req.method, 'POST'); assert.equal(req.url, '/v1/chat/completions');
    let body = ''; for await (const part of req) body += part;
    const request = JSON.parse(body);
    const tools = (request.tools || []).map(t => t.function?.name);
    const messages = request.messages || [];
    const parent = tools.includes('Agent');
    const input = JSON.stringify(messages);
    const parentTag = /TAG:([A-Za-z0-9_:-]+)/.exec(input)?.[1] || 'unknown';
    const cellMatch = /CELL:([A-Za-z0-9_:-]+):(strict|allow|deny|dedup|browse|defaults|wildcard|explicit|none|denied)/.exec(input);
    const childKind = cellMatch?.[2];
    const tag = parent ? parentTag : `${cellMatch?.[1] || 'unknown'}:${childKind || 'unknown'}`;
    const record = { tag, parent, tools, input };
    requests.push(record);
    let response;
    if (parent) {
      const assistantCount = messages.filter(m => m.role === 'assistant').length;
      const script = catalog ? Object.keys(declarations).map(kind => ({ tool: 'Agent', args: {
        prompt: `CELL:${parentTag}:${kind}`, description: `catalog ${kind}`, subagent_type: `p04-${kind}`, model: 'offline-script/script',
      } })) : [
        { tool: 'Agent', args: { prompt: `CELL:${parentTag}:strict`, description: 'strict reader', subagent_type: 'p04-strict', model: 'offline-script/script' } },
        { tool: 'Agent', args: { prompt: `CELL:${parentTag}:allow`, description: 'explore allow', subagent_type: 'p04-explore', model: 'offline-script/script' } },
        { tool: 'Agent', args: { prompt: `CELL:${parentTag}:deny`, description: 'explore deny', subagent_type: 'p04-explore', model: 'offline-script/script' } },
        { tool: 'Agent', args: { prompt: `CELL:${parentTag}:dedup`, description: 'explore dedup', subagent_type: 'p04-explore', model: 'offline-script/script' } },
        { tool: 'Agent', args: { prompt: `CELL:${parentTag}:browse`, description: 'read-only discovery', subagent_type: 'p04-explore', model: 'offline-script/script' } },
      ];
      response = script[assistantCount] ? { tool: script[assistantCount].tool, args: script[assistantCount].args } : { text: 'p04-parent-complete' };
    } else {
      isChild = true;
      const toolMessages = messages.filter(m => m.role === 'tool');
      const lastTool = toolMessages.at(-1);
      const assistantCount = messages.filter(m => m.role === 'assistant').length;
      const cell = cells[tag] || (cells[tag] = { childRequests: [], childToolTexts: [], strictTools: [], exploreTools: [] });
      const childTools = [...tools].sort();
      if (childKind === 'strict') cell.strictTools.push(childTools); else cell.exploreTools.push(childTools);
      if (catalog) response = { text: `catalog-${childKind}` };
      else if (childKind === 'browse') {
        if (lastTool) cell.childToolTexts.push({ text: textOfTool(lastTool) });
        const steps = [
          { tool: 'ls', args: { path: '.' } },
          { tool: 'find', args: { pattern: 'local*.txt', follow: false } },
          { tool: 'grep', args: { pattern: 'local-content', path: 'local.txt' } },
          { tool: 'read', args: { path: 'local.txt' } },
        ];
        response = steps[assistantCount] ?? { text: 'browse complete' };
        if (response.tool) cell.childRequests.push(response.tool);
      } else if (assistantCount === 0) {
        if (childKind === 'strict') response = { tool: 'read', args: { path: 'local.txt' } };
        else if (childKind === 'allow') response = { tool: 'grep', args: { pattern: 'p04-needle', path: 'external-ok' } };
        else if (childKind === 'deny') response = { tool: 'grep', args: { pattern: 'p04-needle', path: 'external-deny' } };
        else response = { tool: 'grep', args: { pattern: 'p04-needle', path: 'dedup' } };
        cell.childRequests.push({ tag, kind: 'tool', tools: childTools, call: response.tool });
      } else {
        const text = textOfTool(lastTool);
        cell.childToolTexts.push({ tag, text });
        cell.childRequests.push({ tag, kind: 'text', lastToolText: text.slice(0, 4000) });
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
async function close(state) {
  if (state.exit) return;
  if (!state.closing) { state.closing = true; state.child.stdin.end(); }
  await until(() => state.exit, 'Pi exit', 20000);
  assert.equal(state.exit.code, 0, state.stderr);
  assert(!state.records.some(r => r.type === 'extension_error'), `extension error ${JSON.stringify(state.records.filter(r => r.type === 'extension_error'))} ${state.stderr}`);
}
const results = [];
try {
  const permissionMode = process.env.FORGE_TEST_PERMISSION_MODE ?? 'standard';
  assert(['standard', 'session', 'readOnly', 'yolo'].includes(permissionMode));
  const automatic = permissionMode === 'readOnly' || permissionMode === 'yolo';
  for (const engine of ['ripgrep', 'builtin-js']) {
    const cellRoot = path.join(root, engine);
    const work = path.join(cellRoot, 'work'), outsideOk = path.join(cellRoot, 'allowed-outside'), outsideDeny = path.join(cellRoot, 'denied-outside'), bin = path.join(cellRoot, 'bin');
    for (const dir of [work, outsideOk, outsideDeny, bin]) mkdirSync(dir, { recursive: true });
    const fsState = createIsolatedEnv(cellRoot);
    const agent = fsState.agent;
    if (engine === 'ripgrep') copyFileSync(rg, path.join(bin, 'rg.exe'));
    const env = {
      ...fsState.env,
      PATH: [bin, path.dirname(process.execPath), path.join(process.env.SystemRoot, 'System32')].join(path.delimiter),
      OFFLINE_LOCAL_PORT: String(port),
    };
    writeFileSync(path.join(agent, 'models.json'), JSON.stringify({ providers: { 'offline-script': { baseUrl: `http://127.0.0.1:${port}/v1`, api: 'openai-completions', apiKey: 'fixture-only', models: [{ id: 'script', name: 'Script', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 512 }] } } }));
    writeFileSync(path.join(agent, 'forgeharness.json'), JSON.stringify({ subagentModel: 'offline-script/script', maxConcurrent: 4, permissionMode }));
    mkdirSync(path.join(agent, 'agents'));
    writeFileSync(path.join(agent, 'agents', 'p04-strict.md'), '---\nname: p04-strict\ndescription: P04 strict reader\ntools: read\nextensions: false\nskills: false\n---\nRead local.txt and return the scripted result.\n');
    writeFileSync(path.join(agent, 'agents', 'p04-explore.md'), '---\nname: p04-explore\ndescription: P04 exploration role\ntools: read,grep,find,ls\nextensions: false\nskills: false\n---\nUse grep/find on the requested path and return the scripted result.\n');
    if (catalog) {
      env.PI_FORGE_SEARCH_ENABLED = engine === 'ripgrep' ? '1' : '0';
      env.PI_FORGE_DESKTOP_ENABLED = '0';
      for (const [kind, declaration] of Object.entries(declarations)) {
        writeFileSync(path.join(agent, 'agents', `p04-${kind}.md`), `---
name: p04-${kind}
description: Tool catalog fixture
${declaration}
extensions: false
skills: false
computer_use: false
---
Return a short response.
`);
      }
    }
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
    const tag = `${engine}-p04run`;
    // Candidate mode uses the official load path: this cell's isolated
    // settings.json registers the installed package (absolute entry, the same
    // path `pi install` verified against installEnv), and the session launches
    // WITHOUT --extension/--no-extensions.
    if (candidateDir) {
      writeFileSync(path.join(agent, 'settings.json'), JSON.stringify({ packages: [installedPkgDir], defaultProjectTrust: 'always' }));
    }
    const args = candidateDir
      ? ['--mode', 'rpc', '--session-id', `p04-${engine}`, '--offline', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--no-builtin-tools', '--provider', 'offline-script', '--model', 'script']
      : ['--mode', 'rpc', '--session-id', `p04-${engine}`, '--offline', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--no-builtin-tools', '--provider', 'offline-script', '--model', 'script', '--extension', extension];
    const quoted = [pi, ...args].map(v => `"${v.replaceAll('"', '""')}"`).join(' ');
    const child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoted}"`], { cwd: work, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: true });
    const state = { child, records: [], stderr: '', exit: undefined }; launched.push(state);
    const confirms = [];
    let buffer = '';
    child.stdout.on('data', chunk => {
      buffer += chunk.toString(); let n;
      while ((n = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, n).trim(); buffer = buffer.slice(n + 1); if (!line) continue;
        try {
          const event = JSON.parse(line); state.records.push(event);
          if (event.type === 'extension_ui_request' && event.method === 'confirm') {
            confirms.push(event);
            const allow = String(event.message || '').includes('allowed-outside') && !String(event.message || '').includes('denied-outside');
            child.stdin.write(JSON.stringify({ type: 'extension_ui_response', id: event.id, confirmed: allow }) + '\n');
          }
          if (event.type === 'agent_settled' && !state.closing) { state.closing = true; child.stdin.end(); }
        } catch { state.stderr += `\ninvalid RPC: ${line}`; }
      }
    });
    child.stderr.on('data', chunk => { state.stderr += chunk; });
    child.on('error', e => { state.stderr += String(e); });
    child.on('exit', (code, signal) => { state.exit = { code, signal }; });
    state.send = command => child.stdin.write(JSON.stringify(command) + '\n');
    // Probe the real entry before prompting: in candidate mode the extension
    // must be loaded from the installed package path via settings.json.
    state.send({ id: 'commands', type: 'get_commands' });
    state.send({ id: 'prompt', type: 'prompt', message: `Execute real child tool fixture TAG:${tag}.` });
    await until(() => state.records.some(r => r.type === 'agent_settled') || state.exit, `P04 ${engine} agent settlement`, 60000);
    await close(state);
    const allCells = Object.fromEntries(Object.entries(cells).filter(([key]) => key.startsWith(tag + ':')));
    if (catalog) {
      const main = requests.find(r => r.parent && r.tag === tag);
      const surfaces = Object.fromEntries(Object.keys(declarations).map(kind => [kind, allCells[`${tag}:${kind}`]?.exploreTools[0]]));
      const calls = state.records.filter(r => r.type === 'tool_execution_end' && r.toolName === 'Agent');
      assert.equal(calls.length, 5);
      assert(calls.every(c => !c.isError), JSON.stringify(calls).slice(-1000));
      const five = ['bash', 'edit', 'grep', 'read', 'write'];
      const expected = [...five, ...(old ? [] : ['ls', 'find']), 'respond_to_coordinator'].sort();
      assert.deepEqual(surfaces, { defaults: expected, wildcard: expected, explicit: five, none: [], denied: ['grep', 'read'] });
      assertLoopbackOnly(fsState.networkLog, port);
      results.push({ extension, versions, search: env.PI_FORGE_SEARCH_ENABLED, main: main.tools, surfaces });
      continue;
    }
    const strict = allCells[`${tag}:strict`];
    const allow = allCells[`${tag}:allow`];
    const deny = allCells[`${tag}:deny`];
    const dedup = allCells[`${tag}:dedup`];
    assert(strict && allow && deny && dedup, `missing child cells for ${engine}: cells=${JSON.stringify(Object.keys(cells))} requests=${JSON.stringify(requests.map(r => ({ tag: r.tag, parent: r.parent, tools: r.tools })))} agentCalls=${JSON.stringify(state.records.filter(e => e.type === 'tool_execution_end').map(e => ({ tool: e.toolName, isError: e.isError, result: JSON.stringify(e.result).slice(0, 500) })))} stderr=${state.stderr}`);
    assert.deepEqual(strict.strictTools[0], ['read'], 'strict reader must expose only read');
    assert(strict.exploreTools.length === 0);
    const exploreTools = allow.exploreTools[0];
    assert(exploreTools.includes('grep') && exploreTools.includes('find') && exploreTools.includes('read'), `exploration child missing grep/find/read: ${exploreTools}`);
    assert(!exploreTools.some(name => ['bash', 'write', 'edit', 'Agent'].includes(name)), `exploration child exposed prohibited tools: ${exploreTools}`);
    const agentCalls = state.records.filter(e => e.type === 'tool_execution_end' && e.toolName === 'Agent');
    const browse = allCells[`${tag}:browse`];
    assert.deepEqual(browse?.childRequests, ['ls', 'find', 'grep', 'read']);
    for (const names of browse.exploreTools) assert.deepEqual(names, ['find', 'grep', 'ls', 'read']);
    assert.equal(browse.childToolTexts.length, 4);
    for (const [i, result] of browse.childToolTexts.entries()) {
      assert.match(result.text, i < 2 ? /local2\.txt/ : /p04-needle local-content/);
    }
    assert.equal(agentCalls.length, 5, JSON.stringify(agentCalls));
    assert(agentCalls.every(e => !e.isError), JSON.stringify(agentCalls));
    const strictText = strict.childToolTexts.at(-1)?.text || '';
    assert.match(strictText, /local-content/);
    assert(!JSON.stringify(agentCalls[0].result).includes('denied-secret'));
    const allowToolText = allow.childToolTexts.at(-1)?.text || '';
    assert.match(allowToolText, /allowed-external/);
    assert.match(allowToolText, new RegExp(`forge search: ${engine}`));
    assert.match(allowToolText, /secret-allowed\.txt/);
    assert.equal(confirms.length, automatic ? 0 : 2);
    if (!automatic) assert(confirms.some(c => String(c.message).includes('allowed-outside')), 'missing external allow confirmation');
    const denyToolText = deny.childToolTexts.at(-1)?.text || '';
    if (automatic) {
      assert.match(denyToolText, /denied-secret/);
    } else {
      assert.match(denyToolText, /external search denied/i);
      assert(!JSON.stringify(state.records).includes('denied-secret'), 'denied external target content leaked');
      assert(!JSON.stringify(requests.filter(r => r.tag === `${tag}:deny`)).includes('denied-secret'));
      assert(confirms.some(c => String(c.message).includes('denied-outside')), 'missing external deny confirmation');
    }
    const dedupText = dedup.childToolTexts.at(-1)?.text || '';
    assert.match(dedupText, new RegExp(`forge search: ${engine}`));
    assert.match(dedupText, /once\.txt/);
    assert.equal((dedupText.match(/once\.txt/g) || []).length, 1, `realpath dedup failed: ${dedupText}`);
    assert(!existsSync(path.join(work, 'blocked.txt')));
    const messages = state.records.filter(e => e.type === 'message_end' && e.message?.role === 'assistant').map(e => e.message);
    for (const m of messages) { assert.equal(m.provider, 'offline-script'); assert.equal(m.usage.totalTokens, 0); }
    const network = logs(fsState.networkLog);
    assertLoopbackOnly(fsState.networkLog, port);
    // Real entry evidence: what actually loaded (declared source path), not
    // what we passed on the command line. Only real-file sources count;
    // builtin markers (e.g. builtin:llama.cpp) are host-provided.
    const commandsResponse = state.records.find(e => e.type === 'response' && e.id === 'commands');
    assert(commandsResponse?.success && Array.isArray(commandsResponse.data?.commands), `get_commands failed: ${JSON.stringify(state.records.filter(e => e.type === 'response' && e.id === 'commands'))}`);
    const extensionCommands = commandsResponse.data.commands.filter(c => c.source === 'extension');
    assert(extensionCommands.length >= 1, `no extension commands loaded: ${JSON.stringify(commandsResponse.data.commands.slice(0, 10))}`);
    const entryPaths = [...new Set(extensionCommands.filter(c => c.sourceInfo?.path && !c.sourceInfo.path.includes('builtin:')).map(c => path.resolve(c.sourceInfo.path).toLowerCase()))];
    assert.equal(entryPaths.length, 1, `extension commands from multiple entries: ${JSON.stringify(entryPaths)}`);
    assert.equal(entryPaths[0], path.resolve(extension).toLowerCase(),
      `loaded entry mismatch: expected ${path.resolve(extension)} got ${entryPaths[0]}`);
    results.push({
      engine, permissionMode, versions,
      mode: candidateDir ? 'candidate-install' : 'src',
      realEntry: entryPaths[0],
      extensionCommands: extensionCommands.map(c => c.name).sort(),
      strictTools: strict.strictTools[0], exploreTools, browseCalls: browse.childRequests,
      confirms: confirms.length,
      confirmTitles: confirms.map(c => String(c.title || c.message || '').slice(0, 120)),
      allow: allowToolText.match(/forge search: [a-z-]+/)?.[0],
      deny: /external search denied/i.test(denyToolText),
      dedupOnce: (dedupText.match(/once\.txt/g) || []).length,
      parentAgentCalls: agentCalls.map(e => ({ error: e.isError })),
      outboundAttempts: network.filter(r => r.kind !== 'allowed-loopback').length,
      networkEvents: network.length,
      tokens: 0,
    });
  }
  console.log(JSON.stringify({ install: installRecord, results }));
} finally {
  for (const s of launched) if (s.child.exitCode === null) spawnSync('taskkill', ['/pid', String(s.child.pid), '/T', '/F'], { windowsHide: true });
  server.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  if (installRoot) rmSync(installRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

// ============================================================================
// --scope-matrix: isolated real Pi RPC main + child search semantics matrix.
// Loopback mock provider only (zero real model tokens). Independent from every
// original stage4-search mode; uses dist/index.js by default (PI_FORGE_DIST or
// --scope-extension overrides the entry).
// ============================================================================
async function runScopeMatrix() {
  const scopeHere = path.dirname(fileURLToPath(import.meta.url));
  const scopeProject = path.resolve(scopeHere, '../..');
  const scopePi = process.env.PI_CMD || path.join(process.env.USERPROFILE, '.pi', 'agent', 'bin', 'pi.cmd');
  const extIndex = process.argv.indexOf('--scope-extension');
  const scopeExtension = extIndex >= 0
    ? path.resolve(process.argv[extIndex + 1])
    : path.resolve(process.env.PI_FORGE_DIST || path.join(scopeProject, 'dist/index.js'));
  assert(existsSync(scopeExtension), `scope-matrix extension missing: ${scopeExtension}`);
  const outIndex = process.argv.indexOf('--scope-matrix-out');
  const scopeOut = outIndex >= 0 ? path.resolve(process.argv[outIndex + 1]) : null;

  const where = spawnSync('where.exe', ['rg.exe'], { encoding: 'utf8', windowsHide: true });
  assert.equal(where.status, 0, 'ripgrep required for scope-matrix modes');
  const rgBinary = where.stdout.split(/\r?\n/).find(Boolean);
  const scopeWait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const readJsonLines = file => {
    try { return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  };
  const toolText = message => {
    if (!message) return '';
    const content = message.content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) return content.map(part => typeof part === 'string' ? part : part?.text ?? JSON.stringify(part)).join('\n');
    return JSON.stringify(content);
  };
  const parseForgeText = text => {
    const value = String(text || '');
    const lines = value.split(/\r?\n/);
    const heading = lines.find(line => /\(forge search: [^)]+\)/.test(line)) || '';
    const engine = /\(forge search: ([^)]+)\)/.exec(heading)?.[1];
    const status = /^([a-z]+):/.exec(heading)?.[1];
    const counts = /(\d+) (?:entries visited|native file events observed) in .*?, (\d+) (?:files checked|native files inspected), (\d+) skipped, (\d+) binary (?:excluded|detections observed [(]coverage not exact[)]), (\d+) external targets\./.exec(heading);
    const summary = lines.find(line => /^(No matches found|Found \d+ matches|Found \d+ files|0 results retained)/.test(line)) || '';
    const paths = [];
    const re = /(?:^|\n)([^\r\n:]+):\r?\n\s+Line \d+:/g;
    let match;
    while ((match = re.exec(value))) paths.push(match[1].replaceAll('\\', '/'));
    return {
      heading, engine, status, summary, paths: paths.sort(),
      visited: counts ? Number(counts[1]) : undefined,
      filesChecked: counts ? Number(counts[2]) : undefined,
      skipped: counts ? Number(counts[3]) : undefined,
      binary: counts ? Number(counts[4]) : undefined,
      external: counts ? Number(counts[5]) : undefined,
      count: paths.length,
    };
  };
  const hostPaths = text => {
    const paths = [];
    for (const line of String(text || '').split(/\r?\n/)) {
      const match = /^([^:]+):(\d+): /.exec(line);
      if (match) paths.push(match[1].replaceAll('\\', '/'));
    }
    return paths.sort();
  };
  const countHostMatches = text => (String(text || '').match(/\bmany\.txt:\d+:/g) || []).length;
  const underRoot = (candidate, root) => {
    if (!candidate) return false;
    const norm = p => path.resolve(String(p)).toLowerCase();
    const c = norm(candidate);
    const r = norm(root);
    return c === r || c.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
  };
  const summarizeProbe = (events, watchOutside) => {
    const spawns = events.filter(event => event.kind === 'spawn').map(event => ({
      command: path.basename(String(event.command || '')).toLowerCase(),
      args: (event.args || []).map(String),
      cwd: event.cwd,
    }));
    const rgSpawns = spawns.filter(entry => entry.command === 'rg' || entry.command === 'rg.exe');
    const hostRg = rgSpawns.filter(entry => entry.args.includes('--line-number') && entry.args.includes('--color=never'));
    const forgeStdin = rgSpawns.filter(entry => entry.args.at(-1) === '-');
    const outsideAccesses = events.filter(event => ['open', 'read', 'list'].includes(event.kind) && underRoot(event.path, watchOutside));
    return {
      totalSpawns: spawns.length,
      rgSpawns: rgSpawns.length,
      hostRg: hostRg.length,
      forgeStdin: forgeStdin.length,
      forgePaths: rgSpawns.filter(entry => entry.args.includes('--json') && path.isAbsolute(entry.args.at(-1))).length,
      outsideAccesses: outsideAccesses.length,
      sampleRg: rgSpawns.slice(0, 4).map(entry => ({ args: entry.args, cwd: entry.cwd })),
    };
  };

  const fixtures = {
    plainFiles: { 'a.txt': 'scope-plain-token alpha\nsecond line\n', 'b.txt': 'no scope token here\n' },
    binary: Buffer.from([0, 1, 2, 0, ...Buffer.from('scope-binarytoken\u0000tail\n')]),
    denseLines: Array.from({ length: 14 }, (_, i) => `scope-dense-token line ${i + 1}`).join('\n') + '\n',
    // 100-file directory: above the fast path activation thresholds
    // (FAST_ACTIVATION_BATCH=16, FAST_ACTIVATION_TOTAL=64), so the fast path
    // truly activates for main and child instead of staying small-tree.
    fastDirFiles: Array.from({ length: 100 }, (_, i) => [`f-${String(i).padStart(3, '0')}.txt`, `scope-fast-token file ${i}\n`]),
    fastDirHitCount: 20,
    ignoreFiles: {
      '.gitignore': '*.tmp\n',
      'nested/.ignore': '!keep.tmp\n',
      'visible.ts': 'scope-ignore-token visible\n',
      'ignored.tmp': 'scope-ignore-token ignored-root\n',
      'nested/keep.tmp': 'scope-ignore-token keep\n',
      'nested/skip.tmp': 'scope-ignore-token skip\n',
      'nested/other.md': 'scope-ignore-token other\n',
      'nested/visible.ts': 'scope-ignore-token nested-visible\n',
    },
    expectedGlobAll: ['nested/keep.tmp', 'nested/other.md', 'nested/visible.ts', 'visible.ts'],
    expectedGlobNarrow: ['nested/keep.tmp'],
    // Pi host grep passes --glob straight to ripgrep, so **/* overrides ignore
    // files (unlike Forge, which intersects glob with ignore rules).
    expectedHostGlobAll: ['ignored.tmp', 'nested/keep.tmp', 'nested/other.md', 'nested/skip.tmp', 'nested/visible.ts', 'visible.ts'],
    outsideSecret: 'scope-outside-secret only-content\n',
  };

  const forgeScenarios = [
    { name: 'grep-no-match', tool: 'grep', args: { pattern: 'scope-absent-zzz', path: 'plain' } },
    { name: 'grep-binary', tool: 'grep', args: { pattern: 'scope-binarytoken', path: 'binary-only' } },
    { name: 'grep-limit5', tool: 'grep', args: { pattern: 'scope-dense-token', path: 'dense', limit: 5 } },
    { name: 'grep-fast-active', tool: 'grep', args: { pattern: 'scope-fast-token file (0?[0-9]|1[0-9])$', path: 'fast-dir', limit: 25 } },
    { name: 'grep-glob-all', tool: 'grep', args: { pattern: 'scope-ignore-token', path: 'ignore-tree', glob: '**/*' } },
    { name: 'grep-glob-narrow', tool: 'grep', args: { pattern: 'scope-ignore-token', path: 'ignore-tree', glob: '**/*.tmp' } },
    { name: 'grep-junction-follow-false', tool: 'grep', args: { pattern: 'scope-outside-secret', path: 'link', follow: false } },
  ];
  const hostScenarios = [
    { name: 'host-grep-no-match', tool: 'grep', args: { pattern: 'scope-absent-zzz', path: 'plain' } },
    { name: 'host-grep-binary', tool: 'grep', args: { pattern: 'scope-binarytoken', path: 'binary-only' } },
    { name: 'host-grep-limit5', tool: 'grep', args: { pattern: 'scope-dense-token', path: 'dense', limit: 5 } },
    { name: 'host-grep-glob-all', tool: 'grep', args: { pattern: 'scope-ignore-token', path: 'ignore-tree', glob: '**/*' } },
  ];
  // Candidate fast-path kill switch: covers the disable-fast-path scenario.
  const fastDisableEnv = { PI_FORGE_SEARCH_FAST: '0' };
  const modes = [
    { id: 'default', hasRg: true, env: {}, forge: true },
    { id: 'fast-disabled', hasRg: true, env: fastDisableEnv, forge: true },
    { id: 'no-rg', hasRg: false, env: {}, forge: true },
    { id: 'takeover-off', hasRg: true, env: { PI_FORGE_SEARCH_ENABLED: '0' }, forge: false },
  ];

  const cells = new Map();
  const serverRequests = [];
  let serverFailure;
  const scopeServer = createServer(async (req, res) => {
    try {
      assert.equal(req.method, 'POST');
      assert.equal(req.url, '/v1/chat/completions');
      let body = '';
      for await (const part of req) body += part;
      const request = JSON.parse(body);
      const tools = (request.tools || []).map(tool => ({
        name: tool.function?.name,
        description: tool.function?.description,
        parameters: tool.function?.parameters,
      })).filter(tool => tool.name);
      const toolNames = tools.map(tool => tool.name);
      const messages = request.messages || [];
      const input = JSON.stringify(messages);
      const tag = /SCOPE_TAG:([A-Za-z0-9_:-]+)/.exec(input)?.[1] || 'unknown';
      const parent = toolNames.includes('Agent');
      const state = cells.get(tag);
      if (!state) throw new Error(`scope-matrix request for unknown tag ${tag} parent=${parent} tools=${JSON.stringify(toolNames)} messages=${JSON.stringify(messages.map(message => ({ role: message.role, content: typeof message.content === 'string' ? message.content.slice(0, 300) : message.content })).slice(-4))}`);
      serverRequests.push({ tag, role: parent ? 'parent' : 'child', tools: toolNames, inputLength: input.length });
      if (parent) {
        if (!state.parentTools) state.parentTools = tools;
        state.parentRequests++;
      } else {
        if (!state.childTools) state.childTools = tools;
        state.childRequests++;
      }
      const steps = parent ? state.stepsParent : state.stepsChild;
      const results = parent ? state.parentResults : state.childResults;
      const assistantCount = messages.filter(message => message.role === 'assistant').length;
      const toolMessages = messages.filter(message => message.role === 'tool');
      if (assistantCount > 0 && toolMessages.length) {
        const previous = steps[assistantCount - 1];
        if (previous) results[previous.name] = { content: toolText(toolMessages.at(-1)) };
      }
      let response;
      if (assistantCount < steps.length) {
        response = { tool: steps[assistantCount].tool, args: steps[assistantCount].args };
      } else {
        response = { text: parent ? 'scope-matrix-parent-complete' : 'scope-matrix-child-complete' };
      }
      if (response.tool) Object.assign(serverRequests.at(-1), { callId: `scope-call-${serverRequests.length}`, scenario: steps[assistantCount].name });
      const id = `scope-${serverRequests.length}`;
      const delta = response.tool
        ? { tool_calls: [{ index: 0, id: `scope-call-${serverRequests.length}`, type: 'function', function: { name: response.tool, arguments: JSON.stringify(response.args) } }] }
        : { content: response.text };
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: {}, finish_reason: response.tool ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })}\n\n`);
      res.end('data: [DONE]\n\n');
    } catch (error) {
      serverFailure = error;
      res.writeHead(500);
      res.end(String(error));
    }
  });
  await new Promise(resolve => scopeServer.listen(0, '127.0.0.1', resolve));
  const scopePort = scopeServer.address().port;
  const scopeRoot = mkdtempSync(path.join(process.env.PI_FORGE_SCOPE_TEMP || scopeHere, '.stage4-scope-'));
  const launched = [];
  const evidence = {
    task: 'accelerate-native-project-search 2.1/2.4 real Pi RPC main/child scope matrix',
    recordedAt: new Date().toISOString(),
    extension: scopeExtension,
    port: scopePort,
    modes: modes.map(mode => ({ id: mode.id, forge: mode.forge, hasRg: mode.hasRg, env: mode.env })),
    cells: {},
    ok: false,
  };
  let currentCellId;
  try {
    for (const mode of modes) {
      currentCellId = mode.id;
      const cellRoot = path.join(scopeRoot, mode.id);
      const work = path.join(cellRoot, 'work');
      const outside = path.join(cellRoot, 'outside');
      const bin = path.join(cellRoot, 'bin');
      for (const dir of [work, outside, bin]) mkdirSync(dir, { recursive: true });
      const fsState = createIsolatedEnv(cellRoot);
      const agent = fsState.agent;
      if (mode.hasRg) copyFileSync(rgBinary, path.join(bin, 'rg.exe'));
      const probeLog = path.join(cellRoot, 'probe.jsonl');
      const env = {
        ...fsState.env,
        PATH: [bin, path.dirname(process.execPath), path.join(process.env.SystemRoot, 'System32')].join(path.delimiter),
        OFFLINE_LOCAL_PORT: String(scopePort),
        SHELL_BENCH_PROBE_LOG: probeLog,
        SHELL_BENCH_WATCH_ROOTS: JSON.stringify([outside]),
        SHELL_BENCH_SLOW_READ_MS: '0',
        ...mode.env,
      };
      const telemetry = path.join(cellRoot, 'search-results.jsonl');
      const subscriber = path.join(cellRoot, 'search-results.cjs');
      writeFileSync(subscriber, `require('node:diagnostics_channel').subscribe('pi-forge:search-result', event => require('node:fs').appendFileSync(${JSON.stringify(telemetry)}, JSON.stringify(event) + String.fromCharCode(10)));`);
      env.NODE_OPTIONS = `${fsState.env.NODE_OPTIONS} --require="${subscriber.split(path.sep).join('/')}" --require="${path.join(scopeHere, 'shell-search-bench-probe.cjs').replaceAll('\\', '/')}"`;
      writeFileSync(path.join(agent, 'models.json'), JSON.stringify({ providers: { 'offline-script': { baseUrl: `http://127.0.0.1:${scopePort}/v1`, api: 'openai-completions', apiKey: 'fixture-only', models: [{ id: 'script', name: 'Script', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 512 }] } } }));
      writeFileSync(path.join(agent, 'forgeharness.json'), JSON.stringify({ subagentModel: 'offline-script/script', maxConcurrent: 4, permissionMode: 'standard' }));
      mkdirSync(path.join(agent, 'agents'));
      writeFileSync(path.join(agent, 'agents', 'scope-explore.md'), '---\nname: scope-explore\ndescription: Scope matrix exploration role\ntools: read, grep, find\nextensions: false\nskills: false\n---\nExecute the scripted search fixture and report results.\n');

      // Fixture tree: per-scenario target directories so main and child can use
      // the exact same target, path and query without cross-scenario noise.
      mkdirSync(path.join(work, 'plain'), { recursive: true });
      for (const [name, content] of Object.entries(fixtures.plainFiles)) writeFileSync(path.join(work, 'plain', name), content);
      mkdirSync(path.join(work, 'binary-only'), { recursive: true });
      writeFileSync(path.join(work, 'binary-only', 'blob.bin'), fixtures.binary);
      writeFileSync(path.join(work, 'binary-only', 'empty.txt'), '');
      mkdirSync(path.join(work, 'dense'), { recursive: true });
      writeFileSync(path.join(work, 'dense', 'many.txt'), fixtures.denseLines);
      mkdirSync(path.join(work, 'fast-dir'), { recursive: true });
      for (const [name, content] of fixtures.fastDirFiles) writeFileSync(path.join(work, 'fast-dir', name), content);
      const ignoreRoot = path.join(work, 'ignore-tree');
      mkdirSync(path.join(ignoreRoot, '.git'), { recursive: true });
      mkdirSync(path.join(ignoreRoot, 'nested'), { recursive: true });
      for (const [name, content] of Object.entries(fixtures.ignoreFiles)) writeFileSync(path.join(ignoreRoot, name), content);
      writeFileSync(path.join(outside, 'secret.txt'), fixtures.outsideSecret);
      symlinkSync(outside, path.join(work, 'link'), 'junction');

      const versions = checkVersions(scopePi, env, path.join(cellRoot, 'coverage'));
      const tag = `scope-${mode.id}-${process.pid}-${Date.now()}`;
      const scenarios = mode.forge ? forgeScenarios : hostScenarios;
      const agentStep = {
        name: 'agent-spawn', tool: 'Agent',
        args: { prompt: `SCOPE_TAG:${tag} CHILD`, description: 'scope matrix child', subagent_type: 'scope-explore', model: 'offline-script/script' },
      };
      const cellState = {
        stepsParent: [agentStep, ...scenarios],
        stepsChild: scenarios,
        parentTools: null,
        childTools: null,
        parentResults: {},
        childResults: {},
        parentRequests: 0,
        childRequests: 0,
      };
      cells.set(tag, cellState);
      const installed = process.argv.includes('--scope-install');
      const packageDir = path.dirname(path.dirname(scopeExtension));
      const manage = action => {
        assert.equal(path.resolve(env.PI_CODING_AGENT_DIR), path.resolve(agent));
        assert(path.resolve(agent).startsWith(path.resolve(cellRoot) + path.sep));
        const command = [scopePi, action, packageDir].map(value => '"' + value + '"').join(' ');
        const result = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', '"' + command + '"'], {
          env, cwd: work, windowsHide: true, windowsVerbatimArguments: true, timeout: 30000, encoding: 'utf8',
        });
        assert.equal(result.status, 0, result.stderr);
        const packages = JSON.parse(readFileSync(path.join(agent, 'settings.json'), 'utf8')).packages ?? [];
        assert.deepEqual(packages.map(source => path.resolve(agent, source)), action === 'install' ? [packageDir] : []);
      };
      if (installed) manage('install');
      const args = [
        '--mode', 'rpc', '--session-id', `scope-${mode.id}`, '--offline',
        ...(installed ? [] : ['--no-extensions']), '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files',
        // Preserve the original stage4-search main-session protection for
        // Forge takeover modes; takeover-off deliberately leaves host builtins
        // enabled so Pi's native grep/find are the ones under test.
        ...(mode.forge ? ['--no-builtin-tools'] : []),
        '--tools', 'read,grep,find,Agent',
        '--provider', 'offline-script', '--model', 'script', ...(installed ? [] : ['--extension', scopeExtension]),
      ];
      const quoted = [scopePi, ...args].map(value => `"${value.replaceAll('"', '""')}"`).join(' ');
      const child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoted}"`], {
        cwd: work, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: true,
      });
      const processState = { child, records: [], stderr: '', exit: undefined };
      launched.push(processState);
      const confirms = [];
      let buffer = '';
      let closing = false;
      child.stdout.on('data', chunk => {
        buffer += chunk.toString();
        let newline;
        while ((newline = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (!line) continue;
          try {
            const event = JSON.parse(line);
            processState.records.push(event);
            if (event.type === 'extension_ui_request' && event.method === 'confirm') {
              confirms.push(event);
              child.stdin.write(JSON.stringify({ type: 'extension_ui_response', id: event.id, confirmed: false }) + '\n');
            }
            if (event.type === 'agent_settled' && !closing) { closing = true; child.stdin.end(); }
          } catch { processState.stderr += `\ninvalid RPC: ${line}`; }
        }
      });
      child.stderr.on('data', chunk => { processState.stderr += chunk; });
      child.on('error', error => { processState.stderr += String(error); });
      child.on('exit', (code, signal) => { processState.exit = { code, signal }; });
      child.stdin.write(JSON.stringify({ id: 'commands', type: 'get_commands' }) + '\n');
      child.stdin.write(JSON.stringify({ id: 'prompt', type: 'prompt', message: `Execute scope matrix SCOPE_TAG:${tag}.` }) + '\n');
      const end = Date.now() + 60000;
      while (Date.now() < end) {
        if (serverFailure) throw serverFailure;
        if (processState.records.some(event => event.type === 'agent_settled') || processState.exit) break;
        await scopeWait(50);
      }
      if (!processState.exit) {
        if (!closing) { closing = true; child.stdin.end(); }
        const closeEnd = Date.now() + 20000;
        while (Date.now() < closeEnd && !processState.exit) await scopeWait(50);
      }
      assert(processState.exit, `scope-matrix ${mode.id}: Pi did not exit; stderr=${processState.stderr}`);
      assert.equal(processState.exit.code, 0, `scope-matrix ${mode.id}: ${processState.stderr}`);
      assert(!processState.records.some(event => event.type === 'extension_error'), `scope-matrix ${mode.id} extension error: ${JSON.stringify(processState.records.filter(event => event.type === 'extension_error'))}`);
      assert(processState.records.some(event => event.type === 'agent_settled'), `scope-matrix ${mode.id}: missing agent_settled`);

      assert(cellState.parentTools && cellState.childTools,
        `scope-matrix ${mode.id}: missing provider tool tables main=${!!cellState.parentTools} child=${!!cellState.childTools}`);
      assert(cellState.parentRequests > 0 && cellState.childRequests > 0,
        `scope-matrix ${mode.id}: missing main/child provider requests parent=${cellState.parentRequests} child=${cellState.childRequests}`);

      const parentEnds = processState.records.filter(event => event.type === 'tool_execution_end');
      const parentSearchEnds = parentEnds.filter(event => event.toolName !== 'Agent');
      const scenarioReport = {};
      for (const [index, scenario] of scenarios.entries()) {
        const endEvent = parentSearchEnds[index];
        const mainContent = cellState.parentResults[scenario.name]?.content ?? '';
        const childContent = cellState.childResults[scenario.name]?.content ?? '';
        const details = endEvent?.result?.details;
        scenarioReport[scenario.name] = {
          args: scenario.args,
          main: { text: mainContent, isError: endEvent?.isError, details },
          child: { text: childContent },
          parsed: { main: parseForgeText(mainContent), child: parseForgeText(childContent) },
        };
      }
      const probeSummary = summarizeProbe(readJsonLines(probeLog), outside);
      const network = readJsonLines(fsState.networkLog);
      assertLoopbackOnly(fsState.networkLog, scopePort);
      const messages = processState.records.filter(event => event.type === 'message_end' && event.message?.role === 'assistant').map(event => event.message);
      assert(messages.length > 0, `scope-matrix ${mode.id}: no assistant messages`);
      for (const message of messages) {
        assert.equal(message.provider, 'offline-script', `scope-matrix ${mode.id}: non-fixture provider ${message.provider}`);
        assert.equal(message.usage?.totalTokens ?? 0, 0, `scope-matrix ${mode.id}: non-zero fixture tokens ${JSON.stringify(message.usage)}`);
      }
      const commandsResponse = processState.records.find(event => event.type === 'response' && event.id === 'commands');
      const extensionCommands = commandsResponse?.data?.commands?.filter(command => command.source === 'extension').map(command => command.name).sort() ?? [];
      const cellReport = {
        mode: mode.id,
        env: mode.env,
        versions,
        extensionCommands,
        parentRequests: cellState.parentRequests,
        childRequests: cellState.childRequests,
        tools: {
          main: cellState.parentTools,
          child: cellState.childTools,
        },
        scenarios: scenarioReport,
        confirms: confirms.map(confirm => ({ title: confirm.title, message: String(confirm.message || '').slice(0, 400) })),
        probe: probeSummary,
        networkEvents: network.length,
        outboundAttempts: network.filter(row => row.kind !== 'allowed-loopback').length,
        tokens: 0,
      };
      evidence.cells[mode.id] = cellReport;

      const toolMap = tools => Object.fromEntries((tools || []).map(tool => [tool.name, tool]));
      const assertToolSurface = () => {
        for (const [role, tools] of [['main', cellState.parentTools], ['child', cellState.childTools]]) {
          const map = toolMap(tools);
          assert(map.grep && map.find, `scope-matrix ${mode.id}/${role}: missing grep/find in tool table ${JSON.stringify(Object.keys(map))}`);
          const grepDesc = map.grep.description || '';
          const findDesc = map.find.description || '';
          const grepProps = map.grep.parameters?.properties ?? {};
          const findProps = map.find.parameters?.properties ?? {};
          if (mode.forge) {
            assert(/Search file contents by regex or literal/i.test(grepDesc), `scope-matrix ${mode.id}/${role}: grep is not Forge tool: ${grepDesc.slice(0, 200)}`);
            assert(/Locate filenames by glob/i.test(findDesc), `scope-matrix ${mode.id}/${role}: find is not Forge tool: ${findDesc.slice(0, 200)}`);
            assert(/Links followed by default/i.test(grepDesc), `scope-matrix ${mode.id}/${role}: grep missing link contract: ${grepDesc.slice(0, 200)}`);
            assert(grepProps.hidden && grepProps.follow, `scope-matrix ${mode.id}/${role}: grep schema missing hidden/follow: ${JSON.stringify(Object.keys(grepProps))}`);
            assert(findProps.hidden && findProps.follow, `scope-matrix ${mode.id}/${role}: find schema missing hidden/follow: ${JSON.stringify(Object.keys(findProps))}`);
          } else {
            assert(/Search file contents for a pattern/i.test(grepDesc), `scope-matrix ${mode.id}/${role}: grep is not host tool: ${grepDesc.slice(0, 200)}`);
            assert(/Search for files by glob pattern/i.test(findDesc), `scope-matrix ${mode.id}/${role}: find is not host tool: ${findDesc.slice(0, 200)}`);
            assert(!grepProps.hidden && !grepProps.follow, `scope-matrix ${mode.id}/${role}: host grep schema unexpectedly has hidden/follow: ${JSON.stringify(Object.keys(grepProps))}`);
            assert(!findProps.hidden && !findProps.follow, `scope-matrix ${mode.id}/${role}: host find schema unexpectedly has hidden/follow: ${JSON.stringify(Object.keys(findProps))}`);
          }
        }
      };
      assertToolSurface();
      assert.equal(cellReport.outboundAttempts, 0, `scope-matrix ${mode.id}: outbound network event`);
      assert.equal(probeSummary.outsideAccesses, 0, `scope-matrix ${mode.id}: outside target accessed ${JSON.stringify(probeSummary)}`);

      if (mode.forge) {
        const checkParsed = (name, role, parsed, text) => {
          assert(parsed.engine, `scope-matrix ${mode.id}/${name}/${role}: missing backend marker in ${JSON.stringify(text.slice(0, 300))}`);
          if (mode.id === 'no-rg') assert.equal(parsed.engine, 'builtin-js', `scope-matrix ${mode.id}/${name}/${role}: expected builtin-js backend, got ${parsed.engine}`);
          else assert.notEqual(parsed.engine, 'builtin-js', `scope-matrix ${mode.id}/${name}/${role}: expected rg-backed backend, got ${parsed.engine}`);
        };
        const scenario = name => {
          const entry = scenarioReport[name];
          assert(entry, `scope-matrix ${mode.id}: missing scenario ${name}`);
          assert(entry.main.isError !== undefined, `scope-matrix ${mode.id}/${name}: missing main RPC tool result event`);
          return entry;
        };
        const observed = readJsonLines(telemetry);
        for (const step of forgeScenarios) {
          const entry = scenario(step.name);
          const request = serverRequests.find(r => r.tag === tag && r.role === 'child' && r.scenario === step.name);
          const replies = observed.filter(r => r.callId === request?.callId);
          assert.equal(replies.length, 1, `Worker ${step.name} missing or duplicate metadata: ${JSON.stringify(observed.map(r => r.callId))}`);
          entry.child.details = replies[0].metadata;
          for (const key of ['engine', 'status', 'complete', 'read', 'matches', 'fastPath', 'fastPathReader', 'fastPathReason']) {
            assert.equal(entry.child.details[key], entry.main.details[key], `Worker ${step.name} differs on ${key}`);
          }
          if (step.name === 'grep-fast-active') for (const result of [entry.child, entry.main]) {
            if (result.details.native === true) {
              assert.equal(result.details.read, 0);
              assert.equal(result.details.fastPathStats.readFiles, 0);
            } else {
              assert.equal(result.details.fastPathStats.readBytes, fixtures.fastDirFiles.reduce((sum, [, body]) => sum + Buffer.byteLength(body), 0));
            }
          }
        }
        const standard = ['grep-no-match', 'grep-binary', 'grep-limit5', 'grep-fast-active', 'grep-glob-all', 'grep-glob-narrow'];
        for (const name of standard) {
          const entry = scenario(name);
          assert.equal(entry.main.isError, false, `scope-matrix ${mode.id}/${name}: main tool error ${entry.main.text.slice(0, 300)}`);
          checkParsed(name, 'main', entry.parsed.main, entry.main.text);
          checkParsed(name, 'child', entry.parsed.child, entry.child.text);
          assert(entry.main.details && typeof entry.main.details === 'object', `scope-matrix ${mode.id}/${name}: missing structured metadata`);
        }
        // The controlled reader only activates in the no-rg cell.
        if (mode.id !== 'no-rg') {
          assert.equal(probeSummary.forgeStdin, 0);
          assert(probeSummary.forgePaths >= standard.length, JSON.stringify(probeSummary));
        }
        if (mode.id !== 'takeover-off') {
          const expectedReason = mode.id === 'fast-disabled' ? 'disabled' : 'small-tree';
          for (const name of [...standard, 'grep-junction-follow-false']) {
            const entry = scenario(name);
            const details = entry.main.details ?? {};
            const stats = details.fastPathStats ?? {};
            assert(typeof stats.readFiles === 'number' && typeof stats.readBytes === 'number', `scope-matrix ${mode.id}/${name}: fastPathStats.readFiles/readBytes missing ${JSON.stringify(stats)}`);
            assert(typeof stats.statCalls === 'number' && typeof stats.readBatches === 'number', `scope-matrix ${mode.id}/${name}: fastPathStats counters missing ${JSON.stringify(stats)}`);
            if (details.native === true) {
              assert.equal(details.read, 0);
              assert.equal(stats.readFiles, 0);
              assert.equal(details.fallbackReason, undefined);
            } else if (name === 'grep-fast-active' && mode.id !== 'fast-disabled') {
              assert.equal(details.fastPath, 'active', `scope-matrix ${mode.id}/${name}: fastPath must activate on 100-file dir, got ${details.fastPath} reason=${details.fastPathReason}`);
              if (process.argv.includes('--scope-without-koffi')) {
                assert.equal(details.fastPathReader, 'js');
                assert.equal(details.fastPathReason, 'init-failed: koffi module not found');
              } else {
                assert.equal(details.fastPathReader, 'windows-native');
                assert(!details.fastPathReason, 'native reader must not carry a fallback reason');
              }
              assert(stats.readFiles >= fixtures.fastDirFiles.length);
              assert(stats.readBytes > 0);
            } else {
              assert.equal(details.fastPath, 'fallback', `scope-matrix ${mode.id}/${name}: fastPath must be fallback, got ${details.fastPath}`);
              assert.equal(details.fastPathReason, expectedReason, `scope-matrix ${mode.id}/${name}: fastPathReason ${details.fastPathReason}`);
            }
            if (name === 'grep-junction-follow-false') {
              assert.equal(stats.readFiles, 0, `scope-matrix ${mode.id}/${name}: junction rejection must read zero bodies ${JSON.stringify(stats)}`);
            } else if (details.native !== true) {
              // readFiles counts every body read attempt (including files later
              // skipped as ignored/binary), so it is >= the eligible files checked.
              assert(stats.readFiles >= entry.main.details.read, `scope-matrix ${mode.id}/${name}: fastPathStats.readFiles ${stats.readFiles} < files checked ${entry.main.details.read}`);
            }
          }
        }
        {
          // grep-fast-active: 100-file dir crosses the activation thresholds —
          // real main/child fast-path execution, same target both roles.
          const entry = scenario('grep-fast-active');
          const { main, child } = entry.parsed;
          assert.equal(main.count, fixtures.fastDirHitCount, `scope-matrix ${mode.id}/grep-fast-active main matches ${main.count}`);
          assert.equal(child.count, fixtures.fastDirHitCount, `scope-matrix ${mode.id}/grep-fast-active child matches ${child.count}`);
          assert.equal(main.status, 'completed', `scope-matrix ${mode.id}/grep-fast-active main status ${main.heading}`);
          assert.equal(child.status, 'completed', `scope-matrix ${mode.id}/grep-fast-active child status ${child.heading}`);
          assert(/Found 20 matches/.test(main.summary) && /Found 20 matches/.test(child.summary), `scope-matrix ${mode.id}/grep-fast-active summary main=${main.summary} child=${child.summary}`);
          assert.deepEqual({ matches: entry.main.details.matches, complete: entry.main.details.complete, status: entry.main.details.status }, { matches: fixtures.fastDirHitCount, complete: true, status: 'completed' }, `scope-matrix ${mode.id}/grep-fast-active metadata ${JSON.stringify(entry.main.details)}`);
        }
        {
          const entry = scenario('grep-no-match');
          const { main, child } = entry.parsed;
          assert.equal(main.status, 'completed', `scope-matrix ${mode.id}/grep-no-match main status ${main.heading}`);
          assert.equal(child.status, 'completed', `scope-matrix ${mode.id}/grep-no-match child status ${child.heading}`);
          assert.equal(main.count, 0, `scope-matrix ${mode.id}/grep-no-match main matches ${main.count}`);
          assert.equal(child.count, 0, `scope-matrix ${mode.id}/grep-no-match child matches ${child.count}`);
          assert(/No matches found/.test(main.summary) && /No matches found/.test(child.summary), `scope-matrix ${mode.id}/grep-no-match summary main=${main.summary} child=${child.summary}`);
          assert.equal(main.binary, 0, `scope-matrix ${mode.id}/grep-no-match main binary ${main.binary}`);
          assert.equal(child.binary, 0, `scope-matrix ${mode.id}/grep-no-match child binary ${child.binary}`);
          assert.deepEqual({ matches: entry.main.details.matches, complete: entry.main.details.complete, status: entry.main.details.status, binary: entry.main.details.binary }, { matches: 0, complete: true, status: 'completed', binary: 0 }, `scope-matrix ${mode.id}/grep-no-match metadata ${JSON.stringify(entry.main.details)}`);
        }
        {
          const entry = scenario('grep-binary');
          const { main, child } = entry.parsed;
          assert.equal(main.status, 'completed', `scope-matrix ${mode.id}/grep-binary main status ${main.heading}`);
          assert.equal(child.status, 'completed', `scope-matrix ${mode.id}/grep-binary child status ${child.heading}`);
          assert.equal(main.count, 0, `scope-matrix ${mode.id}/grep-binary main matches ${main.count}`);
          assert.equal(child.count, 0, `scope-matrix ${mode.id}/grep-binary child matches ${child.count}`);
          assert(/eligible text/i.test(main.summary) && /binary excluded/i.test(main.summary), `scope-matrix ${mode.id}/grep-binary main summary=${main.summary}`);
          assert(/eligible text/i.test(child.summary) && /binary excluded/i.test(child.summary), `scope-matrix ${mode.id}/grep-binary child summary=${child.summary}`);
          assert.equal(main.binary, 1, `scope-matrix ${mode.id}/grep-binary main binary ${main.binary}`);
          assert.equal(child.binary, 1, `scope-matrix ${mode.id}/grep-binary child binary ${child.binary}`);
          assert.deepEqual({ matches: entry.main.details.matches, complete: entry.main.details.complete, status: entry.main.details.status, binary: entry.main.details.binary }, { matches: 0, complete: true, status: 'completed', binary: 1 }, `scope-matrix ${mode.id}/grep-binary metadata ${JSON.stringify(entry.main.details)}`);
          assert(!entry.main.text.includes('scope-binarytoken') && !entry.child.text.includes('scope-binarytoken'), `scope-matrix ${mode.id}/grep-binary leaked binary content`);
        }
        {
          const entry = scenario('grep-limit5');
          const { main, child } = entry.parsed;
          assert.equal(main.status, 'partial', `scope-matrix ${mode.id}/grep-limit5 main status ${main.heading}`);
          assert.equal(child.status, 'partial', `scope-matrix ${mode.id}/grep-limit5 child status ${child.heading}`);
          assert.equal(main.count, 5, `scope-matrix ${mode.id}/grep-limit5 main count ${main.count}`);
          assert.equal(child.count, 5, `scope-matrix ${mode.id}/grep-limit5 child count ${child.count}`);
          assert(/result limit reached/i.test(main.heading) && /possibly incomplete/i.test(main.heading), `scope-matrix ${mode.id}/grep-limit5 main heading ${main.heading}`);
          assert(/result limit reached/i.test(child.heading) && /possibly incomplete/i.test(child.heading), `scope-matrix ${mode.id}/grep-limit5 child heading ${child.heading}`);
          assert(/Found 5 matches/.test(main.summary) && /Found 5 matches/.test(child.summary), `scope-matrix ${mode.id}/grep-limit5 summary main=${main.summary} child=${child.summary}`);
          assert(!/No matches found/.test(main.summary), `scope-matrix ${mode.id}/grep-limit5 claimed absence`);
          assert.deepEqual({ matches: entry.main.details.matches, complete: entry.main.details.complete, status: entry.main.details.status, reason: entry.main.details.reason }, { matches: 5, complete: false, status: 'partial', reason: 'result limit reached' }, `scope-matrix ${mode.id}/grep-limit5 metadata ${JSON.stringify(entry.main.details)}`);
        }
        {
          const entry = scenario('grep-glob-all');
          const { main, child } = entry.parsed;
          assert.deepEqual(main.paths, fixtures.expectedGlobAll, `scope-matrix ${mode.id}/grep-glob-all main paths ${JSON.stringify(main.paths)}`);
          assert.deepEqual(child.paths, fixtures.expectedGlobAll, `scope-matrix ${mode.id}/grep-glob-all child paths ${JSON.stringify(child.paths)}`);
          assert.equal(main.status, 'completed', `scope-matrix ${mode.id}/grep-glob-all main status ${main.heading}`);
          assert.equal(child.status, 'completed', `scope-matrix ${mode.id}/grep-glob-all child status ${child.heading}`);
          assert(!entry.main.text.includes('skip.tmp') && !entry.main.text.includes('ignored.tmp'), `scope-matrix ${mode.id}/grep-glob-all main leaked ignored file`);
          assert(!entry.child.text.includes('skip.tmp') && !entry.child.text.includes('ignored.tmp'), `scope-matrix ${mode.id}/grep-glob-all child leaked ignored file`);
          assert.deepEqual({ matches: entry.main.details.matches, complete: entry.main.details.complete, status: entry.main.details.status }, { matches: 4, complete: true, status: 'completed' }, `scope-matrix ${mode.id}/grep-glob-all metadata ${JSON.stringify(entry.main.details)}`);
        }
        {
          const entry = scenario('grep-glob-narrow');
          const { main, child } = entry.parsed;
          assert.deepEqual(main.paths, fixtures.expectedGlobNarrow, `scope-matrix ${mode.id}/grep-glob-narrow main paths ${JSON.stringify(main.paths)}`);
          assert.deepEqual(child.paths, fixtures.expectedGlobNarrow, `scope-matrix ${mode.id}/grep-glob-narrow child paths ${JSON.stringify(child.paths)}`);
          assert.equal(main.status, 'completed', `scope-matrix ${mode.id}/grep-glob-narrow main status ${main.heading}`);
          assert.equal(child.status, 'completed', `scope-matrix ${mode.id}/grep-glob-narrow child status ${child.heading}`);
          assert.deepEqual({ matches: entry.main.details.matches, complete: entry.main.details.complete, status: entry.main.details.status }, { matches: 1, complete: true, status: 'completed' }, `scope-matrix ${mode.id}/grep-glob-narrow metadata ${JSON.stringify(entry.main.details)}`);
        }
        {
          const entry = scenario('grep-junction-follow-false');
          const { main, child } = entry.parsed;
          assert.equal(entry.main.isError, true, `scope-matrix ${mode.id}/junction: main must be an error result, got ${entry.main.text.slice(0, 300)}`);
          assert(/symbolic link|junction/i.test(entry.main.text) && /real path/i.test(entry.main.text), `scope-matrix ${mode.id}/junction main message ${entry.main.text.slice(0, 300)}`);
          assert(/symbolic link|junction/i.test(entry.child.text) && /real path/i.test(entry.child.text), `scope-matrix ${mode.id}/junction child message ${entry.child.text.slice(0, 300)}`);
          assert.equal(main.status, 'failed', `scope-matrix ${mode.id}/junction main status ${main.heading}`);
          assert.equal(child.status, 'failed', `scope-matrix ${mode.id}/junction child status ${child.heading}`);
          assert(!entry.main.text.includes('scope-outside-secret') && !entry.child.text.includes('scope-outside-secret'), `scope-matrix ${mode.id}/junction leaked outside content`);
          assert.deepEqual({ status: entry.main.details.status, complete: entry.main.details.complete, read: entry.main.details.read }, { status: 'failed', complete: false, read: 0 }, `scope-matrix ${mode.id}/junction metadata ${JSON.stringify(entry.main.details)}`);
          assert.equal(confirms.length, 0, `scope-matrix ${mode.id}/junction asked external confirmation: ${JSON.stringify(cellReport.confirms)}`);
        }
        if (mode.id === 'no-rg') {
          assert.equal(probeSummary.rgSpawns, 0, `scope-matrix ${mode.id}: builtin-js fallback spawned rg ${JSON.stringify(probeSummary.sampleRg)}`);
        }
      } else {
        // Takeover off: only safe local files; the host's own grep/find tools
        // and implementations must be the ones executing.
        const entryNoMatch = scenarioReport['host-grep-no-match'];
        const entryBinary = scenarioReport['host-grep-binary'];
        const entryLimit = scenarioReport['host-grep-limit5'];
        const entryGlob = scenarioReport['host-grep-glob-all'];
        for (const [name, entry] of [['host-grep-no-match', entryNoMatch], ['host-grep-binary', entryBinary], ['host-grep-limit5', entryLimit], ['host-grep-glob-all', entryGlob]]) {
          assert(entry && entry.main.isError === false, `scope-matrix ${mode.id}/${name}: expected successful host result, got ${JSON.stringify(entry?.main?.text?.slice(0, 300))}`);
          assert(!/\(forge search:/.test(entry.main.text), `scope-matrix ${mode.id}/${name}: Forge search still handled safe local file`);
          assert(!/\(forge search:/.test(entry.child.text), `scope-matrix ${mode.id}/${name}: child Forge search still handled safe local file`);
        }
        assert(/No matches found/.test(entryNoMatch.main.text) && /No matches found/.test(entryNoMatch.child.text), `scope-matrix ${mode.id}/host-grep-no-match output main=${entryNoMatch.main.text.slice(0, 200)} child=${entryNoMatch.child.text.slice(0, 200)}`);
        assert(/No matches found/.test(entryBinary.main.text) && /No matches found/.test(entryBinary.child.text), `scope-matrix ${mode.id}/host-grep-binary output main=${entryBinary.main.text.slice(0, 200)} child=${entryBinary.child.text.slice(0, 200)}`);
        assert.equal(countHostMatches(entryLimit.main.text), 5, `scope-matrix ${mode.id}/host-grep-limit5 main lines ${JSON.stringify(entryLimit.main.text.slice(0, 500))}`);
        assert.equal(countHostMatches(entryLimit.child.text), 5, `scope-matrix ${mode.id}/host-grep-limit5 child lines ${JSON.stringify(entryLimit.child.text.slice(0, 500))}`);
        assert(/5 matches limit reached/.test(entryLimit.main.text) && /5 matches limit reached/.test(entryLimit.child.text), `scope-matrix ${mode.id}/host-grep-limit5 missing host limit notice`);
        assert.deepEqual(hostPaths(entryGlob.main.text), fixtures.expectedHostGlobAll, `scope-matrix ${mode.id}/host-grep-glob-all main paths ${JSON.stringify(hostPaths(entryGlob.main.text))}`);
        assert.deepEqual(hostPaths(entryGlob.child.text), fixtures.expectedHostGlobAll, `scope-matrix ${mode.id}/host-grep-glob-all child paths ${JSON.stringify(hostPaths(entryGlob.child.text))}`);
        assert(probeSummary.hostRg >= 8, `scope-matrix ${mode.id}: host rg implementation not observed (${JSON.stringify(probeSummary)})`);
        assert.equal(probeSummary.forgeStdin, 0, `scope-matrix ${mode.id}: Forge stdin rg invocation observed while takeover off ${JSON.stringify(probeSummary.sampleRg)}`);
      }
      if (installed) { manage('remove'); cellReport.installedAndRemoved = true; }
    }
    evidence.ok = true;
    console.log(JSON.stringify({ ok: true, extension: scopeExtension, cells: Object.fromEntries(Object.entries(evidence.cells).map(([id, cell]) => [id, {
      parentRequests: cell.parentRequests,
      childRequests: cell.childRequests,
      engines: Object.fromEntries(Object.entries(cell.scenarios).map(([name, entry]) => [name, { main: entry.parsed.main.engine ?? null, child: entry.parsed.child.engine ?? null }])),
      probe: cell.probe,
      confirms: cell.confirms.length,
      outboundAttempts: cell.outboundAttempts,
      tokens: cell.tokens,
      versions: cell.versions,
    }])) }));
  } catch (error) {
    evidence.ok = false;
    evidence.failure = { cell: currentCellId, message: error?.message ?? String(error), stack: error?.stack ?? null };
    console.error(JSON.stringify(evidence.failure));
    throw error;
  } finally {
    for (const state of launched) {
      if (state.child.exitCode === null) {
        try { spawnSync('taskkill', ['/pid', String(state.child.pid), '/T', '/F'], { windowsHide: true }); } catch { /* best effort */ }
      }
    }
    scopeServer.close();
    rmSync(scopeRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    if (scopeOut) {
      mkdirSync(path.dirname(scopeOut), { recursive: true });
      writeFileSync(scopeOut, JSON.stringify(evidence, null, 2));
    }
  }
}
