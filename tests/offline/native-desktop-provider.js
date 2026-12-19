import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';

// Scriptable offline provider for native desktop RPC fixtures. Each turn is
// { calls: [{ id?, name, args }], text? } or { text? }. Logs the tool
// declarations and the latest user/skill block observed by the provider without
// making any network request.
export default function (pi) {
  let memoryTurn = 0;
  const nextTurn = () => {
    const turnFile = process.env.OFFLINE_TURN_FILE;
    if (!turnFile) return memoryTurn++;
    let value = 0;
    try { if (existsSync(turnFile)) value = Number(readFileSync(turnFile, 'utf8').trim()) || 0; } catch { value = 0; }
    writeFileSync(turnFile, String(value + 1));
    return value;
  };
  const load = () => {
    const file = process.env.OFFLINE_SCRIPT_FILE;
    if (file) return JSON.parse(readFileSync(file, 'utf8'));
    return JSON.parse(process.env.OFFLINE_DESKTOP_SCRIPT || '[]');
  };
  pi.registerProvider('offline-script', {
    baseUrl: 'http://127.0.0.1:1', apiKey: 'offline-only', api: 'offline-script-api',
    models: [{ id: 'script', name: 'Script', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000000, maxTokens: 512 }],
    streamSimple(model, context) {
      const index = nextTurn();
      if (process.env.OFFLINE_PROVIDER_LOG) {
        const users = (context?.messages ?? []).filter(message => message.role === 'user');
        const last = users.at(-1)?.content;
        const lastText = typeof last === 'string' ? last : Array.isArray(last) ? last.map(part => part.text ?? '').join('\n') : JSON.stringify(last ?? '');
        const rawTools = typeof pi.getActiveTools === 'function' ? pi.getActiveTools() : (context?.tools ?? []);
        const tools = rawTools.map(tool => typeof tool === 'string' ? tool : tool.name).filter(Boolean).sort();
        const allTools = typeof pi.getAllTools === 'function' ? pi.getAllTools().map(tool => tool.name).filter(Boolean).sort() : undefined;
        appendFileSync(process.env.OFFLINE_PROVIDER_LOG, JSON.stringify({
          turn: index,
          tools,
          allTools,
          skillExpanded: lastText.includes('<skill name="computer-use"'),
          userPreview: lastText.slice(0, 220),
        }) + '\n');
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
      queueMicrotask(() => {
        let entry;
        try {
          const script = load();
          entry = script[index] ?? { text: 'offline desktop fixture complete' };
        } catch (error) {
          entry = { text: `offline script error: ${error instanceof Error ? error.message : String(error)}` };
        }
        stream.push({ type: 'start', partial: message });
        const calls = Array.isArray(entry.calls) ? entry.calls : [];
        if (calls.length) {
          calls.forEach((call, contentIndex) => {
            const args = call.args ?? call.arguments ?? {};
            const toolCall = { type: 'toolCall', id: call.id || `desktop-${index}-${contentIndex}`, name: call.name, arguments: args };
            message.content.push(toolCall);
            stream.push({ type: 'toolcall_start', contentIndex, partial: message });
            stream.push({ type: 'toolcall_end', contentIndex, toolCall, partial: message });
          });
          message.stopReason = 'toolUse';
        } else {
          const text = typeof entry.text === 'string' ? entry.text : 'offline desktop fixture complete';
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
