import { createServer } from 'node:http';
import assert from 'node:assert/strict';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function userText(message) {
  if (typeof message.content === 'string') return message.content;
  if (Array.isArray(message.content)) return message.content.map((part) => part?.text ?? '').join('');
  return '';
}

function calledToolNames(messages) {
  const names = new Set();
  for (const message of messages) {
    if (message.role !== 'assistant' || !Array.isArray(message.tool_calls)) continue;
    for (const call of message.tool_calls) {
      const name = call?.function?.name;
      if (name) names.add(name);
    }
  }
  return names;
}

function lastUserText(messages) {
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index].role === 'user') return userText(messages[index]);
  }
  return '';
}

function toolResponse([name, args]) {
  return { tool: name, args };
}

function writeStream(res, model, response, sequence) {
  const id = `completion-${sequence}`;
  const delta = response.tool
    ? { tool_calls: [{ index: 0, id: `call-${sequence}`, type: 'function', function: { name: response.tool, arguments: JSON.stringify(response.args) } }] }
    : { content: response.text };
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: {}, finish_reason: response.tool ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })}\n\n`);
  res.end('data: [DONE]\n\n');
}

async function waitForAccepted(active, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (active.isAccepted()) return true;
    await sleep(50);
  }
  return false;
}

async function parentResponse(active, messages, tools) {
  const called = calledToolNames(messages);
  const lastUser = lastUserText(messages);
  const marker = (label) => lastUser.includes(`${label}-${active.name}`);

  if (marker('PLAN')) {
    const remaining = active.planCalls.filter(([name]) => !called.has(name));
    return remaining.length ? toolResponse(remaining[0]) : { text: 'plan-written' };
  }

  if (marker('SETUP')) {
    const remaining = active.setupCalls.filter(([name]) => !called.has(name));
    return remaining.length ? toolResponse(remaining[0]) : { text: 'setup-complete' };
  }

  // Post-approval phase (Stage 4): goal_attach without explicit description or
  // checks derives them from an approved, execution-authorized plan, so the
  // fixture runs it after /plan approve-run rather than during SETUP.
  if (marker('GOALATTACH')) {
    const remaining = (active.postApprovalCalls ?? []).filter(([name]) => !called.has(name));
    return remaining.length ? toolResponse(remaining[0]) : { text: 'goalattach-complete' };
  }

  // Explicit completion prompt (used for no-goal solo) and autonomous wake
  // turns (goal supervision or background worker receipts) share the same
  // completion queue. Tool-call history makes the queue idempotent across turns.
  const remaining = active.completionCalls.filter(([name]) => !called.has(name));
  if (!remaining.length) return { text: 'completion-complete' };

  if (active.mode !== 'solo' && !active.isAccepted()) {
    const accepted = await waitForAccepted(active);
    if (!accepted) {
      active.blocked = 'workers were not accepted within timeout';
      return { text: 'blocked-waiting-acceptance' };
    }
  }
  return toolResponse(remaining[0]);
}

/**
 * Scripted OpenAI-compatible endpoint. Parent turns are recognised by the
 * extension workflow tools; Worker turns by the read-only Explore tool set.
 * It never performs real inference and always reports zero tokens.
 */
export function createCompletionProvider() {
  let active;
  let sequence = 0;
  let serverError;
  const observations = { requests: [], parentTurns: [], workerTurns: [] };

  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.method, 'POST');
      assert.equal(req.url, '/v1/chat/completions');
      let body = '';
      for await (const chunk of req) body += chunk;
      const request = JSON.parse(body);
      assert.equal(request.model, 'script');
      assert(active, 'completion request arrived without an active case');
      const tools = (request.tools || []).map((tool) => tool.function?.name);
      const messages = request.messages || [];
      observations.requests.push({ case: active.name, tools, messages });

      const isParent = tools.includes('plan_tick') || tools.includes('Agent');
      let response;
      if (isParent) {
        observations.parentTurns.push({ case: active.name, tools, lastUser: lastUserText(messages) });
        response = await parentResponse(active, messages, tools);
      } else {
        observations.workerTurns.push({ case: active.name, tools, messages });
        assert(tools.includes('read'), `Explore missing read: ${tools}`);
        assert(!tools.some((name) => ['Agent', 'get_subagent_result', 'bash', 'edit', 'write', 'powershell', 'plan_tick', 'plan_write', 'swarm_begin', 'crew_begin'].includes(name)), `unsafe child tools: ${tools}`);
        assert(JSON.stringify(messages).includes(active.name), 'worker request did not belong to the active fixture');
        response = { text: `worker-${active.name}-returned` };
      }
      writeStream(res, request.model, response, ++sequence);
    } catch (error) {
      serverError = error;
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end(String(error));
    }
  });

  return {
    observations,
    async listen() {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      return server.address().port;
    },
    setActive(caseState) { active = caseState; },
    clearActive() { active = undefined; },
    get serverError() { return serverError; },
    clearError() { serverError = undefined; },
    async close() { await new Promise((resolve) => server.close(resolve)); },
  };
}
