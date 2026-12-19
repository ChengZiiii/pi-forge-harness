// Second extension registering the same command name as the first extension,
// so the host must suffix the second one (probe-dup:2) instead of overwriting.
import { appendFileSync } from 'node:fs';
export default function (pi) {
  pi.registerCommand('probe-dup', { description: 'Duplicate from second extension', handler: (args, ctx) => {
    appendFileSync(process.env.PROBE_LOG, JSON.stringify({ event: 'handler_call', raw: '/probe-dup:2', args, hasCtx: !!ctx, description: 'Duplicate from second extension', at: Date.now() }) + '\n');
  } });
}
