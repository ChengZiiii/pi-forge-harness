import { expect, it, vi } from 'vitest';
import { setImmediate as tick } from 'node:timers/promises';
import { watchOwnerRequests } from '../src/forge/workflows/dynamic/owner.js';

it('keeps a visible request actionable after follow-up is deferred', async () => {
  const sent: Array<{ message: any; options: any }> = [];
  let eligible = false;
  const state = { session: 'session', object: 'object', rootId: 'root', ownerEpoch: 1,
    executionAuthorization: { decisionId: 'decision' }, composite: { record: { sessionId: 'session', objectId: 'object', rootId: 'root', proposal: { adapterId: 'dynamic.root' } } } };
  const snapshot = { root: 'root', session: 'session', project: 'project', definition: { decisionId: 'decision', revision: 'rev', preview: {
    program: { limits: { steps: 5 } }, bindings: { questions: { q: { prompt: 'Technical?', answer: 'bool' } } } } },
    state: { control: { ownerEpoch: 1, paused: false, frozen: false }, pending: {}, budget: { maxAttempts: 5, charged: [], limitMs: 5000, elapsedMs: 0, activeSince: null },
      engine: { instances: { x: { state: 'pending', intent: { requestId: 'request', step: { op: 'ask', ref: 'q' } } } } } } };
  const ledger = { onWorkflowCommit: () => () => {}, claimContinuation: vi.fn(() => true) };
  const pi = { getActiveTools: () => ['dynamic_respond'], sendMessage: (message: any, options: any) => sent.push({ message, options }) };
  const ctx = { isIdle: () => true, hasPendingMessages: () => false, sessionManager: { getSessionId: () => 'session', getBranch: vi.fn(() => []) } };
  const workflows = { snapshot: () => [state], getDynamicHost: () => ({}), dynamicStore: () => ({ read: () => snapshot }),
    trustedCheckRoot: () => 'project', getMode: () => ({ mode: 'normal' }) };
  const watcher = watchOwnerRequests(pi as never, ledger as never, 'session', () => ctx as never, workflows as never,
    () => {}, { runId: 'run', generation: 1, eligible: () => eligible });
  try {
    await tick();
    expect(sent.map(x => x.options.triggerTurn)).toEqual([false]);
    watcher.refresh(); await tick();
    expect(sent).toHaveLength(1);
    eligible = true; watcher.refresh(); await tick();
    expect(sent.map(x => x.options.triggerTurn)).toEqual([false, true]);
    watcher.refresh(); await tick();
    expect(sent).toHaveLength(2);
    expect(ledger.claimContinuation).toHaveBeenCalledTimes(1);
    expect(ctx.sessionManager.getBranch).toHaveBeenCalledTimes(1);
  } finally { watcher.dispose(); }
});
