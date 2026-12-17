import { appendFileSync } from 'node:fs';

export default function (pi) {
  let calls = 0;
  const script = [
    ['computer_status', {}],
    ['grep', { pattern: 'surface-needle', hidden: true }],
    ['find', { pattern: '*', hidden: true }],
    ['grep', { pattern: '[', hidden: true }],
  ];
  pi.registerProvider('offline-script', {
    baseUrl: 'http://127.0.0.1:1', apiKey: 'offline-only', api: 'offline-script-api',
    models: [{ id: 'script', name: 'Script', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 512 }],
    streamSimple(model) {
      const count = calls++;
      appendFileSync(process.env.OFFLINE_PROVIDER_LOG, JSON.stringify({ count }) + '\n');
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
        stream.push({ type: 'start', partial: message });
        if (count < script.length) {
          const [name, args] = script[count];
          const toolCall = { type: 'toolCall', id: `surface-${count}`, name, arguments: args };
          message.content.push(toolCall);
          stream.push({ type: 'toolcall_start', contentIndex: 0, partial: message });
          stream.push({ type: 'toolcall_end', contentIndex: 0, toolCall, partial: message });
          message.stopReason = 'toolUse';
        } else {
          message.content.push({ type: 'text', text: 'surface complete' });
          stream.push({ type: 'text_start', contentIndex: 0, partial: message });
          stream.push({ type: 'text_delta', contentIndex: 0, delta: 'surface complete', partial: message });
          stream.push({ type: 'text_end', contentIndex: 0, content: 'surface complete', partial: message });
          message.stopReason = 'stop';
        }
        stream.push({ type: 'done', reason: message.stopReason, message }); stream.end(message);
      });
      return stream;
    },
  });
}
