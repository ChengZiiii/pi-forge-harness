// Real Pi 1.10.0 host probe: scripted provider + custom-message tool.
// Zero external inference: the provider stream is fully local and logs the
// exact messages presented to the model on each request.
import { appendFileSync } from 'node:fs';
export default function (pi) {
  const log = (value) => appendFileSync(process.env.PROBE_LOG, JSON.stringify({ ...value, at: Date.now() }) + '\n');
  pi.on('session_start', async (_event, ctx) => {
    if (process.env.PROBE_PRE === 'nextTurn') pi.sendMessage({customType:'probe-envelope',content:'PRE_NEXTTURN',display:true,details:{probe:true}},{deliverAs:'nextTurn'});
    if (process.env.PROBE_PRE === 'steer') pi.sendMessage({customType:'probe-envelope',content:'PRE_STEER',display:true,details:{probe:true}},{deliverAs:'steer'});
    log({ event: 'session_start', sessionId: ctx.sessionManager?.getSessionId?.(), cwd: ctx.cwd, hasUI: ctx.hasUI, trusted: typeof ctx.isProjectTrusted === 'function' ? ctx.isProjectTrusted() : null, model: ctx.model?.id });
  });
  pi.registerTool({
    name: 'probe_emit', label: 'Probe emit', description: 'Emit a real custom message into the active session',
    parameters: { type: 'object', properties: { mode: { type: 'string' }, trigger: { type: 'string' }, text: { type: 'string' } }, required: ['mode', 'text'], additionalProperties: false },
    async execute(_id, args, _signal, _onUpdate, hostCtx) {
      const options = {};
      if (args.mode && args.mode !== 'none') options.deliverAs = args.mode;
      if (args.trigger === 'true') options.triggerTurn = true;
      if (args.trigger === 'false') options.triggerTurn = false;
      log({ event: 'probe_emit', args, options, ctxKeys: Object.keys(hostCtx || {}), sessionId: hostCtx?.sessionManager?.getSessionId?.(), hasSessionManager: Boolean(hostCtx?.sessionManager) });
      pi.sendMessage({ customType: 'probe-envelope', content: args.text, display: true, details: { probe: true, mode: args.mode, trigger: args.trigger ?? 'omitted' } }, options);
      return { content: [{ type: 'text', text: 'emitted' }], details: {} };
    },
  });
  let calls = 0;
  const script = [
    ['probe_emit', { mode: 'steer', trigger: 'omitted', text: 'PROBE_STEER' }],
    ['probe_emit', { mode: 'followUp', trigger: 'omitted', text: 'PROBE_FOLLOWUP' }],
    ['probe_emit', { mode: 'nextTurn', trigger: 'omitted', text: 'PROBE_NEXTTURN' }],
    null,
  ];
  pi.registerProvider('probe-offline', {
    baseUrl: 'http://127.0.0.1:1', apiKey: 'offline-only', api: 'probe-api',
    models: [{ id: 'script', name: 'Script', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 512 }],
    streamSimple(model, context) {
      const count = ++calls;
      log({ event: 'model_input', count, messages: (context.messages || []).map(m => ({ role: m.role, customType: m.customType, content: typeof m.content === 'string' ? m.content : m.content, details: m.details })) });
      let resolve, wake, ended = false; const queue = []; const result = new Promise(r => resolve = r);
      const stream = { push(e) { queue.push(e); wake?.(); wake = undefined; }, end(m) { ended = true; resolve(m); wake?.(); wake = undefined; }, result() { return result; }, async *[Symbol.asyncIterator]() { while (!ended || queue.length) { if (queue.length) yield queue.shift(); else await new Promise(r => wake = r); } } };
      const message = { role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'pending', timestamp: Date.now() };
      queueMicrotask(() => {
        stream.push({ type: 'start', partial: message });
        const step = script[Math.min(count - 1, script.length - 1)];
        if (step) {
          const [name, args] = step;
          const toolCall = { type: 'toolCall', id: `probe-call-${count}`, name, arguments: args };
          message.content.push(toolCall);
          stream.push({ type: 'toolcall_start', contentIndex: 0, partial: message });
          stream.push({ type: 'toolcall_end', contentIndex: 0, toolCall, partial: message });
          message.stopReason = 'toolUse';
        } else {
          message.content.push({ type: 'text', text: 'probe complete' });
          stream.push({ type: 'text_start', contentIndex: 0, partial: message });
          stream.push({ type: 'text_delta', contentIndex: 0, delta: 'probe complete', partial: message });
          stream.push({ type: 'text_end', contentIndex: 0, content: 'probe complete', partial: message });
          message.stopReason = 'stop';
        }
        stream.push({ type: 'done', reason: message.stopReason, message }); stream.end(message);
      });
      return stream;
    },
  });
  pi.on('message_end', (event) => {
    log({ event: 'message_end', role: event.message?.role, customType: event.message?.customType, content: typeof event.message?.content === 'string' ? event.message.content : undefined });
  });
}
