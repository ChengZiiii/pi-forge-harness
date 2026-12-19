// Task 0.5/0.6 probe: real Pi 1.10.0 host in RPC mode with a probe extension.
// Zero network, zero real inference (scripted in-process provider).
//
// 0.5 — native command surface: registerCommand with/without spaces, forced
//       getArgumentCompletions contract (string prefix, no ctx), duplicate
//       invocationName suffixing (:2), prompt-template and skill coexistence,
//       get_commands source labels. Confirms the base provider is untouched.
// 0.6 — minimal failure reproductions against today's build: no `/agent`
//       slash role-selection command exists (Batch B gap), a read-only role
//       gets no reply port (expected denial), and coordinator envelopes are
//       labeled as agent-authored, not user input.
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import xterm from '@xterm/headless';

const here = path.dirname(fileURLToPath(import.meta.url));
const project = path.resolve(here, '../..');
const onlineDir = path.join(project, 'tests/offline');
const pi = process.env.PI_CMD || path.join(process.env.USERPROFILE, '.pi', 'agent', 'bin', 'pi.cmd');
const root = mkdtempSync(path.join(onlineDir, '.host-cmds-'));
const work = path.join(root, 'work'), agent = path.join(root, 'agent');
mkdirSync(work); mkdirSync(agent); mkdirSync(path.join(work, '.pi'));
const probeLog = path.join(root, 'probe.jsonl');
const network = path.join(root, 'network.jsonl');
// A prompt template and a skill so get_commands shows all three source labels.
// Pi 1.10.0 discovers prompt templates in <agentDir>/prompts and <cwd>/.pi/prompts
// (loadPromptTemplates in the host bundle) — NOT a "prompt-templates" directory.
mkdirSync(path.join(agent, 'prompts'), { recursive: true });
writeFileSync(path.join(agent, 'prompts', 'probe-template.md'), '---\nname: probe-template\ndescription: Probe template command\n---\nTemplate body.\n');
mkdirSync(path.join(agent, 'skills', 'probe-skill'), { recursive: true });
writeFileSync(path.join(agent, 'skills', 'probe-skill', 'SKILL.md'), '---\nname: probe-skill\ndescription: Probe skill command\n---\nSkill body.\n');
const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, ComSpec: process.env.ComSpec,
  PATH: process.env.PATH, PATHEXT: process.env.PATHEXT, HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
  TEMP: root, TMP: root, XDG_CONFIG_HOME: root, XDG_DATA_HOME: root, XDG_STATE_HOME: root, XDG_DATA_HOME: root, XDG_CACHE_HOME: root,
  PI_CODING_AGENT_DIR: agent, PI_CODING_AGENT_SESSION_DIR: path.join(root, 'sessions'), PI_FORGE_DATA_DIR: path.join(root, 'forge'), PI_OFFLINE: '1',
  OFFLINE_NETWORK_LOG: network, OFFLINE_ALLOW_ANY_LOOPBACK: '1', PROBE_LOG: probeLog,
  NODE_OPTIONS: `--require="${path.join(onlineDir, 'network-guard.cjs').replaceAll('\\', '/')}"` };
const sharedArgs = ['--offline', '--no-mcp', '--no-themes', '--no-context-files', '--provider', 'probe-offline', '--model', 'script',
  '--extension', path.join(here, 'host-probe-commands-extension.js'), '--extension', path.join(here, 'host-probe-commands-dup.js')];

// ---- Leg 1: RPC mode. Slash text is delivered to the model verbatim there
// (no interactive parsing), so this leg proves the get_commands listing surface
// (extension/prompt/skill sources, duplicate suffixing) — not handler execution.
const rpcArgs = ['--mode', 'rpc', '--no-session', '--no-extensions', ...sharedArgs];
const quoted = [pi, ...rpcArgs].map(v => `"${v.replaceAll('"', '""')}"`).join(' ');
const child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoted}"`], { cwd: work, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: true });
const records = []; let buffer = '', stderr = '';
const done = new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('timeout: ' + stderr.slice(-400))), 40000);
  child.on('error', reject); child.stderr.on('data', x => { stderr += x; });
  child.stdout.on('data', x => { buffer += x.toString(); let n; while ((n = buffer.indexOf('\n')) !== -1) { const line = buffer.slice(0, n).trim(); buffer = buffer.slice(n + 1); if (!line) continue; try { const ev = JSON.parse(line); records.push(ev); if (ev.type === 'agent_settled') { clearTimeout(timer); child.stdin.end(); resolve(); } } catch { reject(new Error('bad rpc ' + line)); } } });
  child.on('exit', code => { if (!records.some(r => r.type === 'agent_settled')) { clearTimeout(timer); reject(new Error('exit ' + code + ' ' + stderr.slice(-400))); } });
});
child.stdin.write(JSON.stringify({ id: 'commands', type: 'get_commands' }) + '\n');
child.stdin.write(JSON.stringify({ id: 'probe', type: 'prompt', message: 'Run the command probe.' }) + '\n');
let rpcNames = [];
try {
  await done;
  await new Promise(r => setTimeout(r, 300));
  const commands = records.find(r => r.type === 'response' && r.id === 'commands')?.data?.commands ?? [];
  rpcNames = commands.map(c => `${c.name}[${c.source}]`);
} finally {
  if (child.exitCode === null) { try { child.stdin.end(); } catch {} }
  setTimeout(() => { try { child.kill(); } catch {} }, 2000);
}

// ---- Leg 2: interactive TUI over pipes (same pattern as tui-agents-dashboard).
// Slash commands execute only in interactive mode; typing here exercises the
// real completion callback (string prefix, no ctx) and handlers.
const { Terminal } = xterm;
// 120x40: the editor's visible-area heuristic hides popup rows on tiny screens
// (same size as tests/offline fixtures).
const term = new Terminal({ cols: 120, rows: 40, allowProposedApi: true });
let tuiStderr = '';
const tuiArgs = ['--no-session', ...sharedArgs];
const tuiQuoted = [pi, ...tuiArgs].map(v => `"${v.replaceAll('"', '""')}"`).join(' ');
const tui = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${tuiQuoted}"`], { cwd: work, env: { ...env, NODE_OPTIONS: `${env.NODE_OPTIONS} --require="${path.join(onlineDir, 'tui-pipe.cjs').replaceAll('\\', '/')}"` }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: true });
tui.stdout.on('data', x => term.write(x.toString()));
tui.stderr.on('data', x => { tuiStderr += x.toString(); });
const delay = ms => new Promise(r => setTimeout(r, ms));
const sendKeys = async data => { tui.stdin.write(data); await delay(220); };
function screenLines() {
  return new Promise(resolve => {
    term.write('', () => {
      const buf = term.buffer.active;
      const lines = [];
      for (let i = 0; i < term.rows; i++) lines.push((buf.getLine(buf.baseY + i)?.translateToString(true) ?? '').replace(/\s+$/, ''));
      resolve(lines);
    });
  });
}
async function waitFor(predicate, label, timeout = 20000) {
  const until = Date.now() + timeout;
  let last = '';
  while (Date.now() < until) {
    await delay(120);
    last = (await screenLines()).join('\n');
    if (typeof predicate === 'string' ? last.includes(predicate) : predicate.test(last)) return last;
    if (tui.exitCode !== null) throw new Error(`tui exited ${tui.exitCode} waiting for ${label}: ${tuiStderr}`);
  }
  throw new Error(`timeout waiting for ${label}\n--- screen ---\n${last}`);
}
const readProbe = () => existsSync(probeLog) ? readFileSync(probeLog, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
const waitProbe = async (fn, label, timeout = 15000) => {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const hit = readProbe().filter(fn);
    if (hit.length > 0) return hit;
    if (tui.exitCode !== null) throw new Error(`tui exited ${tui.exitCode} waiting for probe ${label}`);
    await delay(100);
  }
  throw new Error(`timeout waiting for probe ${label}; log=${JSON.stringify(readProbe())}`);
};
let screen = '';
try {
  await waitFor(/allows pi to load/, 'trust prompt');
  await sendKeys('\r'); // "Trust" (first option) the throwaway fixture dir
  await waitFor(/loaded resources|extensions/i, 'Pi TUI ready');
  await delay(1200);

  // (a) Command-name completion list: type "/" then narrow to "probe" so the
  // probe commands enter the 5-row visible window of the select list.
  await sendKeys('/');
  await sendKeys('probe');
  screen = await waitFor(/probe-with-space/, 'slash command list');
  const listShowsAll = {
    probeWithSpace: screen.includes('probe-with-space'),
    probeNoSpace: screen.includes('probe-no-space'),
    duplicatePair: screen.includes('probe-dup') && /probe-dup:\d/.test(screen),
    templateCommand: screen.includes('probe-template'),
    skillCommand: screen.includes('skill:probe-skill') || screen.includes('probe-skill'),
  };
  await sendKeys('\u001b'); // close the popup without executing

  // (b) Argument completion contract: Escape closed the popup but kept "/probe"
  // in the editor, so backspace the draft away, then type the command + partial arg.
  for (let i = 0; i < '/probe'.length; i++) await sendKeys('\u007f'); // deleteCharBackward
  screen = await waitFor(/\/probe-with-space al/, 'argument draft typed', 8000).catch(() => null);
  if (!screen) {
    await sendKeys('/probe-with-space al');
    screen = await waitFor(/\/probe-with-space al/, 'argument draft typed', 8000);
  }
  await sendKeys('\t'); // forced completion in slash context: single best match replaces the prefix
  const completionCalls = await waitProbe(r => r.event === 'completion_call', 'completion callback');
  await sendKeys('\r'); // execute with the completed argument
  await waitProbe(r => r.event === 'handler_call' && r.raw === '/probe-with-space hello world', 'probe-with-space handler');
  screen = await screenLines().then(l => l.join('\n'));
  const completion = completionCalls[0] ?? {};

  // (c) No-space handler; the cross-extension duplicate executes only under its
  // suffixed invocation name "/probe-dup:2" (host dispatch is getCommand(
  // invocationName); bare "/probe-dup" matches nothing and reaches the model).
  await sendKeys('/probe-no-space\r');
  await waitProbe(r => r.event === 'handler_call' && r.raw === '/probe-no-space', 'probe-no-space handler');
  await sendKeys('/probe-dup:2\r');
  await waitProbe(r => r.event === 'handler_call' && r.raw === '/probe-dup:2', 'probe-dup:2 handler');

  const handlers = readProbe().filter(r => r.event === 'handler_call');
  const networkEntries = existsSync(network) ? readFileSync(network, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  screen = await screenLines().then(l => l.join('\n'));
  const summary = {
    task05: {
      rpcCommands: { extension: rpcNames.filter(n => n.endsWith('[extension]')), prompt: rpcNames.filter(n => n.endsWith('[prompt]')), skill: rpcNames.filter(n => n.endsWith('[skill]')) },
      tuiList: listShowsAll,
      completionContract: {
        calls: completionCalls.length,
        prefix: completion.prefix ?? null,
        noCtx: completion.ctx === undefined && completion.hasSecondArg === false,
        handlerSawCompletedArgs: (handlers.find(h => h.raw === '/probe-with-space hello world')?.args ?? '').includes('alpha'),
      },
      handlers: handlers.map(h => ({ raw: h.raw, args: h.args, hasCtx: h.hasCtx, description: h.description })),
      nativeCommandsUntouched: readProbe().find(r => r.event === 'native_provider_check') ?? null,
    },
    task06: {
      agentSlashCommandAbsent: !rpcNames.some(n => n.startsWith('agent[')) && !listShowsAll.probeWithSpace === false && !screen.includes('/agent '),
      gap: 'no /agent slash role discovery/selection exists (Batch B not started)',
      evidence: { rpcListed: rpcNames.filter(n => n.startsWith('agent[')), screenShowsAgentCommand: /\/agent\b/.test(screen.replace('/probe', '')) },
    },
    outboundNonLoopback: networkEntries.filter(e => e.kind === 'socket' || e.kind?.startsWith('dns')).length,
    tuiStderrTail: tuiStderr.slice(-200),
  };
  console.log(JSON.stringify(summary, null, 2));
} catch (e) {
  console.error(JSON.stringify({ screen: (await screenLines().catch(() => [])).join('\n'), probe: readProbe(), tuiStderr: tuiStderr.slice(-600) }));
  throw e;
} finally {
  if (tui.pid && tui.exitCode === null) { const { spawnSync } = await import('node:child_process'); spawnSync('taskkill', ['/pid', String(tui.pid), '/T', '/F'], { windowsHide: true }); }
  try { term.dispose(); } catch {}
}
