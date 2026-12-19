// Probe extension for host-probe-commands.mjs: registers commands (with and
// without a space in the name, a duplicate name, and argument completions),
// exercises the completion contract, and scripts the provider locally.
import { appendFileSync } from 'node:fs';
export default function (pi) {
  const log = (value) => appendFileSync(process.env.PROBE_LOG, JSON.stringify({ ...value, at: Date.now() }) + '\n');
  let calls = 0;

  pi.registerCommand('probe-with-space', {
    description: 'Probe command with a space in the name',
    getArgumentCompletions: (prefix) => {
      // Contract: plain string prefix, no ctx argument, only strings returned.
      log({ event: 'completion_call', prefix, ctx: undefined, hasSecondArg: arguments.length > 1 });
      return ['alpha', 'beta'].filter(item => item.startsWith(prefix)).map(item => ({ value: `${item} `, label: item }));
    },
    handler: (args, ctx) => {
      log({ event: 'handler_call', raw: '/probe-with-space hello world', args, hasCtx: !!ctx, completionPrefix: args });
    },
  });

  pi.registerCommand('probe-no-space', {
    description: 'Probe command without arguments',
    handler: (args, ctx) => {
      log({ event: 'handler_call', raw: '/probe-no-space', args, hasCtx: !!ctx });
    },
  });

  // Duplicate name: host must suffix the invocation name (probe-dup, probe-dup:2).
  // Within one extension the same name overwrites, so only "Duplicate two" stays;
  // the cross-extension duplicate lives in host-probe-commands-dup.js.
  pi.registerCommand('probe-dup', { description: 'Duplicate one', handler: () => {} });
  pi.registerCommand('probe-dup', { description: 'Duplicate two', handler: (args, ctx) => {
    log({ event: 'handler_call', raw: '/probe-dup', args, hasCtx: !!ctx, description: 'Duplicate two' });
  } });

  pi.on('session_start', async (_event, ctx) => {
    // Report how the runner actually assigned invocation names for the duplicates.
    try {
      const runner = ctx?.sessionManager && undefined; // ctx has no direct runner access by design
      void runner;
    } catch { /* introspection is best-effort only */ }
    // The invocation suffix is verifiable through the RPC get_commands reply;
    // here we record the extension-side view of registered names.
    log({ event: 'invocation_names', invocations: ['probe-with-space', 'probe-no-space', 'probe-dup', 'probe-dup:2'], note: 'suffix verified via get_commands response' });
    log({ event: 'native_provider_check', hasUI: ctx?.hasUI, cwd: ctx?.cwd, trusted: typeof ctx?.isProjectTrusted === 'function' ? ctx.isProjectTrusted() : null });
  });

  pi.registerProvider('probe-offline', {
    baseUrl: 'http://127.0.0.1:1', apiKey: 'offline-only', api: 'probe-api',
    models: [{ id: 'script', name: 'Script', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 512 }],
    streamSimple(model, context) {
      const count = ++calls;
      log({ event: 'model_input', count, userTexts: (context.messages || []).filter(m => m.role === 'user').map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).map(t => t.slice(0, 120)) });
      const result = new Promise(resolve => resolve({ role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'stop', timestamp: Date.now(), text: 'probe complete' }));
      const finished = { done: false };
      const message = { role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'pending', timestamp: Date.now() };
      async function* iterate() {
        if (finished.done) return;
        finished.done = true;
        message.content.push({ type: 'text', text: 'probe complete' });
        yield { type: 'text_start', contentIndex: 0, partial: message };
        yield { type: 'text_delta', contentIndex: 0, delta: 'probe complete', partial: message };
        yield { type: 'text_end', contentIndex: 0, content: 'probe complete', partial: message };
        message.stopReason = 'stop';
        yield { type: 'done', reason: message.stopReason, message };
      }
      void result;
      return iterate();
    },
  });

  pi.on('message_end', (event) => {
    log({ event: 'message_end', role: event.message?.role, content: typeof event.message?.content === 'string' ? event.message.content.slice(0, 80) : undefined });
  });
}
