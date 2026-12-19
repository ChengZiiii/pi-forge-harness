import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createIsolatedEnv, readJsonl } from '../../../tests/offline/hardened-env.mjs';

// Probe host for real Windows Terminal TUI acceptance (4.4). Starts a loopback
// scripted provider and opens a real Windows Terminal window running Pi 1.10.0
// in an isolated environment. Typing RUN in the TUI dispatches four background
// workers (3 running + 1 queued, streams held); TODO creates a todo alongside;
// RELEASE completes all workers; /new switches session; HELLO proves input.
const here = path.dirname(fileURLToPath(import.meta.url));
const root = mkdtempSync(path.join(here, '.wt44-'));
const work = path.join(root, 'work');
mkdirSync(work, { recursive: true });

let failure;
let turn = 0;
const pendingChildren = new Map();
const events = [];
let childCounter = 0;

function sseToolCalls(res, id, call) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: `${id}-call`, type: 'function', function: { name: call.tool, arguments: JSON.stringify(call.args) } }] }, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })}\n\n`);
  res.end('data: [DONE]\n\n');
}
function sseText(res, id, text) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })}\n\n`);
  res.end('data: [DONE]\n\n');
}
function messageText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(part => typeof part === 'string' ? part : part?.text ?? '').join('\n');
  return JSON.stringify(content ?? '');
}
function lastUserText(messages) {
  const users = (messages || []).filter(message => message.role === 'user');
  return messageText(users.at(-1)?.content ?? '');
}
function activeToolResults(messages) {
  let lastUser = -1;
  for (let i = 0; i < (messages || []).length; i++) if (messages[i].role === 'user') lastUser = i;
  return (messages || []).slice(lastUser + 1).filter(message => message.role === 'tool');
}
function releaseAll() {
  for (const [tag, res] of pendingChildren) {
    if (!res.writableEnded && !res.destroyed) sseText(res, `child-${tag}`, `worker-result-${tag}`);
    pendingChildren.delete(tag);
  }
}
const server = createServer(async (req, res) => {
  try {
    let body = '';
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    const tools = (request.tools || []).map(tool => tool.function?.name).filter(Boolean);
    const messages = request.messages || [];
    const id = `wt44-${++turn}`;
    const parent = tools.includes('Agent');
    const user = lastUserText(messages);
    const toolResults = activeToolResults(messages);
    if (!parent) {
      const tag = `held-${++childCounter}`;
      pendingChildren.set(tag, res);
      events.push({ type: 'child', tag, tools, prompt: JSON.stringify(messages).slice(0, 200) });
      writeFileSync(path.join(root, 'events.json'), JSON.stringify(events, null, 2));
      res.on('close', () => pendingChildren.delete(tag));
      return;
    }
    let reply;
    if (user.includes('RUN')) {
      if (toolResults.length < 4) {
        reply = { tool: 'Agent', args: { prompt: `wt44-worker-task-${toolResults.length + 1}`, description: `wt worker ${toolResults.length + 1}`, subagent_type: 'fixture-reader', isolated: true, model: 'offline-script/script', run_in_background: true } };
      } else reply = { text: 'dispatched four' };
    } else if (user.includes('TODO')) {
      if (toolResults.length === 0) reply = { tool: 'todo', args: { action: 'create', subject: 'WT 待办与子代理共存', status: 'pending', priority: 'high' } };
      else reply = { text: 'todo created' };
    } else if (user.includes('RELEASE')) {
      releaseAll();
      reply = { text: 'released all workers' };
    } else if (user.includes('HELLO')) {
      reply = { text: 'hello-after-switch' };
    } else {
      reply = { text: 'idle reply' };
    }
    events.push({ type: 'parent', user: user.slice(0, 80), toolCount: toolResults.length, reply: reply.tool || 'text' });
    writeFileSync(path.join(root, 'events.json'), JSON.stringify(events, null, 2));
    if (reply.tool) sseToolCalls(res, id, reply);
    else sseText(res, id, reply.text);
  } catch (error) {
    failure = error;
    try { res.writeHead(500); res.end(String(error)); } catch { /* ignore */ }
  }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

const fsState = createIsolatedEnv(root, { port });
const env = fsState.env;
const agent = fsState.agent;
writeFileSync(path.join(agent, 'settings.json'), JSON.stringify({ defaultProjectTrust: 'always' }));
writeFileSync(path.join(agent, 'models.json'), JSON.stringify({
  providers: {
    'offline-script': {
      baseUrl: `http://127.0.0.1:${port}/v1`,
      api: 'openai-completions',
      apiKey: 'fixture-only',
      models: [{ id: 'script', name: 'Script', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 512 }],
    },
  },
}));
mkdirSync(path.join(agent, 'agents'), { recursive: true });
writeFileSync(path.join(agent, 'agents', 'fixture-reader.md'), '---\nname: fixture-reader\ndescription: WT fixture reader\ntools: read\nextensions: false\nskills: false\n---\nReturn the scripted result.\n');

const pi = process.env.PI_CMD || path.join(process.env.USERPROFILE, '.pi', 'agent', 'bin', 'pi.cmd');
const extension = path.resolve(here, '../../../dist/index.js');
const args = [
  '--session-id', 'wt44-main', '--offline', '--approve',
  '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files',
  '--no-builtin-tools', '--provider', 'offline-script', '--model', 'script', '--extension', extension,
];
const quotePs = value => `'${String(value).replaceAll("'", "''")}'`;
const envLines = Object.entries(env)
  .filter(([key]) => key !== 'PA' && key !== 'PSModulePath')
  .map(([key, value]) => `$env:${key} = ${quotePs(value)}`);
const runPs1 = path.join(root, 'run-pi.ps1');
writeFileSync(runPs1, [
  ...envLines,
  `Set-Location -LiteralPath ${quotePs(work)}`,
  `& ${quotePs(pi)} ${args.map(quotePs).join(' ')}`,
  'Write-Host "PI_WT_EXIT:$LASTEXITCODE"',
  'Start-Sleep -Seconds 2',
].join('\n'));

const wtArgs = ['-w', 'new', 'new-tab', '--title', 'Pi Forge WT44', 'powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', runPs1];
const wt = spawn('wt.exe', wtArgs, { detached: true, stdio: 'ignore' });
wt.unref();
writeFileSync(path.join(here, 'wt44-state.json'), JSON.stringify({ root, port, runPs1, wtPid: wt.pid, pi, extension }, null, 2));
console.log(JSON.stringify({ root, port, runPs1, wtPid: wt.pid }, null, 2));

const shutdown = () => {
  releaseAll();
  server.close();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
// Keep alive while the terminal is being driven.
setInterval(() => {
  writeFileSync(path.join(root, 'events.json'), JSON.stringify(events, null, 2));
}, 1000);
