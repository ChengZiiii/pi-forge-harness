import { appendFileSync, readFileSync } from 'node:fs';
import { getCurrentTools } from '@earendil-works/pi-ai';

const zeroUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

/** In-process Pi script provider. It never contacts a model or network service. */
export default function workflowEntryProvider(pi) {
  const scriptPath = process.env.OFFLINE_WORKFLOW_ENTRY_SCRIPT;
  const logPath = process.env.OFFLINE_WORKFLOW_ENTRY_LOG;
  if (!scriptPath || !logPath) throw new Error('workflow-entry provider fixture paths are required');
  pi.registerProvider('offline-workflow-entry', {
    baseUrl: 'http://127.0.0.1:1',
    apiKey: 'fixture-only',
    api: 'offline-workflow-entry-api',
    models: [{ id: 'script', name: 'Workflow entry script', reasoning: false, input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32768, maxTokens: 512 }],
    streamSimple(model, context) {
      const script = JSON.parse(readFileSync(scriptPath, 'utf8'));
      const rows = readFileSync(logPath, 'utf8').split('\n').filter(Boolean);
      const index = rows.length;
      const step = script[index];
      if (!step) throw new Error(`unscripted workflow-entry provider request ${index}`);
      const messages = context.messages ?? [];
      const tools = getCurrentTools(messages).map(tool => tool.name).filter(Boolean);
      const systemPrompt = context.systemPrompt ?? '';
      const sections = messages.filter(message => message.role === 'system').flatMap(message =>
        Object.entries(message.sections ?? {}).filter((entry) => typeof entry[1] === 'string').map(([key, value]) => `${key}: ${value}`));
      const row = { index, model: model.id, toolNames: tools, systemPrompt,
        messages: messages.map(message => ({ role: message.role, content: message.content,
          sections: message.sections })), workflowEntrySections: sections.filter(text => /forge_workflow_entry/i.test(text)) };
      appendFileSync(logPath, `${JSON.stringify(row)}\n`);
      if (step.requireSystemEntry) {
        if (!row.workflowEntrySections.some(text => text.includes(step.requireSystemEntry))) {
          throw new Error(`missing expected workflow-entry system instruction ${step.requireSystemEntry}`);
        }
      }
      if (step.requireUserMarker) {
        const text = JSON.stringify(messages.findLast(message => message.role === 'user')?.content ?? '');
        if (!text.includes(step.requireUserMarker)) throw new Error(`missing expected user workflow marker ${step.requireUserMarker}`);
      }
      if (step.kind === 'search') {
        if (!tools.includes('tool_search')) throw new Error('tool_search was not exposed for this progressive-disclosure request');
        if (tools.includes(step.tool)) throw new Error(`${step.tool} must be discovered, not directly declared, in the search case`);
      }
      if (step.kind === 'direct' && step.requireTool) {
        if (!tools.includes(step.tool)) throw new Error(`${step.tool} was not model-visible on the direct route`);
      }
      let resolveResult;
      let wake;
      let ended = false;
      const queue = [];
      const result = new Promise(resolve => { resolveResult = resolve; });
      const stream = {
        push(event) { queue.push(event); wake?.(); wake = undefined; },
        end(message) { ended = true; resolveResult(message); wake?.(); wake = undefined; },
        result() { return result; },
        async *[Symbol.asyncIterator]() {
          while (!ended || queue.length) {
            if (queue.length) yield queue.shift();
            else await new Promise(resolve => { wake = resolve; });
          }
        },
      };
      const message = { role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id,
        usage: structuredClone(zeroUsage), stopReason: 'pending', timestamp: Date.now() };
      queueMicrotask(() => {
        stream.push({ type: 'start', partial: message });
        if (step.kind === 'direct' || step.kind === 'search') {
          const name = step.kind === 'search' ? 'tool_search' : step.tool;
          const args = step.kind === 'search' ? { query: step.tool, limit: 16 } : step.args;
          const toolCall = { type: 'toolCall', id: `workflow-entry-${index}`, name, arguments: args };
          message.content.push(toolCall);
          message.stopReason = 'toolUse';
          stream.push({ type: 'toolcall_start', contentIndex: 0, partial: message });
          stream.push({ type: 'toolcall_end', contentIndex: 0, toolCall, partial: message });
        } else {
          const text = step.text ?? 'workflow-entry fixture settled';
          message.content.push({ type: 'text', text });
          message.stopReason = 'stop';
          stream.push({ type: 'text_start', contentIndex: 0, partial: message });
          stream.push({ type: 'text_delta', contentIndex: 0, delta: text, partial: message });
          stream.push({ type: 'text_end', contentIndex: 0, content: text, partial: message });
        }
        stream.push({ type: 'done', reason: message.stopReason, message });
        stream.end(message);
      });
      return stream;
    },
  });
}
