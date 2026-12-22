// Loopback HTTP provider for the VS Code integrated-terminal acceptance run.
//
// Serves /v1/chat/completions (openai-completions) on PI_TUI_PROVIDER_PORT so
// both the interactive main session and Agent-tool worker children (which get
// no extensions) reach the same deterministic script through models.json.
//
// Scenario SEVEN_TOOLS:
//   main  : turn 0 calls Agent(subagent_type = PI_TUI_ROLE, prompt contains
//           worker-seven-target); turn 1+ returns SEVEN_TOOLS_DONE.
//   child : turn 0 calls read(PI_TUI_WORK/seven-proof.txt); turn 1+ returns
//           WORKER_SEVEN_DONE.
// Scenario NONE: used for menu-only legs; any unexpected call returns a
// closed-loop message (the audit log makes such calls visible).
//
// Every request is audited to PI_TUI_LOG with the tool names offered to that
// request (route main/child), so the acceptance runner can prove the seven
// built-in tools are the worker's effective tool surface.
import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';

const scenario = process.env.PI_TUI_SCENARIO || 'NONE';
const logFile = process.env.PI_TUI_LOG || '';
const workDir = process.env.PI_TUI_WORK || '.';
const roleName = process.env.PI_TUI_ROLE || '';
const providerPort = Number(process.env.PI_TUI_PROVIDER_PORT || 0);

function audit(line) {
  if (!logFile) return;
  try { appendFileSync(logFile, JSON.stringify({ ts: Date.now(), scenario, ...line }) + '\n'); } catch { /* best effort */ }
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(p => (typeof p === 'string' ? p : p?.text ?? '')).join('\n');
  return '';
}

function lastUserText(messages) {
  const users = (messages || []).filter(m => m.role === 'user');
  return textOf(users.at(-1)?.content ?? '');
}

function toolResultsSinceLastUser(messages) {
  let lastUser = -1;
  for (let i = 0; i < (messages || []).length; i++) if (messages[i].role === 'user') lastUser = i;
  return (messages || []).slice(lastUser + 1).filter(m => m.role === 'toolResult' || m.role === 'tool');
}

const MAIN_SCRIPT = [
  { call: {
      name: 'Agent',
      args: {
        prompt: 'worker-seven-target read seven-proof.txt and report',
        description: 'seven tools worker',
        subagent_type: roleName,
        model: 'offline-script/script',
        isolated: true,
        run_in_background: false,
      },
    } },
  { text: 'SEVEN_TOOLS_DONE: worker read completed' },
];

const CHILD_SCRIPT = [
  { call: { name: 'read', args: { path: path.join(workDir, 'seven-proof.txt').replaceAll('\\', '/') } } },
  { text: 'WORKER_SEVEN_DONE: read complete' },
];

function nextStep(messages) {
  const isChild = lastUserText(messages).includes('worker-seven-target');
  const script = scenario === 'SEVEN_TOOLS'
    ? (isChild ? CHILD_SCRIPT : MAIN_SCRIPT)
    : [{ text: `unexpected request in scenario ${scenario}` }];
  const doneCount = toolResultsSinceLastUser(messages).length;
  return {
    route: isChild ? 'child' : 'main',
    doneCount,
    entry: script[Math.min(doneCount, script.length - 1)],
  };
}

let httpCounter = 0;
function sendStepHttp(res, step, request) {
  const { route, doneCount, entry } = step;
  const toolNames = (request.tools || []).map(t => t.function?.name ?? t.name).filter(Boolean);
  const toolCallsInHistory = (request.messages || []).flatMap(m => (m.tool_calls || []).map(c => c.function?.name)).filter(Boolean);
  audit({
    phase: entry.call ? 'issue-call' : 'final-text',
    transport: 'http',
    route,
    step: doneCount,
    toolNames,
    toolCallsInHistory,
    lastUser: lastUserText(request.messages || []).slice(0, 160),
    ...(entry.call ? { call: entry.call } : {}),
  });
  const id = `tui-http-${++httpCounter}`;
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'close' });
  let payload;
  if (entry.call) {
    const callId = route === 'child' ? `${id}-child-${doneCount}` : `tui-${scenario}-${doneCount}`;
    payload = {
      tool_calls: [{ index: 0, id: callId, type: 'function', function: { name: entry.call.name, arguments: JSON.stringify(entry.call.args) } }],
    };
  } else {
    payload = { content: entry.text };
  }
  res.write(`data: ${JSON.stringify({
    id, object: 'chat.completion.chunk', created: 1, model: 'script',
    choices: [{ index: 0, delta: { role: 'assistant', ...payload }, finish_reason: null }],
  })}\n\n`);
  res.write(`data: ${JSON.stringify({
    id, object: 'chat.completion.chunk', created: 1, model: 'script',
    choices: [{ index: 0, delta: {}, finish_reason: payload.tool_calls ? 'tool_calls' : 'stop' }],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  })}\n\n`);
  res.end('data: [DONE]\n\n');
}

const server = createServer(async (req, res) => {
  try {
    if (req.method !== 'POST' || !/\/chat\/completions\/?$/.test(req.url || '')) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body || '{}');
    sendStepHttp(res, nextStep(request.messages || []), request);
  } catch (error) {
    audit({ phase: 'http-error', error: String(error) });
    try { res.writeHead(500); res.end(String(error)); } catch { /* best effort */ }
  }
});
server.on('error', error => audit({ phase: 'http-listen-error', error: String(error) }));

const PROVIDER_MODELS = [{
  id: 'script', name: 'Script', reasoning: false, input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000000, maxTokens: 512,
}];

if (providerPort > 0) {
  server.listen(providerPort, '127.0.0.1');
  server.unref();
}

export default function (pi) {
  pi.registerProvider('offline-script', {
    baseUrl: `http://127.0.0.1:${providerPort}/v1`,
    apiKey: 'offline-only',
    api: 'openai-completions',
    models: PROVIDER_MODELS,
  });
}
