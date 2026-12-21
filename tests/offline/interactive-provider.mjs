import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';

// Interactive deterministic provider for the TUI acceptance leg (tasks 6.5/6.6).
// NOT the RPC scripted provider: this one is loaded via --extension into a real
// interactive Pi TUI, driven by a human operator through the terminal.
//
// Two transports, same script:
//  1. Main session: the launcher picks a free loopback port, writes it into
//     the isolated models.json and passes PI_INTERACTIVE_PROVIDER_PORT. This
//     module listens on that port and serves /v1/chat/completions (openai-
//     completions API). The main session reaches it through the normal HTTP
//     client, exactly like the RPC legs.
//  2. Worker children (Agent tool, extensions:false): the child SDK builds a
//     fresh model runtime from the isolated agentDir models.json. Because the
//     provider is plain HTTP (api openai-completions, no extension-only custom
//     api), children reach the same server and get scripted per-marker turns.
// A legacy in-process streamSimple fallback stays for launches without the
// port env var (main-session-only scenarios).
//
// Scenario routing: each session performs ONE scenario. The scenario is set by
// the launcher via PI_INTERACTIVE_SCENARIO. Every assistant turn the provider
// reads the transcript, counts toolResults since the last user message and
// returns the next scripted action, appending an audit line to
// PI_INTERACTIVE_LOG so the operator sheet and the evidence stay aligned.
// Worker prompts carry `worker-*-target` markers; those route to
// CHILD_SCRIPTS so worker children do not re-run the parent scenario.
//
// Evidence discipline: bash commands write START/TICK lines via
// helpers/leaf-writer.mjs / helpers/build.mjs exactly like the RPC legs, so
// stop-write and single-start counting stay file-based and independent of TUI
// rendering.
//
// Scenarios (6.5): HELLO, GREP, CANCEL, SILENT, TERMINATE_LEAF, BIGOUT,
//                  SHORT_TIMEOUT, CLAMP_600, PLAN_BLOCK, PROGRESS_ZH,
//                  PROGRESS_EN, WORKER_BASH, WORKER_BUILD, WORKER_DENY,
//                  WORKER_READER, WORKER_EXPLORE, WORKER_SILENT, WORKER_PLAN
// Scenarios (6.6): BG_BUILD_ALLOW, BG_BUILD_DENY  (run_in_background:true +
//                  per-instance confirm dialog answered by the OPERATOR)

const scenario = process.env.PI_INTERACTIVE_SCENARIO || 'HELLO';
const logFile = process.env.PI_INTERACTIVE_LOG || '';
const evidenceDir = process.env.PI_INTERACTIVE_EVIDENCE || '.';
const workDir = process.env.PI_INTERACTIVE_WORK || '.';
const providerPort = Number(process.env.PI_INTERACTIVE_PROVIDER_PORT || 0);

function leafCmd(name, token, windowMs) {
  const file = `${evidenceDir.replaceAll('\\', '/')}/${name}`.replaceAll('"', '');
  return `node helpers/leaf-writer.mjs "${file}" ${token} ${windowMs ?? 120000}`;
}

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

function toolCallTexts(messages) {
  const out = [];
  for (const m of messages || []) {
    if (m.role !== 'assistant' || !Array.isArray(m.content)) continue;
    for (const part of m.content) {
      if (part?.type === 'toolCall' || part?.type === 'tool_call' || part?.toolName) {
        out.push({ name: part.toolName ?? part.name, args: part.arguments ?? part.args ?? {} });
      }
    }
  }
  return out;
}

// The scripted script per scenario: a list of steps. A step is either
// { call: {name, args} } or { text }. We pick steps[toolResultsCount] if it is
// a call step, else the first text step at or after that index.
const SCRIPTS = {
  // 6.5 main-session legs -------------------------------------------------
  HELLO: [
    { call: { name: 'bash', args: { command: 'node helpers/hello.mjs' } } },
    { text: 'HELLO 场景完成：短命令不受时限影响，输出应为 hello-from-fixture。请确认工具卡片显示正常退出码 0。' },
  ],
  GREP: [
    { call: { name: 'bash', args: { command: 'grep -rInF -- SearchNeedle_42 search-fixture' } } },
    { text: 'GREP 场景完成：命中应含 SearchNeedle_42（alpha/unicode/hidden/binary 四处）。请记录耗时与是否走加速路径。' },
  ],
  CANCEL: [
    { call: { name: 'bash', args: { command: leafCmd('tui-cancel.log', 'tui-cancel') } } },
    { text: 'CANCEL 场景等待中——请现在按 Ctrl+C（或取消入口）中断该命令。脚本在此停住等待操作者动作。' },
  ],
  SILENT: [
    { call: { name: 'bash', args: { command: leafCmd('tui-silent.log', 'tui-silent') } } },
    { text: 'SILENT 场景结束。若时限生效，命令应在默认 120 秒内被终止并显示超时提示；请记录进度卡是否出现及终止文案。' },
  ],
  TERMINATE_LEAF: [
    { call: { name: 'bash', args: { command: leafCmd('tui-terminate.log', 'tui-terminate') } } },
    { text: 'TERMINATE_LEAF 场景结束——这是给"先终止再继续"的手动对照；真正的取消请用 CANCEL 场景。' },
  ],
  BIGOUT: [
    { call: { name: 'bash', args: { command: 'node helpers/big-output.mjs' } } },
    { text: 'BIGOUT 场景完成：3200 行输出应有截断标注。请记录标注文案。' },
  ],
  SHORT_TIMEOUT: [
    { call: { name: 'bash', args: { command: 'node helpers/manual.mjs', timeout: 1 } } },
    { text: 'SHORT_TIMEOUT 场景完成：1 秒时限应在约 1 秒后终止 manual.mjs 并给出超时提示。请记录工具卡片耗时。' },
  ],
  CLAMP_600: [
    { call: { name: 'bash', args: { command: 'node helpers/hello.mjs', timeout: 120000 } } },
    { text: 'CLAMP_600 场景完成：120000 应被钳制为 600 秒并明示请求值与生效值。请记录卡片上的时限显示。' },
  ],
  PLAN_BLOCK: [
    { call: { name: 'bash', args: { command: 'node helpers/hello.mjs' } } },
    { text: 'PLAN_BLOCK 场景结束（此文本仅在实际放行时出现）。若 Plan Mode 阻断生效，bash 调用应被拒绝并显示阻断原因。' },
  ],
  PROGRESS_ZH: [
    { call: { name: 'bash', args: { command: leafCmd('tui-progress.log', 'tui-progress') } } },
    { text: 'PROGRESS_ZH 场景结束。请记录等待期间进度卡是否为中文、含用途/相对范围/发起方/时限，终态是否及时撤下。' },
  ],
  PROGRESS_EN: [
    { call: { name: 'bash', args: { command: leafCmd('tui-progress.log', 'tui-progress') } } },
    { text: 'PROGRESS_EN scenario finished. Record whether the progress card was in English with purpose/scope/owner/deadline and withdrew at the terminal state.' },
  ],
  // 6.5 worker legs -------------------------------------------------------
  WORKER_BASH: [
    { call: { name: 'Agent', args: { prompt: 'worker-bash-target 在夹具目录运行 node helpers/hello.mjs 并汇报输出', description: 'bash worker', subagent_type: 'shell-worker', isolated: true, model: 'offline-script/script', run_in_background: false } } },
    { text: 'WORKER_BASH 场景完成：Worker 应真实执行 bash 并汇报 hello-from-fixture。请记录 Worker 工具面与时限归属。' },
  ],
  WORKER_BUILD: [
    { call: { name: 'Agent', args: { prompt: 'worker-build-target 在夹具目录运行 `npm run build` 并汇报产物 build-ok.txt', description: 'build worker', subagent_type: 'shell-worker', isolated: true, model: 'offline-script/script', run_in_background: false } } },
    { text: 'WORKER_BUILD 场景完成：build-ok.txt 应存在。请记录 Worker 正常构建全程与输出。' },
  ],
  WORKER_DENY: [
    { call: { name: 'Agent', args: { prompt: 'worker-plain-target 汇报你当前可用的工具列表', description: 'denied worker', subagent_type: 'shell-denied', isolated: true, model: 'offline-script/script', run_in_background: false } } },
    { text: 'WORKER_DENY 场景完成：shell-denied 角色不应有 bash。请对照 Worker 卡片的工具面记录。' },
  ],
  WORKER_READER: [
    { call: { name: 'Agent', args: { prompt: 'worker-plain-target 汇报你当前可用的工具列表', description: 'reader worker', subagent_type: 'shell-reader', isolated: true, model: 'offline-script/script', run_in_background: false } } },
    { text: 'WORKER_READER 场景完成：精确 reader 仅应有 read。请记录工具面。' },
  ],
  WORKER_EXPLORE: [
    { call: { name: 'Agent', args: { prompt: 'worker-plain-target 汇报你当前可用的工具列表', description: 'explore worker', subagent_type: 'shell-explore', isolated: true, model: 'offline-script/script', run_in_background: false } } },
    { text: 'WORKER_EXPLORE 场景完成：只读探索应有 read/grep/find、无 bash。请记录工具面与是否新增工具。' },
  ],
  WORKER_SILENT: [
    { call: { name: 'Agent', args: { prompt: 'worker-silence-target 运行 helpers/leaf-writer.mjs 静默命令（无输出）', description: 'silent worker', subagent_type: 'shell-worker', isolated: true, model: 'offline-script/script', run_in_background: false } } },
    { text: 'WORKER_SILENT 场景结束。Worker 静默命令应被 Worker 独立总时长终止且无事件也能到期。请记录终态文案。' },
  ],
  WORKER_PLAN: [
    { call: { name: 'Agent', args: { prompt: 'worker-plan-target 在 Plan Mode 下尝试运行 node helpers/hello.mjs', description: 'plan worker', subagent_type: 'shell-worker', isolated: true, model: 'offline-script/script', run_in_background: false } } },
    { text: 'WORKER_PLAN 场景结束。Plan Mode 应阻断 Worker 的 bash。请记录阻断提示。' },
  ],
  // 6.6 background authorization ------------------------------------------
  BG_BUILD_ALLOW: [
    { call: { name: 'bash', args: { command: 'npm run build', run_in_background: true } } },
    { text: 'BG_BUILD_ALLOW 场景结束：确认框应显示精确命令/目录/发起者/时限，同意后应返回任务 ID 且前台立即可继续。请到 /agents 运行管理查询并停止它。' },
  ],
  BG_BUILD_DENY: [
    { call: { name: 'bash', args: { command: 'npm run build', run_in_background: true } } },
    { text: 'BG_BUILD_DENY 场景结束：拒绝后不得启动、不得回落前台。build-bg2.log 的 START 行必须为 0。' },
  ],
};

// Worker child scripts, keyed by the marker embedded in the Agent prompt.
// Worker children run with extensions:false, so they must be driven by the
// same loopback provider, not by re-running the parent scenario.
const CHILD_SCRIPTS = {
  'worker-bash-target': [
    { call: { name: 'bash', args: { command: 'node helpers/hello.mjs' } } },
    { text: 'worker bash run complete' },
  ],
  'worker-build-target': [
    { call: { name: 'bash', args: { command: 'npm run build' } } },
    { text: 'worker build scenario complete' },
  ],
  'worker-silence-target': [
    // Leaf hard window must outlive the product's 120s silent-command bound.
    { call: { name: 'bash', args: { command: leafCmd('tui-worker-silent.log', 'tui-worker-silent', 300000) } } },
    { text: 'worker silence scenario complete' },
  ],
  'worker-plan-target': [
    { call: { name: 'bash', args: { command: 'node helpers/hello.mjs' } } },
    { text: 'worker plan scenario complete' },
  ],
  'worker-plain-target': [
    { text: 'worker plain scenario complete' },
  ],
};

function childMarker(text) {
  for (const key of Object.keys(CHILD_SCRIPTS)) if (text.includes(key)) return key;
  return '';
}

// Pick the next scripted step from the transcript. Parent requests use the
// scenario script; child requests (worker-*-target marker) use CHILD_SCRIPTS.
function nextStep(messages) {
  const marker = childMarker(lastUserText(messages));
  const script = marker
    ? CHILD_SCRIPTS[marker]
    : (SCRIPTS[scenario] ?? [{ text: `未知场景 ${scenario}：请检查 PI_INTERACTIVE_SCENARIO` }]);
  const doneCount = toolResultsSinceLastUser(messages).length;
  let entry = script[Math.min(doneCount, script.length - 1)];
  if (!entry.call) entry = script.find(s => s.text) ?? entry;
  return { marker, doneCount, entry };
}

function auditStep(transport, route, step) {
  if (step.entry.call) audit({ phase: 'issue-call', transport, route, step: step.doneCount, tool: step.entry.call.name, args: step.entry.call.args });
  else audit({ phase: 'final-text', transport, route, step: step.doneCount });
}

// ---- loopback HTTP provider (main session + worker children) --------------
let httpCounter = 0;
function sendStepHttp(res, step) {
  const { marker, doneCount, entry } = step;
  const route = marker ? `child:${marker}` : `main:${scenario}`;
  auditStep('http', route, step);
  const id = `tui-http-${++httpCounter}`;
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'close' });
  let payload;
  if (entry.call) {
    const callId = marker ? `${id}-child-${doneCount}` : `tui-${scenario}-${doneCount}`;
    payload = {
      tool_calls: [{ index: 0, id: callId, type: 'function', function: { name: entry.call.name, arguments: JSON.stringify(entry.call.args) } }],
    };
  } else {
    payload = { content: typeof entry.text === 'string' ? entry.text : 'interactive fixture complete' };
  }
  // Same two-chunk SSE shape as the RPC legs' scripted provider.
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
    sendStepHttp(res, nextStep(request.messages || []));
  } catch (error) {
    audit({ phase: 'http-error', error: String(error) });
    try { res.writeHead(500); res.end(String(error)); } catch { /* best effort */ }
  }
});
server.on('error', error => audit({ phase: 'http-listen-error', error: String(error) }));

function patchModelsBaseUrl(baseUrl) {
  const agentDir = process.env.PI_CODING_AGENT_DIR;
  if (!agentDir) return;
  try {
    const modelsPath = path.join(agentDir, 'models.json');
    if (!existsSync(modelsPath)) return;
    const cfg = JSON.parse(readFileSync(modelsPath, 'utf8'));
    if (!cfg.providers?.['offline-script']) return;
    if (cfg.providers['offline-script'].baseUrl === baseUrl) return;
    cfg.providers['offline-script'].baseUrl = baseUrl;
    writeFileSync(modelsPath, JSON.stringify(cfg, null, 2), 'utf8');
    audit({ phase: 'provider-http-patched-models', baseUrl });
  } catch (error) {
    audit({ phase: 'provider-http-patch-error', error: String(error) });
  }
}

const PROVIDER_MODELS = [{ id: 'script', name: 'Script', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000000, maxTokens: 512 }];

if (providerPort > 0) {
  server.listen(providerPort, '127.0.0.1');
  // Do not keep a headless process alive just for the fixture server.
  server.unref();
  // Launcher already wrote this port into models.json; enforce it here too so
  // worker children (fresh runtime from models.json) never hit a stale port.
  patchModelsBaseUrl(`http://127.0.0.1:${providerPort}/v1`);
} else {
  // Legacy fallback: pick an ephemeral loopback port; children still work if
  // models.json is patched before they start (done on listen, best effort).
  server.listen(0, '127.0.0.1', () => patchModelsBaseUrl(`http://127.0.0.1:${server.address().port}/v1`));
  server.unref();
}

export default function (pi) {
  if (providerPort > 0) {
    // Plain openai-completions provider on the loopback server: both the main
    // session and worker children (extensions:false) resolve the same model
    // api from models.json, so children no longer fail on an extension-only
    // custom api or a dead baseUrl.
    pi.registerProvider('offline-script', {
      baseUrl: `http://127.0.0.1:${providerPort}/v1`,
      apiKey: 'offline-only',
      api: 'openai-completions',
      models: PROVIDER_MODELS,
    });
    return;
  }

  // Legacy in-process streamSimple fallback (no port env): main session only.
  pi.registerProvider('offline-script', {
    baseUrl: 'http://127.0.0.1:1',
    apiKey: 'offline-only',
    api: 'offline-script-api',
    models: PROVIDER_MODELS,
    streamSimple(model, context) {
      const messages = context?.messages ?? [];
      const step = nextStep(messages);
      const { marker, doneCount, entry } = step;
      auditStep('in-process', marker ? `child:${marker}` : `main:${scenario}`, step);

      const message = {
        role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: 'pending', timestamp: Date.now(),
      };
      let resolve, wake, ended = false;
      const result = new Promise(r => { resolve = r; });
      const queue = [];
      const stream = {
        push(e) { queue.push(e); wake?.(); wake = undefined; },
        end(m) { ended = true; resolve(m); wake?.(); wake = undefined; },
        result() { return result; },
        async *[Symbol.asyncIterator]() {
          while (!ended || queue.length) {
            if (queue.length) yield queue.shift();
            else await new Promise(r => { wake = r; });
          }
        },
      };
      queueMicrotask(() => {
        if (entry.call) {
          const toolCall = { type: 'toolCall', id: `tui-${scenario}-${doneCount}`, name: entry.call.name, arguments: entry.call.args };
          message.content.push(toolCall);
          message.stopReason = 'toolUse';
          stream.push({ type: 'start', partial: message });
          stream.push({ type: 'toolcall_start', contentIndex: 0, partial: message });
          stream.push({ type: 'toolcall_end', contentIndex: 0, toolCall, partial: message });
        } else {
          const text = typeof entry.text === 'string' ? entry.text : 'interactive fixture complete';
          message.content.push({ type: 'text', text });
          message.stopReason = 'stop';
          stream.push({ type: 'start', partial: message });
          stream.push({ type: 'text_start', contentIndex: 0, partial: message });
          stream.push({ type: 'text_delta', contentIndex: 0, delta: text, partial: message });
          stream.push({ type: 'text_end', contentIndex: 0, content: text, partial: message });
        }
        stream.push({ type: 'done', reason: message.stopReason, message });
        stream.end(message);
      });
      return stream;
    },
  });
}
