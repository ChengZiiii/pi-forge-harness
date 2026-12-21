import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

import path from 'node:path';

export const SEARCH_NEEDLE = 'SearchNeedle_42';

/** Expected widget key for the shell progress card (per coordinator). */
export const SHELL_PROGRESS_WIDGET_KEY = 'pi-forge-shell-progress';

export const ROLE_FIXTURES = {
  'shell-worker': [
    '---',
    'name: shell-worker',
    'description: Bounded shell allowed worker fixture',
    'tools: read, bash',
    'extensions: false',
    'skills: false',
    '---',
    '',
    'Follow the scripted fixture task and return a short final text.',
    '',
  ].join('\n'),
  'shell-reader': [
    '---',
    'name: shell-reader',
    'description: Read-only worker without shell fixture',
    'tools: read',
    'extensions: false',
    'skills: false',
    '---',
    '',
    'Return the scripted read-only result without calling shell tools.',
    '',
  ].join('\n'),
  'shell-denied': [
    '---',
    'name: shell-denied',
    'description: Worker with Bash explicitly disallowed fixture',
    'tools: read, bash',
    'disallowed_tools: bash',
    'extensions: false',
    'skills: false',
    '---',
    '',
    'Return the scripted result; Bash must not be available.',
    '',
  ].join('\n'),
  'shell-explore': [
    '---',
    'name: shell-explore',
    'description: Read-only exploration role fixture',
    'tools: read, grep, find',
    'extensions: false',
    'skills: false',
    '---',
    '',
    'Use read, grep and find only; return a short result.',
    '',
  ].join('\n'),
};

export function writeRoleFixtures(agentDir) {
  const dir = path.join(agentDir, 'agents');
  mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(ROLE_FIXTURES)) {
    writeFileSync(path.join(dir, `${name}.md`), content, 'utf8');
  }
  return dir;
}

const LEAF_WRITER = `
import { appendFileSync } from 'node:fs';
const [file, token = ''] = process.argv.slice(2);
if (!file) process.exit(2);
// Hard stop caps evidence writers: default 30s, silence scenarios pass a
// longer supervised window (driver aborts well before 300s).
const maxMs = Math.min(Math.max(Number(process.argv[4]) || 30000, 1000), 300000);
const startedAt = Date.now();
try { appendFileSync(file, 'START ' + process.pid + ' ' + startedAt + ' ' + token + '\\n'); } catch {}
let tick = 0;
const timer = setInterval(() => {
  try { appendFileSync(file, 'TICK ' + process.pid + ' ' + Date.now() + ' ' + (tick++) + '\\n'); } catch {}
}, 100);
setTimeout(() => {
  clearInterval(timer);
  try { appendFileSync(file, 'HARDSTOP ' + process.pid + ' ' + Date.now() + '\\n'); } catch {}
  process.exit(0);
}, maxMs);
`;
const BIG_OUTPUT = `
let lines = '';
for (let i = 0; i < 3200; i++) {
  lines += 'BIG_LINE_' + String(i).padStart(4, '0') + '_' + 'x'.repeat(72) + '\\n';
}
process.stdout.write(lines, () => process.exit(0));
`;

const ARGS_HELPER = `
console.log(JSON.stringify({
  cwd: process.cwd(),
  argv: process.argv.slice(2),
  provider: process.env.PI_PROVIDER ?? null,
  model: process.env.PI_MODEL ?? null,
  sessionId: process.env.PI_SESSION_ID ?? null,
}));
`;

const BUILD_HELPER = `
import { appendFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === 'bg') {
  const log = args[1] || 'bg.log';
  const seconds = Number(args[2] || 30);
  const pid = process.pid;
  try { appendFileSync(log, 'START ' + pid + ' ' + Date.now() + '\\n'); } catch {}
  console.log('BG_START');
  let tick = 0;
  const timer = setInterval(() => {
    if (!log) return;
    try { appendFileSync(log, 'TICK ' + pid + ' ' + Date.now() + ' ' + (tick++) + '\\n'); } catch {}
  }, 100);
  setTimeout(() => {
    clearInterval(timer);
    try { appendFileSync(log, 'DONE ' + pid + ' ' + Date.now() + '\\n'); } catch {}
    try { writeFileSync('build-bg-done.txt', 'done\\n'); } catch {}
    console.log('BG_DONE');
    process.exit(0);
  }, Math.max(100, Math.min(seconds, 25) * 1000));
} else {
  console.log('build-start');
  setTimeout(() => {
    try { writeFileSync('build-ok.txt', 'build complete\\n'); } catch {}
    console.log('build-complete');
    process.exit(0);
  }, 2200);
}
`;

const MANUAL_HELPER = `
setTimeout(() => { console.log('manual-bash-ok'); process.exit(0); }, 1200);
`;

export function writeWorkFixture(workDir) {
  const helpers = path.join(workDir, 'helpers');
  mkdirSync(helpers, { recursive: true });
  writeFileSync(path.join(helpers, 'hello.mjs'), "console.log('hello-from-fixture');\n", 'utf8');
  writeFileSync(path.join(helpers, 'args.mjs'), ARGS_HELPER, 'utf8');
  writeFileSync(path.join(helpers, 'big-output.mjs'), BIG_OUTPUT, 'utf8');
  writeFileSync(path.join(helpers, 'leaf-writer.mjs'), LEAF_WRITER, 'utf8');
  writeFileSync(path.join(helpers, 'build.mjs'), BUILD_HELPER, 'utf8');
  writeFileSync(path.join(helpers, 'manual.mjs'), MANUAL_HELPER, 'utf8');
  writeFileSync(path.join(workDir, 'package.json'), JSON.stringify({
    name: 'bounded-shell-fixture',
    private: true,
    scripts: { build: 'node helpers/build.mjs' },
  }, null, 2), 'utf8');

  const searchDir = path.join(workDir, 'search-fixture');
  mkdirSync(path.join(searchDir, 'spaces dir'), { recursive: true });
  writeFileSync(path.join(searchDir, 'alpha.txt'), `line one\n${SEARCH_NEEDLE} alpha\nline three\n`, 'utf8');
  writeFileSync(path.join(searchDir, 'spaces dir', '中文 文件.txt'), `header\n${SEARCH_NEEDLE} unicode\n`, 'utf8');
  writeFileSync(path.join(searchDir, '.hidden.txt'), `${SEARCH_NEEDLE} hidden\n`, 'utf8');
  writeFileSync(path.join(searchDir, 'binary.bin'), Buffer.concat([
    Buffer.from([0, 1, 2]), Buffer.from(`${SEARCH_NEEDLE} binary\n`, 'utf8'), Buffer.from([0]),
  ]));
  return { helpers, searchDir };
}

export function readLogLines(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
}

export function readTicks(file) {
  const lines = readLogLines(file);
  const parsed = [];
  for (const line of lines) {
    const parts = line.trim().split(/\s+/);
    if (!['TICK', 'START', 'DONE', 'HARDSTOP'].includes(parts[0])) continue;
    const ts = Number(parts[2]);
    parsed.push({ kind: parts[0], pid: Number(parts[1]), ts: Number.isFinite(ts) ? ts : 0, raw: line });
  }
  return parsed;
}

// READ-ONLY survivor census (no kill). Blind taskkill by log PID is banned:
// leaf writers self-stop via their hard windows, and a stale PID could match an
// unrelated process. Callers keep importing this for the census output; once
// every caller stops needing it, remove this export entirely.
export function killRecordedPids(file) {
  if (!existsSync(file)) return [];
  const pids = new Set();
  for (const row of readTicks(file)) if (Number.isInteger(row.pid) && row.pid > 0) pids.add(row.pid);
  const alive = [];
  for (const pid of pids) {
    try {
      process.kill(pid, 0);
      alive.push(pid);
    } catch {
      continue;
    }
  }
  return alive;
}

export function appendJsonl(file, value) {
  appendFileSync(file, JSON.stringify(value) + '\n');
}
