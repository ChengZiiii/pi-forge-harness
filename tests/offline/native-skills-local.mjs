// Local, redacted tool-entry comparison only. Not the real Pi Web gate.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, realpathSync, lstatSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { summarizeDurations, resolveRgPath, rgVersion } from './native-project-bench-harness.mjs';

const [extension, directory, rare, absent] = process.argv.slice(2);
if (!extension || !directory || !rare || !absent) throw new Error('Expected <dist/index.js> <approved-root> <rare> <absent>');
const root = realpathSync(directory);
if (!lstatSync(root).isDirectory() || root === path.parse(root).root) throw new Error('Expected a project directory');
const home = mkdtempSync(path.join(tmpdir(), 'forge-local-'));
for (const key of ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'PI_CODING_AGENT_DIR']) process.env[key] = home;
const rg = resolveRgPath();
const digest = rows => createHash('sha256').update(JSON.stringify(rows.sort())).digest('hex');
const key = (file, line) => JSON.stringify([file.split(path.sep).join('/'), line]);
async function direct(find, pattern) {
  const args = ['--no-config', '--hidden', '--glob=!**/.git/**', ...(find ? ['--files', '--null', '--no-ignore'] : ['--no-ignore-parent', '--no-ignore-global', '--no-require-git', '--no-ignore-exclude', '--line-number', '--with-filename', '--only-matching', '--null', '--fixed-strings', '-e', pattern]), '--', root];
  const start = performance.now();
  const child = spawn(rg, args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  const closed = new Promise(resolve => child.once('close', resolve));
  const rows = [];
  let rest = Buffer.alloc(0);
  try {
    for await (const chunk of child.stdout) {
      rest = Buffer.concat([rest, chunk]);
      let start = 0;
      for (;;) {
        const nul = rest.indexOf(0, start);
        if (nul < 0) break;
        const end = find ? nul : rest.indexOf(10, nul + 1);
        if (end < 0) break;
        const file = path.relative(root, rest.toString('utf8', start, nul));
        if (find) { if (file.endsWith('.md')) rows.push(key(file, 0)); }
        else rows.push(key(file, parseInt(rest.toString('utf8', nul + 1, end), 10)));
        start = end + 1;
      }
      rest = rest.subarray(start);
      if (rest.length > 262144 || rows.length > 100000) throw new Error('reference bound');
    }
    if (![0, 1].includes(await closed) || rest.length) throw new Error('reference failed');
    return { ms: performance.now() - start, digest: digest([...new Set(rows)]) };
  } finally { child.kill(); }
}
try {
  const { runForgeSearch } = await import(pathToFileURL(path.resolve(path.dirname(extension), 'forge/tools/index.js')));
  console.log(JSON.stringify({ scope: 'tool-only, isolated ignore profile; not Pi Web', rg: rgVersion(rg) }));
  for (const [label, pattern] of [['rare', rare], ['absent', absent], ['markdown', '**/*.md']]) {
    const find = label === 'markdown';
    const rounds = [];
    for (let n = 0; n < 12; n++) {
      const candidate = async () => {
        const start = performance.now();
        const result = await runForgeSearch(find ? 'glob' : 'grep', { pattern, literal: true, limit: 5000 }, root, label, async request => {
          if (request.action === 'external_directory') throw new Error('external scope');
        });
        const { native, read, skipped, binary, complete, fallbackReason } = result.metadata;
        return { ms: performance.now() - start, native, read, skipped, binary, complete, fallbackReason, count: result.output.length,
          digest: digest(result.output.map(row => find ? key(row.path, 0) : key(row.entry.path, row.line))) };
      };
      const before = n % 2 ? await direct(find, pattern) : null;
      const tool = await candidate();
      const reference = before ?? await direct(find, pattern);
      const equal = tool.native && tool.complete && !tool.read && !tool.fallbackReason && tool.digest === reference.digest && (label === 'absent' ? !tool.count : tool.count > 0);
      rounds.push({ tool, reference, equal });
      if (!equal) { process.exitCode = 1; break; }
    }
    const measured = rounds.slice(2);
    const tool = summarizeDurations(measured.map(r => r.tool.ms));
    const reference = summarizeDurations(measured.map(r => r.reference.ms));
    const ratio = measured.length === 10 ? tool.medianMs / reference.medianMs : null;
    if (ratio == null || ratio > 2) process.exitCode = 1;
    console.log(JSON.stringify({ label, cold: rounds[0], warmup: rounds[1], measured, tool, reference, ratio }));
  }
} catch {
  console.error('Comparison incomplete; verify the local artifact, access, rg and scope.');
  process.exitCode = 1;
} finally { rmSync(home, { recursive: true, force: true }); }
