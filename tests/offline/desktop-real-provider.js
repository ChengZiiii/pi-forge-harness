import { appendFileSync } from 'node:fs';

export default function (pi) {
  let calls = 0;
  const pid = Number(process.env.FORGE_TARGET_PID);
  const script = [
    ['computer', { action: 'list_windows' }],
    ['computer', { action: 'capture', pid, mode: 'ax' }],
    ['computer', { action: 'capture', pid, mode: 'vision' }],
    ['computer', { action: 'zoom', x: 0, y: 0, w: 100, h: 80 }],
    ['computer', { action: 'type', text: 'forge desktop smoke', delivery_mode: 'foreground' }],
    ['computer', { action: 'key', keys: 'ctrl+s', delivery_mode: 'foreground' }],
    ['computer', { action: 'capture', pid, mode: 'ax' }],
  ];
  pi.registerProvider('offline-script', {
    baseUrl: 'http://127.0.0.1:1', apiKey: 'offline-only', api: 'offline-script-api',
    models: [{ id: 'script', name: 'Script', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 512 }],
    streamSimple(model) {
      const count = calls++;
      appendFileSync(process.env.OFFLINE_PROVIDER_LOG, JSON.stringify({ count }) + '\n');
      // The first turn only primes the session while desktop is not yet enabled;
      // tool calls are reserved for the post-enable fixture turn.
      const prime = count === 0;
      const scriptIndex = prime ? -1 : count - 1;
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
        if (!prime && scriptIndex >= 0 && scriptIndex < script.length) {
          const [name, args] = script[scriptIndex];
          const toolCall = { type: 'toolCall', id: `desktop-${count}`, name, arguments: args };
          message.content.push(toolCall);
          stream.push({ type: 'toolcall_start', contentIndex: 0, partial: message });
          stream.push({ type: 'toolcall_end', contentIndex: 0, toolCall, partial: message });
          message.stopReason = 'toolUse';
        } else {
          message.content.push({ type: 'text', text: 'desktop smoke complete' });
          stream.push({ type: 'text_start', contentIndex: 0, partial: message });
          stream.push({ type: 'text_delta', contentIndex: 0, delta: 'desktop smoke complete', partial: message });
          stream.push({ type: 'text_end', contentIndex: 0, content: 'desktop smoke complete', partial: message });
          message.stopReason = 'stop';
        }
        stream.push({ type: 'done', reason: message.stopReason, message }); stream.end(message);
      });
      return stream;
    },
  });
}
