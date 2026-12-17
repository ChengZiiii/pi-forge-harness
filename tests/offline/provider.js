import { appendFileSync } from 'node:fs';

export default function (pi) {
  const log = (value) => appendFileSync(process.env.OFFLINE_PROVIDER_LOG, JSON.stringify({ ...value, at: Date.now() }) + '\n');
  pi.registerTool({
    name: 'offline_probe', label: 'Offline probe', description: 'Records the scripted tool call',
    parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false },
    async execute(_id, args) {
      log({ event: 'tool', args });
      return { content: [{ type: 'text', text: `recorded:${args.value}` }], details: {} };
    },
  });
  let calls = 0;
  pi.registerProvider('offline-script', {
    baseUrl: 'http://127.0.0.1:1', apiKey: 'offline-only', api: 'offline-script-api',
    models: [{ id: 'script', name: 'Script only', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 512 }],
    streamSimple(model) {
      const count = ++calls;
      log({ event: 'stream', count, scenario: process.env.OFFLINE_SCENARIO });
      let resolve;
      const result = new Promise(r => { resolve = r; });
      const queue = [];
      let wake, ended = false;
      const stream = {
        push(e) { queue.push(e); if (wake) { wake(); wake = undefined; } },
        end(message) { ended = true; resolve(message); if (wake) { wake(); wake = undefined; } },
        result() { return result; },
        async *[Symbol.asyncIterator]() { while (!ended || queue.length) { if (queue.length) yield queue.shift(); else await new Promise(r => { wake = r; }); } },
      };
      const message = { role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'pending', timestamp: Date.now() };
      (async () => {
        stream.push({ type: 'start', partial: message });
        if (process.env.OFFLINE_SCENARIO === 'delay') await new Promise(r => setTimeout(r, 500));
        if (process.env.OFFLINE_SCENARIO === 'disconnect') {
          message.stopReason = 'error'; message.errorMessage = 'scripted stream disconnect';
          stream.push({ type: 'error', reason: 'error', error: message }); stream.end(message); return;
        }
        if (count === 1) {
          const toolCall = { type: 'toolCall', id: 'script-call-1', name: 'offline_probe', arguments: { value: 'predetermined' } };
          message.content.push(toolCall);
          stream.push({ type: 'toolcall_start', contentIndex: 0, partial: message });
          stream.push({ type: 'toolcall_end', contentIndex: 0, toolCall, partial: message });
          message.stopReason = 'toolUse';
        } else {
          message.content.push({ type: 'text', text: 'script complete' });
          stream.push({ type: 'text_start', contentIndex: 0, partial: message });
          stream.push({ type: 'text_delta', contentIndex: 0, delta: 'script complete', partial: message });
          stream.push({ type: 'text_end', contentIndex: 0, content: 'script complete', partial: message });
          message.stopReason = 'stop';
        }
        stream.push({ type: 'done', reason: message.stopReason, message }); stream.end(message);
      })();
      return stream;
    },
  });
}
