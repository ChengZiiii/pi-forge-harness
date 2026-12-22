// Starts real Pi interactive TUI inside VS Code's integrated terminal with a
// whitelist-only isolated environment (no inherited model credentials).
// Usage (typed into the VS Code terminal):
//   node <repo>\archive\2026-12-22-vscode-tui\launch-pi.mjs <scenario.json>
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';

const cfg = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const baseKeys = [
  'SystemRoot', 'WINDIR', 'ComSpec', 'PATH', 'PATHEXT', 'ProgramFiles', 'ProgramFiles(x86)',
  'ProgramData', 'SystemDrive', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS',
  'USERNAME', 'HOMEDRIVE', 'HOMEPATH',
];
const env = {};
for (const key of baseKeys) if (process.env[key] !== undefined) env[key] = process.env[key];
Object.assign(env, cfg.env);

const quote = value => `"${String(value).replaceAll('"', '""')}"`;
const quoted = [cfg.pi, ...cfg.args].map(quote).join(' ');
// Same cmd /d /s /c outer-quote shape as tests/offline/tui-agents.mjs.
const child = spawn(env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoted}"`], {
  cwd: cfg.cwd, env, stdio: 'inherit', windowsVerbatimArguments: true,
});
child.on('exit', (code, signal) => {
  process.stdout.write(`\n[launch-pi] scenario exited code=${code} signal=${signal ?? ''}\n`);
  process.exitCode = code ?? 1;
});
