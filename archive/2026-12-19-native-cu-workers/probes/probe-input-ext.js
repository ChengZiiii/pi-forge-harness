import { appendFileSync } from 'node:fs';

export default function (pi) {
  let seq = 0;
  pi.on('input', (event, ctx) => {
    appendFileSync(process.env.PROBE_INPUT_LOG || 'probe-input.jsonl', JSON.stringify({
      seq: seq++,
      at: Date.now(),
      source: event.source,
      textPrefix: String(event.text ?? '').slice(0, 80),
      textLength: String(event.text ?? '').length,
      streamingBehavior: event.streamingBehavior ?? null,
      mode: ctx?.mode ?? null,
      hasUI: ctx?.hasUI ?? null,
      isIdle: typeof ctx?.isIdle === 'function' ? ctx.isIdle() : null,
      sessionId: ctx?.sessionManager?.getSessionId?.() ?? null,
    }) + '\n');
    return { action: 'continue' };
  });
}
