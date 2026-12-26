// node tests/offline/workflow-widget-worker.mjs (after build)
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertLoopbackOnly, createIsolatedEnv } from './hardened-env.mjs';

async function workerComparison() {
  const { ModelRuntime, ModelRegistry } = await import('@earendil-works/pi-coding-agent');
  const { runAgent } = await import('../../dist/agent-runner.js');
  const { registerAgents } = await import('../../dist/agent-types.js');
  const { loadCustomAgents } = await import('../../dist/custom-agents.js');
  const { WorkflowWidget } = await import('../../dist/ui/workflow-widget.js');
  const { ForgeLedger } = await import('../../dist/forge/ledger.js');
  const { registerWorkflows } = await import('../../dist/forge/workflows/index.js');
  const agentDir = process.env.PI_CODING_AGENT_DIR, cwd = process.cwd();
  const modelRegistry = new ModelRegistry(await ModelRuntime.create({ modelsPath: path.join(agentDir, 'models.json'), refreshOnCreate: true }));
  await modelRegistry.refresh();
  const model = modelRegistry.find('offline-widget', 'script');
  assert(model);
  registerAgents(await loadCustomAgents(cwd, { projectTrusted: false, agentDir }));
  const ledger = new ForgeLedger(path.join(cwd, 'ledger.sqlite'));
  try {
    ledger.createRun({ runId: 'run', project: cwd, parentSession: 's' });
    const generation = ledger.acquireControl('run', 'owner');
    const runtime = registerWorkflows({ on() {} });
    runtime.attach(ledger, 'run', generation, 's');
    runtime.bind({ session: 's', object: 'draft', generation: 0, mode: 'solo', paused: false, stopped: false, consumed: [],
      goal: { maxMinutes: 60, maxTurns: 17, elapsedMinutes: 0, turnsUsed: 0, noProgress: 0 } });
    const snapshot = () => ledger.workflowSnapshot('run', generation, 's');
    const before = snapshot();
    assert.equal(before.length, 1);
    const widget = new WorkflowWidget();
    let bindings = 0;
    const bind = widget.bind.bind(widget);
    // Observe any other instance created by the real Worker path, including no-UI bindings.
    const original = WorkflowWidget.prototype.bind;
    WorkflowWidget.prototype.bind = function (...args) { bindings++; return original.apply(this, args); };
    try {
      for (const variant of ['off', 'no-ui', 'missing', 'throw']) {
        let calls = 0, reads = 0, subscriptions = 0;
        const ctx = { mode: 'rpc', hasUI: variant !== 'no-ui', cwd, modelRegistry, model, scopedModels: [],
          sessionManager: { getSessionId: () => 's' }, isIdle: () => true, isProjectTrusted: () => true,
          abort() {}, hasPendingMessages: () => false, shutdown() {}, getContextUsage: () => undefined,
          compact() {}, getSystemPrompt: () => 'isolated fixture',
          ui: variant === 'missing' ? {} : { setWidget() { calls++; throw Error('fixture UI failure'); } } };
        if (variant !== 'off') bind(ctx, () => { reads++; return runtime.snapshot('s'); }, refresh => {
          subscriptions++; return ledger.onWorkflowCommit(refresh);
        });
        const result = await runAgent(ctx, 'widget-reader', 'Read sample.txt and return its marker', {
          pi: { getThinkingLevel: () => undefined }, model, agentId: 'widget-' + variant, isolated: true,
          signal: new AbortController().signal, maxTurns: 3, quotas: { maxDurationMs: 30000, maxTokens: 50000, maxToolCalls: 2 },
        });
        try {
          assert(!result.error && !result.aborted);
          assert.equal(result.responseText.trim(), 'WIDGET_READ_OK');
          assert.deepEqual(result.session.getActiveToolNames(), ['read']);
          assert.equal(result.session.extensionRunner.getCommand('workflow'), undefined);
        } finally { result.session?.dispose(); widget.dispose(); }
        assert.equal(bindings, 0);
        assert.deepEqual([calls, reads, subscriptions], variant === 'throw' ? [1, 1, 1] : [0, 0, 0]);
        assert.deepEqual(snapshot(), before);
        assert.deepEqual(runtime.dispatch('s', 'draft'), []);
        assert.equal(runtime.getState('s', 'draft').goal.authorization, undefined);
        await new Promise(resolve => {
          process.once('message', resolve);
          process.send({ variant });
        });
      }
    } finally { WorkflowWidget.prototype.bind = original; widget.dispose(); }
  } finally { ledger.close(); }
}

async function isolated() {
  const root = mkdtempSync(path.join(tmpdir(), 'widget-worker-'));
  const { env, agent, networkLog } = createIsolatedEnv(root);
  const requests = [], proof = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { messages, tools } = JSON.parse(body);
    const read = messages.some(m => m.role === 'tool' && JSON.stringify(m).includes('WIDGET_READ_OK'));
    requests.push({ read, tools: tools?.map(t => t.function.name) });
    const id = 'widget-' + requests.length;
    const payload = read ? { content: 'WIDGET_READ_OK' } : { tool_calls: [{ index: 0, id, type: 'function',
      function: { name: 'read', arguments: JSON.stringify({ path: 'sample.txt' }) } }] };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const [delta, finish_reason] of [[{ role: 'assistant', ...payload }, null], [{}, read ? 'stop' : 'tool_calls']]) {
      res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    }
    res.end('data: [DONE]\n\n');
  });
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    env.OFFLINE_LOCAL_PORT = String(port);
    mkdirSync(path.join(agent, 'agents'));
    writeFileSync(path.join(agent, 'agents/widget-reader.md'), `---
name: widget-reader
description: Read fixture
tools: read
extensions: false
skills: false
---
Read only the fixture.`);
    writeFileSync(path.join(root, 'sample.txt'), 'WIDGET_READ_OK');
    writeFileSync(path.join(agent, 'models.json'), JSON.stringify({ providers: { 'offline-widget': {
      baseUrl: `http://127.0.0.1:${port}/v1`, api: 'openai-completions', apiKey: 'fixture-only',
      models: [{ id: 'script', name: 'Script', reasoning: false, input: ['text'], contextWindow: 100000, maxTokens: 512,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    } } }));
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url)], { env, cwd: root,
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'], timeout: 150000 });
    child.on('message', ({ variant }) => {
      proof.push({ variant, requests: requests.splice(0) });
      child.send('recorded');
    });
    const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
    assert.equal(code, 0);
    assert.deepEqual(proof, ['off', 'no-ui', 'missing', 'throw'].map(variant => ({ variant,
      requests: [false, true].map(read => ({ read, tools: ['read'] })) })));
    assert.deepEqual(requests, []);
    assertLoopbackOnly(networkLog, port);
  } finally { server.close(); rmSync(root, { recursive: true, force: true, maxRetries: 4 }); }
  console.log(JSON.stringify(proof));
}
if (process.send) {
  assert.equal(process.env.PI_OFFLINE, '1');
  assert.equal(process.env.PI_CODING_AGENT_DIR, path.join(process.cwd(), 'agent'));
  assert(process.env.OFFLINE_LOCAL_PORT && process.env.OFFLINE_NETWORK_LOG);
  await workerComparison();
  process.disconnect();
}
else await isolated();
