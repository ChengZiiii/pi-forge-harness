// Deterministic offline provider for tests/offline/shell-search-bench.mjs.
// Reads a JSON script of tool calls from SHELL_BENCH_TOOL_SCRIPT and emits one
// tool call per model request, then a final text response when exhausted.
import { appendFileSync, readFileSync } from 'node:fs';

export default function benchProvider(pi) {
  const scriptPath = process.env.SHELL_BENCH_TOOL_SCRIPT;
  const script = scriptPath ? JSON.parse(readFileSync(scriptPath, 'utf8')) : [];
  const providerLog = process.env.SHELL_BENCH_PROVIDER_LOG;
  let calls = 0;
  const log = (entry) => {
    if (!providerLog) return;
    try {
      appendFileSync(providerLog, JSON.stringify({ ...entry, at: Date.now() }) + '\n');
    } catch {
      /* logging must never affect the fixture */
    }
  };

  pi.registerProvider('bench-script', {
    baseUrl: 'http://127.0.0.1:1',
    apiKey: 'offline-only',
    api: 'bench-script-api',
    models: [{
      id: 'script',
      name: 'Script only',
      reasoning: false,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: process.env.NATIVE_PROJECT_BENCH_LARGE_CONTEXT === '1' ? 1000000 : 8192,
      maxTokens: 512,
    }],
    streamSimple(model) {
      const index = calls++;
      const item = script[index];
      log({ event: 'stream', index, hasTool: Boolean(item && item.toolName) });
      let resolve;
      const result = new Promise(resolveFn => { resolve = resolveFn; });
      const queue = [];
      let wake;
      let ended = false;
      const stream = {
        push(event) {
          queue.push(event);
          if (wake) { wake(); wake = undefined; }
        },
        end(message) {
          ended = true;
          resolve(message);
          if (wake) { wake(); wake = undefined; }
        },
        result() { return result; },
        async *[Symbol.asyncIterator]() {
          while (!ended || queue.length) {
            if (queue.length) yield queue.shift();
            else await new Promise(resolveFn => { wake = resolveFn; });
          }
        },
      };
      const message = {
        role: 'assistant',
        content: [],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: 'pending',
        timestamp: Date.now(),
      };
      (async () => {
        stream.push({ type: 'start', partial: message });
        if (item && item.toolName) {
          const toolCall = {
            type: 'toolCall',
            id: `bench-call-${index + 1}`,
            name: item.toolName,
            arguments: item.args || {},
          };
          message.content.push(toolCall);
          stream.push({ type: 'toolcall_start', contentIndex: 0, partial: message });
          stream.push({ type: 'toolcall_end', contentIndex: 0, toolCall, partial: message });
          message.stopReason = 'toolUse';
        } else {
          message.content.push({ type: 'text', text: 'bench complete' });
          stream.push({ type: 'text_start', contentIndex: 0, partial: message });
          stream.push({ type: 'text_delta', contentIndex: 0, delta: 'bench complete', partial: message });
          stream.push({ type: 'text_end', contentIndex: 0, content: 'bench complete', partial: message });
          message.stopReason = 'stop';
        }
        stream.push({ type: 'done', reason: message.stopReason, message });
        stream.end(message);
      })();
      return stream;
    },
  });
}
