import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { until } from './rpc-harness.mjs';

// Script only the model. Pi executes every owner tool, Worker tool and fixed check.
export function migrationFixture(page, work, revision) {
  const [program, bindings, fragment, alternative] = [...readFileSync(page, 'utf8').matchAll(/^```json\r?\n([\s\S]*?)^```\r?$/gm)].map(m => JSON.parse(m[1]));
  if (revision) {
    program.body = alternative;
    bindings.groups.migrate.tasks.job.output = 'string';
  }
  const queue = [], workers = [], tools = [];
  const file = name => path.join(work, name);
  const tool = (id, name, args) => ({ tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
  return {
    register(agent) {
      for (const role of bindings.roles) writeFileSync(path.join(agent, 'agents', role + '.md'), [
        '---', 'name: ' + role, 'description: Inspect or migrate synthetic keys',
        ...(role === 'fixture-editor' ? ['tools: read,write'] : []), 'model: offline-script/script',
        'extensions: false', 'skills: false', 'prompt_mode: replace', '---', 'Follow the assigned migration task. Return JSON.', '',
      ].join('\n'));
    },
    setup(input) {
      Object.assign(input, { objective: 'Migrate legacy keys', program: JSON.stringify(program), bindings: JSON.stringify(bindings) });
      writeFileSync(file('brief.md'), 'Migrate legacy keys. Inventory: LEGACY_KEYS.');
      writeFileSync(file('suite.mjs'), `import fs from 'node:fs';
for (const [p, expected] of [['inventory.txt','legacy'],['migration.txt','renamed']]) if(fs.readFileSync(p,'utf8')!==expected) throw Error(p);
fs.writeFileSync('verified.txt','checked',{flag:'wx'});`);
    },
    reply(messages, names, id) {
      const last = messages.at(-1);
      if (names.includes('dynamic_status')) {
        if (last.role === 'tool') return { content: 'Received.' };
        // Only the explicit fixture request may consume a queued owner action.
        const text = JSON.stringify(last.content);
        if (!text.includes('Preview the migration only.') && !text.includes('Handle the current technical migration request only.')) {
          assert.match(text, /<task-notification>|Dynamic .*pending\. Check dynamic_status|FORGE WORKER QUESTION/);
          return { content: 'Notification received.' };
        }
        const next = queue.shift();
        assert(next && names.includes(next.name), JSON.stringify({ next, names }));
        tools.push(next.name);
        return tool(id, next.name, next.args);
      }
      const survey = JSON.stringify(messages).includes('SURVEY_KEYS');
      if (!survey) assert(JSON.stringify(messages).includes('MIGRATE_KEYS'));
      if (last.role !== 'tool') {
        workers.push(survey ? 'survey' : 'migrate');
        if (revision && !survey && workers.length === 2) return { content: '{"wrong":true}' };
        if (survey && !revision) {
          assert(names.includes('ask_coordinator'));
          return tool(id, 'ask_coordinator', { question: 'Which inventory?' });
        }
      } else if (JSON.stringify(last).includes('LEGACY_KEYS')) {
        assert(survey);
      } else {
        assert.equal(readFileSync(file(survey ? 'inventory.txt' : 'migration.txt'), 'utf8'), survey ? 'legacy' : 'renamed');
        return { content: 'true' };
      }
      assert(names.includes('write'));
      return tool(id, 'write', survey ? { path: 'inventory.txt', content: 'legacy' } : { path: 'migration.txt', content: 'renamed' });
    },
    async prepare(proc, prompt, input) {
      const offset = proc.records.length;
      queue.push({ name: 'dynamic_prepare', args: { draft: JSON.stringify(input) } });
      await prompt('Preview the migration only. Do not start.');
      const events = proc.records.slice(offset).filter(e => e.type === 'tool_execution_end' && e.toolName === 'dynamic_prepare');
      assert.equal(events.length, 1);
      assert(!events[0].isError, JSON.stringify(events[0].result));
      assert.deepEqual(workers, []);
      return JSON.parse(events[0].result.content[0].text);
    },
    async exercise({ proc, prompt, runId, rows, errors }) {
      const call = async (name, args) => {
        const offset = proc.records.length;
        queue.push({ name, args });
        await prompt('Handle the current technical migration request only.', false, undefined, name);
        const events = proc.records.slice(offset).filter(e => e.type === 'tool_execution_end' && e.toolName === name);
        assert.equal(events.length, 1);
        const [event] = events;
        assert(!event.isError, JSON.stringify(event.result));
        if (name === 'answer_worker_question') return event.result.details;
        return JSON.parse(event.result.content[0].text);
      };
      const wait = (predicate, label) => until(() => {
        if (errors.length) throw errors[0];
        return predicate();
      }, label, { timeout: 60000, interval: 75 });
      if (!revision) {
        let question;
        for (let i = 0; !question && i < 100; i++) {
          [question] = JSON.parse(await prompt('/workflow questions', true));
          if (!question) await new Promise(resolve => setTimeout(resolve, 100));
        }
        assert.equal(question?.question, 'Which inventory?');
        const waiting = await call('dynamic_status', { runId });
        const [worker] = waiting.workerQuestions;
        assert.equal(worker.questionId, question.questionId);
        const answer = await call('answer_worker_question', { question_id: worker.questionId, answer: 'LEGACY_KEYS' });
        assert.equal(answer.status, 'answered');
        await wait(() => rows().attempts[0]?.accepted === 1 && JSON.parse(rows().checkpoint).snapshot.state.overlay.pending.length === 1, 'typed ask and hole');
        assert.equal(readFileSync(file('inventory.txt'), 'utf8'), 'legacy');
        const view = await call('dynamic_status', { runId });
        const ask = view.pending.find(p => p.kind === 'ask' && !p.userOnly && p.ref === 'legacy');
        const hole = view.pending.find(p => p.kind === 'hole');
        assert.equal((await call('dynamic_respond', { action: 'answer', runId, requestId: ask.requestId, value: 'true' })).status, 'answered');
        assert.equal((await call('dynamic_respond', { action: 'fill', runId, requestId: hole.requestId, value: JSON.stringify(fragment) })).status, 'installed');
      } else {
        await wait(() => JSON.parse(rows().checkpoint).snapshot.state.error, 'invalid mapping receipt');
        bindings.groups.migrate.tasks.job.output = 'bool';
        const draft = JSON.stringify({ program: JSON.stringify(program), bindings: JSON.stringify(bindings) });
        const review = await call('dynamic_prepare', { predecessor: runId, draft });
        assert.equal(review.status, 'handoff');
        assert.deepEqual(Object.keys(review.diff.reuse), ['body/survey']);
        assert.equal(rows().attempts.length, 2, 'preview dispatched work');
        const next = await call('dynamic_respond', { action: 'continue', runId, draft, review: review.review });
        assert.equal(next.status, 'continued');
        assert.equal(next.predecessor, runId);
        assert(next.root && next.root !== runId);
        assert.equal(JSON.parse(rows().checkpoint).snapshot.state.control.frozen, true);
        runId = next.root;
      }
      await wait(() => JSON.parse(rows(runId).checkpoint).snapshot.state.complete, 'migration complete');
      assert.equal((await call('dynamic_status', { runId })).status, 'completed');
      assert.equal(readFileSync(file('verified.txt'), 'utf8'), 'checked');
      assert.deepEqual(workers, revision ? ['survey', 'migrate', 'migrate'] : ['survey', 'migrate']);
      assert.deepEqual(rows().attempts.map(a => [a.accepted, a.stopped]), revision ? [[1,1],[0,1],[1,1],[1,1]] : [[1,1],[1,1],[1,1]]);
      console.log(JSON.stringify({ runId, workers, tools }));
    },
  };
}
