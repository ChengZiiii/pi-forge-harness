import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createIsolatedEnv, assertLoopbackOnly } from './hardened-env.mjs';
import { checkVersions } from './version-check.mjs';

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
