import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';

// Isolated zero-token model for the workflow-entry TUI fixture. The script is
// intentionally incapable of tools or proposal creation: it only answers a
// normal chat message so accidental entry interception is observable.
export default function (pi) {
  let turn = 0;
  pi.registerProvider('offline-script', {
    baseUrl: 'http://127.0.0.1:1', apiKey: 'offline-only', api: 'offline-script-api',
    models: [{ id: 'script', name: 'Script', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 128 }],
    streamSimple(model, context) {
      const index = turn++;
      const users = (context?.messages ?? []).filter(message => message.role === 'user');
      const last = users.at(-1)?.content;
      const text = typeof last === 'string' ? last : Array.isArray(last) ? last.map(part => part.text ?? '').join('\n') : JSON.stringify(last ?? '');
      if (process.env.OFFLINE_PROVIDER_LOG) appendFileSync(process.env.OFFLINE_PROVIDER_LOG, JSON.stringify({ index, userText: text }) + '\n');
      let resolve, wake, ended = false;
      const result = new Promise(r => { resolve = r; }), queue = [];
      const stream = {
        push(event) { queue.push(event); wake?.(); wake = undefined; },
        end(message) { ended = true; resolve(message); wake?.(); wake = undefined; },
        result() { return result; },
        async *[Symbol.asyncIterator]() { while (!ended || queue.length) { if (queue.length) yield queue.shift(); else await new Promise(r => { wake = r; }); } },
      };
      const message = { role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'pending', timestamp: Date.now() };
      queueMicrotask(() => {
        stream.push({ type: 'start', partial: message });
        const answer = `offline reply: ${text}`;
        message.content.push({ type: 'text', text: answer });
        stream.push({ type: 'text_start', contentIndex: 0, partial: message });
        stream.push({ type: 'text_delta', contentIndex: 0, delta: answer, partial: message });
        stream.push({ type: 'text_end', contentIndex: 0, content: answer, partial: message });
        message.stopReason = 'stop';
        stream.push({ type: 'done', reason: 'stop', message });
        stream.end(message);
      });
      return stream;
    },
  });
}
