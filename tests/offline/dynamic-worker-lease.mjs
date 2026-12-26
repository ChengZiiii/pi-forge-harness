// After build: node tests/offline/dynamic-worker-lease.mjs
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createIsolatedEnv, readJsonl } from './hardened-env.mjs';

const original = process.cwd(), root = mkdtempSync(path.join(tmpdir(), 'forge-lane-'));
const { env, agent, networkLog } = createIsolatedEnv(root, { extra: { PI_FORGE_ENABLED: '1', PI_FORGE_SCHEDULE_ENABLED: '0' } });
for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
Object.assign(process.env, env);
const cwd = path.join(root, 'work');
mkdirSync(cwd);
process.chdir(cwd);
await import('./network-guard.cjs');
const { ModelRegistry, ModelRuntime } = await import('@earendil-works/pi-coding-agent');
const { createAssistantMessageEventStream } = await import('@earendil-works/pi-ai');
const { runAgent } = await import('../../dist/agent-runner.js');
const { registerAgents } = await import('../../dist/agent-types.js');
const { loadCustomAgents } = await import('../../dist/custom-agents.js');
const { ForgeLedger } = await import('../../dist/forge/ledger.js');
const { WorkerLeasePool, workerStop } = await import('../../dist/forge/workflows/dynamic/dispatch.js');
const { parseResult } = await import('../../dist/forge/workflows/dynamic/data.js');
const ledger = new ForgeLedger(path.join(root, 'ledger.sqlite')), pool = new WorkerLeasePool();
try {
  mkdirSync(path.join(agent, 'agents'));
  writeFileSync(path.join(agent, 'agents/lane-reader.md'), '---\nname: lane-reader\ndescription: Read fixture\ntools: read\nextensions: false\nskills: false\n---\nRead only the fixture.');
  registerAgents(await loadCustomAgents(cwd, { projectTrusted: false, agentDir: agent }));
  const modelsPath = path.join(agent, 'models.json');
  writeFileSync(modelsPath, JSON.stringify({ providers: { lane: { baseUrl: 'http://127.0.0.1:1/v1', api: 'openai-completions', apiKey: 'synthetic',
    models: [{ id: 'local', name: 'Local', reasoning: false, contextWindow: 65536, maxTokens: 512, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] } } }));
  const modelRegistry = new ModelRegistry(await ModelRuntime.create({ modelsPath, refreshOnCreate: true, allowModelNetwork: false }));
  await modelRegistry.refresh();
  const model = modelRegistry.find('lane', 'local');
  assert(model);
  const ctx = { cwd, modelRegistry, model, scopedModels: [], hasUI: false, mode: 'print', sessionManager: { getSessionId: () => 'parent' },
    isProjectTrusted: () => false, getSystemPrompt: () => 'isolated fixture' };
  ledger.createRun({ runId: 'r', project: cwd, parentSession: 'parent' });
  const generation = ledger.acquireControl('r', 'owner');
  let first, requests = 0;
  const receipts = [];
  for (const id of ['one', 'two']) {
    const continuation = pool.acquire('work', 0, 'reader', id, 2);
    assert.throws(() => pool.acquire('work', 0, 'reader', 'concurrent', 2));
    ledger.reserve({ runId: 'r', taskId: id, dispatchId: id, generation, attempt: 1 }, []);
    try {
      const out = await runAgent(ctx, 'lane-reader', id, { continuation, agentId: id, model, isolated: true,
        pi: { getThinkingLevel: () => undefined }, signal: new AbortController().signal,
        onBeforePrompt(session) {
          ledger.bind(id, generation, JSON.stringify([session.sessionId, id]));
          ledger.start(id, generation);
        },
        onSessionCreated(session) {
          if (first) { assert.equal(session, first); return; }
          first = session;
          session.agent.streamFunction = (m, context) => {
            const stream = createAssistantMessageEventStream();
            const prior = context.messages.some(msg => msg.role === 'assistant' && JSON.stringify(msg).includes('unique793'));
            const text = JSON.stringify(++requests === 1 ? 'unique793' : prior ? 'remembered' : 'lost');
            const message = { role: 'assistant', content: [{ type: 'text', text }], api: m.api, provider: m.provider, model: m.id,
              usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { ...m.cost, total: 0 } }, stopReason: 'stop', timestamp: Date.now() };
            stream.push({ type: 'start', partial: message }); stream.push({ type: 'done', reason: 'stop', message }); stream.end(message);
            return stream;
          };
        } });
      assert.equal(out.session, first);
      assert(out.session.isIdle && !out.session.isRetrying && !out.error && !out.aborted);
      ledger.recordResult(id, generation, JSON.stringify([first.sessionId, id]), id, out.responseText);
      ledger.confirmStopped(id, 'Pi idle and not retrying');
      workerStop(ledger.getAttempt(id), 'r', generation, id);
      const value = parseResult(ledger.receiptForDispatch('r', id), 'string', {});
      ledger.accept(id, generation, [value]);
      receipts.push(value);
      pool.settle(id, true);
    } catch (err) { pool.settle(id, false); throw err; }
  }
  assert.deepEqual(receipts, ['unique793', 'remembered']);
  assert.equal(requests, 2);
  assert.equal(pool.acquire('work', 0, 'reader', 'later', 2).next, undefined);
  pool.settle('later', false);
  assert.deepEqual(readJsonl(networkLog), []);
  console.log({ sessionId: first.sessionId, requests, receipts, network: 0 });
} finally {
  pool.close(); ledger.close(); process.chdir(original);
  rmSync(root, { recursive: true, force: true });
}
