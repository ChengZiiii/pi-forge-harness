import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';

// Real tool calls through the existing local OpenAI-compatible fixture, not extension calls.
export function ownerScript(supervised, audit, ordinaryWake) {
  let n = 0, root;
  const queue = [];
  const fragment = JSON.stringify({ body: [{ id: 'result', op: 'stage', mode: 'crew', group: 'review', args: {} }], return: 'result' });
  const actions = view => {
    const ask = view.pending.find(p => p.kind === 'ask'), hole = view.pending.find(p => p.kind === 'hole');
    assert(ask && hole);
    assert.equal(ask.answer, 'bool');
    assert.equal(view.remaining.fills, 0);
    return [{ runId: view.runId, action: 'answer', requestId: ask.requestId, value: 'true' },
      { runId: view.runId, action: 'fill', requestId: hole.requestId, value: fragment }];
  };
  return {
    count: () => n,
    reply(res, model, messages, names) {
      const previous = messages.at(-1);
      if ((supervised || ordinaryWake) && previous.role !== 'tool') {
        const text = JSON.stringify(previous.content);
        assert.match(JSON.stringify(messages), supervised ? /Continue the authorized Goal mixed/ : /Dynamic .*pending\. Check dynamic_status/, `unexpected owner wake: role=${previous.role}, content=${text.slice(0, 180)}`);
        if (existsSync(audit)) queue.push(['goal_complete', { object: 'mixed' }]);
        else {
          assert(!root, `duplicate pending wake: role=${previous.role}, content=${text.slice(0, 180)}`);
          queue.push(['dynamic_status', {}]);
        }
      }
      if ((supervised || ordinaryWake) && previous.role === 'tool' && !root) {
        const [view] = JSON.parse(previous.content);
        root = view.runId;
        for (const item of actions(view)) queue.push(['dynamic_respond', item]);
      }
      const next = queue.shift(), id = `owner-${++n}`;
      if (next) assert(names.includes(next[0]), next[0]);
      else assert.equal(previous.role, 'tool', 'unexpected owner turn');
      const delta = next ? { role: 'assistant', tool_calls: [{ index: 0, id, type: 'function', function: { name: next[0], arguments: JSON.stringify(next[1]) } }] } : { role: 'assistant', content: 'Technical response received.' };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const [part, finish_reason] of [[delta, null], [{}, next ? 'tool_calls' : 'stop']]) res.write(`data: ${JSON.stringify({ id, model, created: 1, object: 'chat.completion.chunk', choices: [{ index: 0, delta: part, finish_reason }] })}\n\n`);
      return res.end('data: [DONE]\n\n');
    },
    async call(proc, rpc, name, params, error = false) {
      const start = proc.records.length;
      queue.push([name, params]);
      await rpc('prompt', { message: 'Inspect the current technical request. Do not start a new workflow.' });
      await proc.waitRecordFrom(start, e => e.type === 'agent_end', 'owner tool result');
      const calls = proc.records.slice(start).filter(e => e.type === 'tool_execution_end' && e.toolName === name);
      assert.equal(calls.length, 1);
      assert.equal(Boolean(calls[0].isError), error, JSON.stringify(calls[0].result));
      return error ? calls[0].result : JSON.parse(calls[0].result.content[0].text);
    },
    async exercise(call, runId, status) {
      assert.equal(n, 0, 'ordinary execution must not start a model turn');
      const view = await call('dynamic_status', { runId });
      const [answer, fill] = actions(view);
      const respond = (args, error) => call('dynamic_respond', args, error);
      await respond({ ...answer, value: '"wrong"' }, true);
      await respond({ ...answer, requestId: fill.requestId }, true);
      const choice = view.pending.find(p => p.userOnly);
      assert(choice);
      const rejected = await respond({ ...answer, requestId: choice.requestId }, true);
      assert.match(JSON.stringify(rejected), /User decision required/);
      assert.deepEqual((await status()).pending, view.pending);
      assert.equal((await respond(answer)).status, 'answered');
      assert.equal((await respond(answer)).status, 'already processed');
      assert.equal((await status()).pending.length, 2);
      assert.equal((await respond(fill)).status, 'installed');
      assert.equal((await respond(fill)).status, 'already processed');
      assert.equal(n, 16);
    },
  };
}
