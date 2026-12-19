import { appendFileSync } from 'node:fs';

export default function (pi) {
  let calls = 0;
  pi.registerProvider('offline-script', {
    baseUrl: 'http://127.0.0.1:1', apiKey: 'offline-only', api: 'offline-script-api',
    models: [{ id: 'script', name: 'Script', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 512 }],
    streamSimple(model, context) {
      const count = calls++;
      const lastUser = [...(context?.messages ?? [])].reverse().find(m => m.role === 'user');
      const userText = typeof lastUser?.content === 'string'
        ? lastUser.content
        : Array.isArray(lastUser?.content)
          ? lastUser.content.map(p => (p && p.type === 'text' ? p.text : '')).join('')
          : '';
      appendFileSync(process.env.PROBE_PROVIDER_LOG || 'probe-provider.jsonl', JSON.stringify({
        count, userTextPrefix: userText.slice(0, 180), userTextLength: userText.length,
      }) + '\n');
      let resolve, wake, ended = false;
      const result = new Promise(r => { resolve = r; });
      const queue = [];
      const stream = {
        push(e) { queue.push(e); wake?.(); wake = undefined; },
        end(m) { ended = true; resolve(m); wake?.(); wake = undefined; },
        result() { return result; },
        async *[Symbol.asyncIterator]() { while (!ended || queue.length) { if (queue.length) yield queue.shift(); else await new Promise(r => { wake = r; }); } },
      };
      const message = { role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'pending', timestamp: Date.now() };
      const delayMs = Number(process.env.PROBE_STREAM_MS || 0);
      const reply = `probe reply ${count}`;
      const start = () => {
        queueMicrotask(() => {
          stream.push({ type: 'start', partial: message });
          message.content.push({ type: 'text', text: reply });
          stream.push({ type: 'text_start', contentIndex: 0, partial: message });
          stream.push({ type: 'text_delta', contentIndex: 0, delta: reply, partial: message });
          stream.push({ type: 'text_end', contentIndex: 0, content: reply, partial: message });
          message.stopReason = 'stop';
          stream.push({ type: 'done', reason: message.stopReason, message });
          stream.end(message);
        });
      };
      if (delayMs > 0) setTimeout(start, delayMs); else start();
      return stream;
    },
  });
}
