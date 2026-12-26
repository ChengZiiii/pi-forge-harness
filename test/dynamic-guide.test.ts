import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { parseProgram } from '../src/forge/workflows/dynamic/program.js';

it('ships a linked four-module example with bounded costs and one shared writer', () => {
  const dir = resolve(process.env.PI_FORGE_SKILL_PACKAGE || resolve(import.meta.dirname, '..'), 'skills/dynamic-workflow');
  const read = (page: string) => readFileSync(resolve(dir, page), 'utf8').replace(/\r\n/g, '\n');
  const body = read('SKILL.md');
  expect(body).not.toContain('Four modules: a bounded pipeline');
  const links = Array.from(body.matchAll(/\]\((references\/[\w-]+\.md)\)/g), m => m[1]);
  expect(links).toContain('references/four-modules.md');
  for (const page of links) expect(read(page)).toMatch(/^# /);
  const blocks = Array.from(read('references/four-modules.md').matchAll(/^```json\n([\s\S]*?)^```$/gm), m => m[1]);
  expect(blocks).toHaveLength(2);
  const { bounds, bindings, nodes, program } = parseProgram(blocks[0], blocks[1]);
  expect(bounds).toEqual({ steps: 19, attempts: 14, fills: 0 });
  expect(nodes.rows.type).toEqual({ list: 'bool', max: 4 });
  expect(program.final).toEqual(['suite']);
  const tasks = Object.values(bindings.groups).flatMap(group => Object.values(group.tasks));
  for (const task of tasks) expect(task.acceptance).toEqual(['receipt']);
  const writers = tasks
    .filter(task => task.resources.includes(bindings.artifacts.delivery));
  expect(writers).toEqual([bindings.groups.report.tasks.job]);
});

it('previews both inventory paths and validates the migration fragment in its declared scope', () => {
  const base = process.env.PI_FORGE_SKILL_PACKAGE || resolve(import.meta.dirname, '..');
  const body = readFileSync(resolve(base, 'skills/dynamic-workflow/references/migration.md'), 'utf8').replace(/\r\n/g, '\n');
  const [program, table, fragment, alternative] = Array.from(body.matchAll(/^```json\n([\s\S]*?)^```$/gm), m => JSON.parse(m[1]));
  const preview = () => parseProgram(JSON.stringify(program), JSON.stringify(table));
  expect(preview().bounds).toEqual({ steps: 7, attempts: 5, fills: 1 });
  const hole = program.body[1].branches.mapping[0];
  program.body = [{ ...program.body[0], id: 'legacy' }, ...fragment.body];
  expect(preview().nodes[fragment.return].type).toEqual(hole.returns);
  program.body = alternative;
  table.groups.migrate.tasks.job.output = 'string';
  expect(preview().nodes.migrate.type).toBe('string');
  table.groups.migrate.tasks.job.output = 'bool';
  expect(preview().bounds).toEqual({ steps: 3, attempts: 3, fills: 0 });
});
