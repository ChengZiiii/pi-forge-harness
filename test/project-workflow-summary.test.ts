import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { canonicalClaimPath, ForgeLedger } from '../src/forge/ledger.js';
import { portableDynamic, saveProjectWorkflowFile } from '../src/forge/workflows/project-workflow-files.js';
import { fixture } from './dynamic-store-fixture.js';

const fault = vi.hoisted(() => ({ target: '' }));
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, renameSync(...args: Parameters<typeof fs.renameSync>) {
    if (args[1] === fault.target) {
      fault.target = '';
      throw new Error('summary rename interrupted');
    }
    return fs.renameSync(...args);
  } };
});

it.each(['unchanged', 'edited', 'index interrupted'])('summary retry after rename failure: %s', scenario => {
  const { project, file, ledger } = fixture(), root = canonicalClaimPath(project);
  const item = portableDynamic('example', 'v1', { body: [] }, {});
  const index = ledger.workflowFileIndex(root);
  const { path } = saveProjectWorkflowFile(root, item, index);
  const json = join(root, path), md = json.replace(/workflow\.json$/, 'workflow.md');
  const old = readFileSync(md, 'utf8');
  const next = { ...item, progress: ['step accepted'] };
  fault.target = md;
  try {
    if (scenario === 'index interrupted') {
      expect(() => saveProjectWorkflowFile(root, next, { ...index, put() { throw new Error('index interrupted'); } }, true)).toThrow('index interrupted');
      expect(index.get('dynamic', item.id)?.content).not.toContain('step accepted');
    } else {
      ledger.attachFiles('run', () => root);
      const receipts = ledger.saveWorkflowFiles(root, [next], true, true);
      expect(receipts.map(r => r.error)).toEqual([undefined, expect.stringContaining('summary rename interrupted')]);
      expect(index.get('dynamic', item.id)).toMatchObject({ content: readFileSync(json, 'utf8'), summary: old });
    }
    expect(fault.target).toBe('');
  } finally { fault.target = ''; }
  expect(readFileSync(md, 'utf8')).toBe(old);
  expect(JSON.parse(readFileSync(json, 'utf8')).progress).toEqual(next.progress);
  const committed = statSync(json).mtimeMs;
  if (scenario === 'edited') writeFileSync(md, old + 'manual note');
  const reopened = new ForgeLedger(file);
  try {
    reopened.attachFiles('run', () => root);
    const retry = () => reopened.saveWorkflowFiles(root, [next], true, true).map(r => r.error);
    if (scenario === 'edited') {
      expect(retry()).toEqual([undefined, expect.stringContaining('externally edited')]);
      expect(readFileSync(md, 'utf8')).toBe(old + 'manual note');
      writeFileSync(md, old);
    }
    expect(retry()).toEqual([undefined, undefined]);
    expect(readFileSync(md, 'utf8')).toContain('step accepted');
    const repaired = statSync(md).mtimeMs;
    expect(retry()).toEqual([undefined, undefined]);
    expect(statSync(md).mtimeMs).toBe(repaired);
    expect(statSync(json).mtimeMs).toBe(committed);
    writeFileSync(md, old);
    expect(retry()).toEqual([undefined, expect.stringContaining('externally edited')]);
    expect(readFileSync(md, 'utf8')).toBe(old);
  } finally { reopened.close(); }
});
