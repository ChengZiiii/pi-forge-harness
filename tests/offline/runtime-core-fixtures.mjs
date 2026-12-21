import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

// Shared fixtures for runtime-core-e2e.mjs (real isolated Pi main/worker core
// compaction hook + tool declaration acceptance). Zero model traffic: every
// model response comes from the driver's loopback scripted provider.

export const RUNTIME_CORE_NEEDLE = 'RUNTIME_CORE_NEEDLE_42';
export const RUNTIME_CORE_READ_CONTENT = 'RUNTIME_CORE_READ_CONTENT';
export const RUNTIME_CORE_OUTSIDE_CONTENT = 'RUNTIME_CORE_OUTSIDE_SECRET_42';
export const RUNTIME_CORE_READER_ROLE = 'runtime-core-reader';
export const RUNTIME_CORE_WORKER_ROLE = 'runtime-core-worker';

const READER_ROLE = `---
name: ${RUNTIME_CORE_READER_ROLE}
description: Read-only runtime core compaction fixture role
tools: read
extensions: false
skills: false
computer_use: false
model: offline-script/compact
---
Return the scripted read-only result. Only the read tool is allowed.
`;

const WORKER_ROLE = `---
name: ${RUNTIME_CORE_WORKER_ROLE}
description: Bounded tool surface runtime core fixture role
tools: read, bash, grep
extensions: false
skills: false
computer_use: false
model: offline-script/script
---
Follow the scripted task. Use only the tools requested by the fixture.
`;

export function writeRuntimeCoreRoles(agentDir) {
  const dir = path.join(agentDir, 'agents');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${RUNTIME_CORE_READER_ROLE}.md`), READER_ROLE, 'utf8');
  writeFileSync(path.join(dir, `${RUNTIME_CORE_WORKER_ROLE}.md`), WORKER_ROLE, 'utf8');
  return dir;
}

export function writeRuntimeCoreWorkFixture(root) {
  const work = path.join(root, 'work');
  const helpers = path.join(work, 'helpers');
  const searchDir = path.join(work, 'search-fixture');
  const outside = path.join(root, 'outside');
  mkdirSync(helpers, { recursive: true });
  mkdirSync(path.join(searchDir, 'nested'), { recursive: true });
  mkdirSync(outside, { recursive: true });

  writeFileSync(path.join(work, 'local-read.txt'), `${RUNTIME_CORE_READ_CONTENT}\n`, 'utf8');
  writeFileSync(path.join(searchDir, 'alpha.txt'), `line one\n${RUNTIME_CORE_NEEDLE} alpha\nline three\n`, 'utf8');
  writeFileSync(path.join(searchDir, 'nested', 'unicode.txt'), `header\n${RUNTIME_CORE_NEEDLE} unicode\n`, 'utf8');
  writeFileSync(path.join(outside, 'secret.txt'), `${RUNTIME_CORE_OUTSIDE_CONTENT}\n${RUNTIME_CORE_NEEDLE}\n`, 'utf8');

  // Silent wait helper: an unbounded bash call takes the full 8s and prints
  // WAIT_DONE; the bounded worker bash must time out near 1s without WAIT_DONE.
  writeFileSync(
    path.join(helpers, 'runtime-core-wait.mjs'),
    [
      'const ms = Number(process.argv[2] || 5000);',
      "setTimeout(() => { console.log('WAIT_DONE'); process.exit(0); }, ms);",
      '',
    ].join('\n'),
    'utf8',
  );

  return { work, helpers, searchDir, outside };
}
