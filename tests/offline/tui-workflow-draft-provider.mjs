// Deterministic OpenAI-compatible loopback. Only Pi invokes tools; the fixture has no Forge imports.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

function prepare({ object, title, edit }) {
  const stage = (id, mode) => ({ op: 'stage', id, mode, group: id, args: {} });
  const program = { v: 1, limits: { steps: 24, parallel: edit ? 1 : 2, attempts: 12, seconds: 600, fills: 1 },
    body: [stage('scan', 'solo'), { op: 'parallel', id: 'fork', branches: {
      left: [stage('load', 'crew')], right: [stage('cache', 'swarm')],
    } }, stage('review', 'solo'), { op: 'hole', id: 'next', inputs: {}, returns: 'bool', groups: ['review'], checks: [], maxSteps: 2, maxFills: 1 }],
    final: ['suite'] };
  const groups = {};
  for (const [name, mode] of Object.entries({ scan: 'solo', load: 'crew', cache: 'swarm', review: 'solo' })) {
    groups[name] = { mode, inputs: {}, result: 'job', tasks: { job: {
      role: 'fixture-reader', description: `DRAFT_JOB_${name} inspect ${name}.txt and return true`,
      dependencies: [], acceptance: ['receipt'], resources: [`${name}.txt`], output: 'bool', attempts: 1,
      ...(mode === 'crew' && { wave: 1 }),
    } } };
  }
  const bindings = { roles: ['fixture-reader'], modules: {}, groups, inputs: {}, questions: {},
    artifacts: { report: 'review.txt' }, checks: { suite: { entry: 'check.mjs', args: [], cwd: '.', timeout: 10, artifacts: ['report'] } } };
  return { draft: JSON.stringify({ objectId: object, targetId: object, objective: title, source: { kind: 'file', path: 'brief.md' },
    program: JSON.stringify(program), bindings: JSON.stringify(bindings) }) };
}

function begin({ object, title, kind }) {
  return { object, objective: title, seats: 1, tasks: [{ id: 'inspect', description: '检查加载', agent: 'fixture-reader',
    dependencies: [], acceptance: ['receipt'], claims: [{ path: 'brief.md', mode: 'read' }], ...(kind === 'crew' && { wave: 1 }) }] };
}

const text = message => Array.isArray(message.content) ? message.content.map(p => p.text).join('\n') : message.content;
function send(res, id, delta) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const frame = (delta, finish_reason) => res.write(`data: ${JSON.stringify({ id, model: 'script', created: 1,
    object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
  frame({ role: 'assistant', ...delta }, null);
  frame({}, delta.tool_calls ? 'tool_calls' : 'stop');
  res.end('data: [DONE]\n\n');
}

export function draftProvider() {
  const requests = [], workers = [];
  let current, error;
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.method, 'POST');
      assert.equal(req.url, '/v1/chat/completions');
      let raw = '';
      req.setEncoding('utf8');
      for await (const chunk of req) raw += chunk;
      const { model, messages, tools = [] } = JSON.parse(raw);
      const names = tools.map(t => t.function.name);
      assert.equal(model, 'script');
      if (!names.includes('dynamic_prepare')) {
        assert(!current, 'worker request during drafting');
        assert(!names.includes('crew_begin') && !names.includes('swarm_begin'));
        assert.match(JSON.stringify(messages), /DRAFT_JOB_scan/);
        assert.equal(workers.length, 0, 'duplicate or unexpected worker dispatch');
        // Hold the actual Worker in flight until the user cancels it via the TUI.
        workers.push(res);
        return;
      }
      assert(current, 'unsolicited main-session request');
      const { kind, requirement, edit, object, id } = current;
      const tool = kind === 'dynamic' ? 'dynamic_prepare' : `${kind}_begin`;
      assert(names.includes(tool), `missing ${tool}`);
      const last = messages.at(-1);
      requests.push({ id, tool, role: last.role });
      if (!current.sent) {
        assert.equal(last.role, 'user');
        const prompt = text(last);
        assert.equal(prompt, `[${edit ? `dynamic edit ${edit}` : kind}]\n${requirement}`);
        const system = messages.filter(m => m.role === 'system' || m.role === 'developer').map(text).join('\n');
        assert(system.includes(`Use ${tool}`), `missing ${kind} drafting instruction`);
        assert(system.includes('Prepare only; do not dispatch or start work.'));
        current.sent = true;
        const args = kind === 'dynamic' ? prepare(current) : begin(current);
        return send(res, id, { tool_calls: [{ index: 0, id, type: 'function', function: { name: tool, arguments: JSON.stringify(args) } }] });
      }
      assert.equal(last.role, 'tool');
      assert.equal(last.tool_call_id, id);
      assert.equal(messages.at(-2).tool_calls[0].function.name, tool);
      const result = JSON.parse(text(last));
      if (current.cancel) assert.equal(result.cancelled, true);
      else if (kind === 'dynamic') {
        assert.equal(result.status, 'prepared');
        assert.equal(result.prepared.objectId, object);
        assert.match(result.prepared.ref, /^[a-f0-9-]{36}$/i);
        current.ref = result.prepared.ref;
        current.rootId = result.prepared.rootId;
        current.digest = result.prepared.digest;
      } else {
        assert.equal(result.object, object);
        assert.equal(result.mode, kind);
      }
      current = undefined;
      send(res, id, { content: `ACK-${id}` });
    } catch (e) {
      error ??= e;
      res.writeHead(400).end('Unexpected script request');
    }
  });
  return { server, requests, workers,
    expect(step) { assert(!current); current = step; },
    check() { if (error) throw error; },
    idle() { return !current; },
  };
}
