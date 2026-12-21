import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';

// Scriptable offline provider for TODO_RPC and TUI fixtures.
// OFFLINE_SCRIPT_FILE points to a JSON array of turns:
//   [{ "calls": [{ "name": "todo", "args": { ... } }] }, { "text": "done" }]
// Each assistant message may contain multiple tool calls in one turn, which
// exercises the host's sequential tool execution ordering.
// When OFFLINE_TURN_FILE is set the turn cursor is persisted there because Pi
// re-initializes the extension runtime on fork/switch_session.
export default function (pi) {
  let memoryTurn = 0;
  const nextTurn = () => {
    const turnFile = process.env.OFFLINE_TURN_FILE;
    if (!turnFile) return memoryTurn++;
    let value = 0;
    try {
      if (existsSync(turnFile)) value = Number(readFileSync(turnFile, 'utf8').trim()) || 0;
    } catch { value = 0; }
    writeFileSync(turnFile, String(value + 1));
    return value;
  };
  const scriptPath = process.env.OFFLINE_SCRIPT_FILE;
  const load = () => {
    if (scriptPath) return JSON.parse(readFileSync(scriptPath, 'utf8'));
    return JSON.parse(process.env.OFFLINE_TODO_TURNS || '[]');
  };
  pi.registerProvider('offline-script', {
    baseUrl: 'http://127.0.0.1:1', apiKey: 'offline-only', api: 'offline-script-api',
    models: [{ id: 'script', name: 'Script', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000000, maxTokens: 512 }],
    streamSimple(model, context) {
      const index = nextTurn();
      if (process.env.OFFLINE_PROVIDER_LOG) {
        appendFileSync(process.env.OFFLINE_PROVIDER_LOG, JSON.stringify({ turn: index, ...(process.env.OFFLINE_COMPACT_CAPTURE ? {
          summary: JSON.stringify(context.messages).includes('SUMMARY_503'),
          original: JSON.stringify(context.messages).includes('ORIGINAL_325'),
          recall: context.messages.reduce((active, m) => m.role !== 'system' ? active :
            m.toolsAdded?.some(t => t.name === 'session_search') ? true : m.toolsRemoved?.some(t => t.name === 'session_search') ? false : active, false),
        } : {}) }) + '\n');
      }
      let resolve, wake, ended = false;
      const result = new Promise(r => { resolve = r; }), queue = [];
      const stream = {
        push(e) { queue.push(e); wake?.(); wake = undefined; },
        end(m) { ended = true; resolve(m); wake?.(); wake = undefined; },
        result() { return result; },
        async *[Symbol.asyncIterator]() { while (!ended || queue.length) { if (queue.length) yield queue.shift(); else await new Promise(r => { wake = r; }); } },
      };
      const message = { role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'pending', timestamp: Date.now() };
      queueMicrotask(async () => {
        let entry;
        try {
          const script = load();
          entry = script[index] || { text: 'offline fixture complete' };
        } catch (error) {
          entry = { text: `offline script error: ${error instanceof Error ? error.message : String(error)}` };
        }
        if (process.env.OFFLINE_COMPACT_MATRIX === '1') {
          if (entry.delay) await new Promise(resolve => setTimeout(resolve, entry.delay));
          if (entry.input) message.usage.input = message.usage.totalTokens = entry.input;
          if (entry.fail) {
            message.stopReason = 'error';
            message.errorMessage = 'FIXTURE_SUMMARY_ERROR';
            stream.push({ type: 'error', reason: 'error', error: message });
            stream.end(message);
            return;
          }
        }
        stream.push({ type: 'start', partial: message });
        const calls = Array.isArray(entry.calls) ? entry.calls : [];
        if (calls.length) {
          calls.forEach((call, contentIndex) => {
            const args = call.args ?? call.arguments ?? {};
            const toolCall = { type: 'toolCall', id: call.id || `offline-${index}-${contentIndex}`, name: call.name, arguments: args };
            message.content.push(toolCall);
            stream.push({ type: 'toolcall_start', contentIndex, partial: message });
            stream.push({ type: 'toolcall_end', contentIndex, toolCall, partial: message });
          });
          message.stopReason = 'toolUse';
        } else {
          const text = typeof entry.text === 'string' ? entry.text : 'offline fixture complete';
          message.content.push({ type: 'text', text });
          stream.push({ type: 'text_start', contentIndex: 0, partial: message });
          stream.push({ type: 'text_delta', contentIndex: 0, delta: text, partial: message });
          stream.push({ type: 'text_end', contentIndex: 0, content: text, partial: message });
          message.stopReason = 'stop';
        }
        stream.push({ type: 'done', reason: message.stopReason, message }); stream.end(message);
      });
      return stream;
    },
  });
}
