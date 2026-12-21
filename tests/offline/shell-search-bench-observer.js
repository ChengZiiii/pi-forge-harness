// Observer extension for tests/offline/shell-search-bench.mjs.
// Emits monotonic timestamps for tool execution boundaries so probe events can
// be attributed to individual scripted calls. It registers no tools.
import { appendFileSync } from 'node:fs';

const mono = () => performance.timeOrigin + performance.now();

export default function observer(pi) {
  const logPath = process.env.SHELL_BENCH_EVENT_LOG;
  if (!logPath) return;
  let eventBuffer = [];
  const flushEvents = () => {
    if (eventBuffer.length === 0) return;
    const payload = eventBuffer.join('');
    eventBuffer = [];
    try {
      appendFileSync(logPath, payload);
    } catch {
      /* observation must never break the host */
    }
  };
  const write = (entry) => {
    eventBuffer.push(JSON.stringify({ ...entry, at: mono() }) + '\n');
    if (eventBuffer.length >= 256) flushEvents();
  };
  pi.on('tool_execution_start', (event) => {
    write({
      kind: 'tool_start',
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      args: event.args,
    });
    flushEvents();
  });
  pi.on('tool_execution_end', (event) => {
    write({
      kind: 'tool_end',
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      durationMs: event.durationMs,
      isError: event.isError,
    });
    flushEvents();
    try {
      globalThis.__shellBenchProbeFlush?.();
    } catch {
      /* flush hook is best-effort */
    }
  });
}
