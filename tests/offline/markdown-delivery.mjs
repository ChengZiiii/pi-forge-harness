import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

// Called after the real Pi RPC driver observes terminal completion, including succession.
export async function inspectReport(work, command, chain, root, relative = `.pi/forge/reports/${chain}.md`) {
  assert.match(chain, /^[A-Za-z0-9_-]+$/);
  assert.match(root, /^[A-Za-z0-9_-]+$/);
  const file = path.join(work, relative);
  if (relative === `.pi/forge/reports/${chain}.md`) assert.deepEqual(readdirSync(path.dirname(file)), [`${chain}.md`]);
  const original = readFileSync(file, 'utf8');
  assert(original.includes(`chain:${chain} root:${root} `));
  if (root !== chain) {
    assert(original.startsWith('Human notes\n'));
    assert(original.endsWith('Manual footer\n'));
    assert(original.includes(chain) && original.includes(root));
  }
  const text = `Human notes
${original}
Manual footer
`;
  writeFileSync(file, text);
  const report = JSON.parse(await command(`/workflow report ${chain}`));
  assert.equal(report.status, 'available');
  assert.equal(report.text, text);
  assert.equal(readFileSync(file, 'utf8'), text);
}
