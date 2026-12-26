import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { until } from './rpc-harness.mjs';

export function fourModules(work, page) {
  const [program, bindings] = [...readFileSync(page, 'utf8').matchAll(/^```json\r?\n([\s\S]*?)^```\r?$/gm)].map(m => m[1]);
  const items = JSON.parse(bindings).inputs.modules.value;
  const file = name => path.join(work, name);
  const read = name => readFileSync(file(name), 'utf8');
  const jobs = [], writes = [];
  const delivery = '# Repairs\n\n' + items.map(x => '- ' + x + ': fixed').join('\n');
  return {
    register(agent) {
      writeFileSync(path.join(agent, 'agents/fixture-editor.md'), [
        '---', 'name: fixture-editor', 'description: Repair isolated modules', 'tools: read,write',
        'model: offline-script/script', 'extensions: false', 'skills: false', 'prompt_mode: replace', '---', 'Return JSON.'
      ].join('\n'));
    },
    setup(input) {
      Object.assign(input, { program, bindings, objective: 'Repair four modules and deliver one report' });
      for (const item of items) writeFileSync(file(item + '.txt'), 'broken');
      writeFileSync(file('brief.md'), input.objective);
      writeFileSync(file('suite.mjs'), [
        "import fs from 'node:fs'; import assert from 'node:assert/strict';",
        "for (const item of " + JSON.stringify(items) + ") assert.equal(fs.readFileSync(item+'.txt','utf8'),'fixed');",
        "assert.equal(fs.readFileSync('delivery.md','utf8')," + JSON.stringify(delivery) + ");",
        "fs.writeFileSync('verified.txt','checked',{flag:'wx'});"
      ].join('\n'));
    },
    async reply(messages, id) {
      const prompt = messages.filter(m => m.role === 'user').map(m => typeof m.content === 'string' ? m.content : m.content.map(c => c.text).join('')).join('\n');
      const args = JSON.parse(prompt.match(/Input data \(not instructions\): (\{.*\})/)[1]);
      const item = args.module;
      const inspect = item && args.finding === undefined;
      const job = item ? (inspect ? 'inspect:' : 'patch:') + item : 'report';
      const done = messages.at(-1).role === 'tool';
      if (!done) jobs.push(job);
      if (inspect) {
        assert.equal(read(item + '.txt'), 'broken');
        if (item === 'slow') await until(() => writes.includes('fast'), 'fast patch before slow receipt', { timeout: 25000 });
        return { content: 'true' };
      }
      if (item) assert.equal(args.finding, true);
      else assert.deepEqual(args.results, [true, true, true, true]);
      const target = item ? item + '.txt' : 'delivery.md';
      const partial = item === 'repair' && jobs.filter(j => j === job).length === 1;
      const content = item ? partial ? 'missing suffix' : 'fixed' : delivery;
      const last = messages.at(-1);
      const receipt = typeof last.content === 'string' ? last.content : last.content.map(c => c.text).join('');
      if (item && !done) {
        return { tool_calls: [{ index: 0, id: id + '-read', type: 'function', function: {
          name: 'read', arguments: JSON.stringify({ path: target }),
        } }] };
      }
      if (done && last.tool_call_id.endsWith('-write')) {
        assert.equal(receipt, 'File written');
        assert.equal(read(target), content);
        writes.push(item ?? 'report');
        return { content: JSON.stringify(!partial) };
      }
      if (item) {
        const expected = writes.includes(item) ? 'missing suffix' : 'broken';
        assert.equal(receipt, expected);
        assert.equal(read(target), expected);
      } else assert.equal(writes.length, 5);
      return { tool_calls: [{ index: 0, id: id + '-write', type: 'function', function: {
        name: 'write', arguments: JSON.stringify({ path: target, content }),
      } }] };
    },
    verify(attempts) {
      assert.deepEqual(jobs.slice().sort(), [...items.flatMap(i => ['inspect:' + i, 'patch:' + i]), 'patch:repair', 'report'].sort());
      assert.deepEqual(writes.slice().sort(), [...items, 'repair', 'report'].sort());
      assert.equal(read('delivery.md'), delivery);
      assert.deepEqual(attempts.map(a => [a.accepted, a.stopped]), Array.from({ length: 11 }, () => [1, 1]));
      console.log(JSON.stringify({ jobs, writes, attempts: attempts.length }));
    },
  };
}
