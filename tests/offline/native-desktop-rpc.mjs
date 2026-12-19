import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { checkVersions } from './version-check.mjs';
import { createIsolatedEnv, readJsonl, countProviderRequests, assertZeroRealTokens } from './hardened-env.mjs';
import { defaultPi, offlineDir, spawnPiRpc } from './rpc-harness.mjs';

// Real Pi 1.10.0 RPC offline fixture for the native desktop tools:
// - default tool declarations + Skill discovery/expansion through `/skill:computer-use`
// - inert status and dangerous-key rejection before preparation/dialog/lock
// - driver path confirmation + per-request-id read permission dialogs, each denial
//   prevents MCP dispatch; disabled / explicitly excluded tools stay unavailable
// Zero real model traffic; all provider turns come from the scripted extension.

const pi = defaultPi;
const extension = path.resolve(offlineDir, '../../dist/index.js');
const providerExtension = path.join(offlineDir, 'native-desktop-provider.js');
const driver = path.join(process.env.LOCALAPPDATA, 'Programs', 'Cua', 'cua-driver', 'bin', 'cua-driver.exe');
assert(existsSync(driver), `cua-driver baseline missing: ${driver}`);
const root = mkdtempSync(path.join(offlineDir, '.native-desktop-'));
const summary = { runs: {}, versions: {} };

function log(file) { try { return readFileSync(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return ''; throw error; } }
function textOf(event) {
  const content = event.result?.content;
  if (Array.isArray(content)) return content.map(part => part.text ?? '').join('\n') || JSON.stringify(event.result ?? '');
  return JSON.stringify(event.result ?? '');
}

function makeRunEnv(name, { trusted = true, extra = {} } = {}) {
  const runRoot = path.join(root, name);
  const work = path.join(runRoot, 'work');
  mkdirSync(work, { recursive: true });
  const scriptFile = path.join(runRoot, 'script.json');
  const providerLog = path.join(runRoot, 'provider.jsonl');
  const fsState = createIsolatedEnv(runRoot, {
    extra: {
      OFFLINE_SCRIPT_FILE: scriptFile,
      OFFLINE_TURN_FILE: path.join(runRoot, 'turn.txt'),
      OFFLINE_PROVIDER_LOG: providerLog,
      ...extra,
    },
  });
  writeFileSync(path.join(fsState.agent, 'settings.json'), JSON.stringify({ defaultProjectTrust: trusted ? 'always' : 'never' }));
  return { runRoot, work, scriptFile, providerLog, env: fsState.env, fsState };
}

function standardArgs(extraArgs = []) {
  return [
    '--mode', 'rpc', '--offline', '--approve', '--no-extensions', '--no-mcp',
    '--no-prompt-templates', '--no-themes', '--no-context-files',
    '--provider', 'offline-script', '--model', 'script',
    '--extension', providerExtension, '--extension', extension, ...extraArgs,
  ];
}

async function prompt(proc, id, message) {
  const start = proc.records.length;
  proc.send({ id, type: 'prompt', message });
  const response = await proc.waitRecordFrom(start, e => e.type === 'response' && e.id === id, `response ${id}`);
  assert.equal(response.success, true, `${id}: ${JSON.stringify(response)}`);
  await proc.waitRecordFrom(start, e => e.type === 'agent_settled', `settled ${id}`);
  return proc.records.slice(start);
}

function assertNoRemovedCommands(records) {
  for (const event of records.filter(e => e.type === 'message_end' && e.message?.role === 'assistant')) {
    assert.equal(event.message.provider, 'offline-script');
  }
}

try {
  const versions = checkVersions(pi, createIsolatedEnv(path.join(root, 'versions')).env, path.join(root, 'coverage'));
  summary.versions = versions;

  // ---- Run 1: default tools + Skill + inert status + dangerous block + denied reads ----
  const main = makeRunEnv('main');
  writeFileSync(main.scriptFile, JSON.stringify([
    { text: 'skill accepted' },
    { calls: [{ id: 'status-1', name: 'computer_status', args: {} }] },
    { text: 'status complete' },
    { calls: [{ id: 'danger-1', name: 'computer', args: { action: 'key', keys: 'ctrl+alt+delete' } }] },
    { text: 'danger complete' },
    { calls: [{ id: 'deny-1', name: 'computer', args: { action: 'list_windows' } }] },
    { calls: [{ id: 'deny-2', name: 'computer', args: { action: 'capture', pid: 1 } }] },
    { text: 'denied reads complete' },
  ]));
  const mainConfirms = [];
  const mainProc = spawnPiRpc({
    pi,
    args: standardArgs(['--session-id', 'native-main']),
    cwd: main.work,
    env: { ...main.env, OPENCODE_CUA_DRIVER_CMD: driver },
    label: 'native-main',
    onEvent(event) {
      if (event.type !== 'extension_ui_request' || event.method !== 'confirm') return;
      mainConfirms.push({ id: event.id, title: event.title, message: event.message });
      if (String(event.title).includes('Use desktop driver from a non-standard location?')) mainProc.respond(event, { confirmed: true });
      else if (String(event.title).startsWith('Desktop permission:')) mainProc.respond(event, { confirmed: false });
      else mainProc.respond(event, { confirmed: false });
    },
  });
  try {
    const start = mainProc.records.length;
    mainProc.send({ id: 'commands', type: 'get_commands' });
    const commandsResp = await mainProc.waitRecordFrom(start, e => e.type === 'response' && e.id === 'commands', 'get_commands');
    assert.equal(commandsResp.success, true);
    const commandNames = commandsResp.data.commands.map(command => command.name);
    assert(!commandNames.includes('forge-desktop') && !commandNames.includes('swarm-accept'), `removed commands: ${JSON.stringify(commandNames)}`);
    assert(commandNames.includes('skill:computer-use'), `computer-use skill not discovered: ${JSON.stringify(commandNames.filter(n => n.startsWith('skill:')))}`);
    assert.equal(commandNames.includes('computer_status'), false, 'tool names must not appear as commands');

    const lockPath = path.join(main.env.USERPROFILE, '.pi', 'forge', 'v1', 'desktop.sqlite');
    assert.equal(existsSync(lockPath), false, 'lock must not exist before any qualified request');

    await prompt(mainProc, 'skill', '/skill:computer-use Keep the session safe.');
    const skillProvider = readJsonl(main.providerLog).at(-1);
    assert.equal(skillProvider.skillExpanded, true, `computer-use skill was not expanded: ${JSON.stringify(skillProvider)}`);
    assert.match(skillProvider.userPreview, /computer_status|computer/i);
    assert.equal(existsSync(lockPath), false, 'skill load must not touch desktop lock');

    await prompt(mainProc, 'status', 'Run the status fixture.');
    const statusEvents = mainProc.records.filter(e => e.type === 'tool_execution_end' && e.toolName === 'computer_status');
    assert.equal(statusEvents.length, 1);
    const statusText = textOf(statusEvents[0]);
    assert.match(statusText, /"state":\s*"idle"/);
    assert.match(statusText, /"probed":\s*false/);
    assert.match(statusText, /prepared on the first qualified computer request/i);
    assert.equal(mainConfirms.length, 0, 'status must not ask for confirmation');
    assert.equal(existsSync(lockPath), false, 'status must not create the desktop lock');

    await prompt(mainProc, 'danger', 'Run the dangerous fixture.');
    const dangerEvents = mainProc.records.filter(e => e.type === 'tool_execution_end' && e.toolName === 'computer');
    assert.equal(dangerEvents.length, 1);
    assert.match(textOf(dangerEvents[0]), /blocked key combo/i);
    assert.match(textOf(dangerEvents[0]), /"ok":\s*false/);
    assert.equal(mainConfirms.length, 0, 'dangerous key must be blocked before any dialog');
    assert.equal(existsSync(lockPath), false, 'dangerous key must be blocked before lock creation');

    await prompt(mainProc, 'deny', 'Run the denied read fixture.');
    const computerEvents = mainProc.records.filter(e => e.type === 'tool_execution_end' && e.toolName === 'computer');
    assert.equal(computerEvents.length, 3);
    assert.match(textOf(computerEvents[1]), /"action":"list_windows"/);
    assert.match(textOf(computerEvents[1]), /denied/i);
    assert.match(textOf(computerEvents[2]), /"action":"capture"/);
    assert.match(textOf(computerEvents[2]), /denied/i);
    assert.equal(mainConfirms.length, 3, `expected path + two permission dialogs: ${JSON.stringify(mainConfirms.map(c => c.title))}`);
    assert.equal(new Set(mainConfirms.map(c => c.id)).size, 3, 'every confirmation must carry a unique request id');
    for (const confirm of mainConfirms) assert(typeof confirm.id === 'string' && confirm.id.length > 0);
    assert.equal(mainConfirms.filter(c => c.title === 'Use desktop driver from a non-standard location?').length, 1);
    const permissionConfirms = mainConfirms.filter(c => String(c.title).startsWith('Desktop permission:'));
    assert.deepEqual(permissionConfirms.map(c => c.title), ['Desktop permission: computer:read', 'Desktop permission: computer:read']);
    assert.equal(permissionConfirms.filter(c => /list_windows/.test(c.message) && /Scope: this single action only/.test(c.message)).length, 1);
    assert.equal(permissionConfirms.filter(c => /capture/.test(c.message) && /Target:.*pid=1/.test(c.message)).length, 1);
    assert(mainConfirms.every(c => typeof c.message === 'string' && !/forge desktop smoke/i.test(c.message)));

    const providerRows = readJsonl(main.providerLog);
    const firstTools = providerRows[0].tools;
    for (const tool of ['computer', 'computer_status', 'grep', 'find']) assert(firstTools.includes(tool), `default tool missing ${tool}: ${JSON.stringify(firstTools)}`);
    assert.equal(countProviderRequests(main.providerLog), 8);
    assertZeroRealTokens(mainProc.records.filter(e => e.type === 'message_end' && e.message?.role === 'assistant').map(e => e.message));
    assertNoRemovedCommands(mainProc.records);
    assert.equal(mainProc.extensionErrors().length, 0, JSON.stringify(mainProc.extensionErrors()));
    const exitCode = await mainProc.stop();
    assert.equal(exitCode, 0, `main exit ${exitCode}: ${mainProc.stderr()}`);
    assert.deepEqual(readJsonl(main.fsState.networkLog), [], 'main run must not attempt outbound network');
    summary.runs.main = {
      exitCode,
      tools: firstTools,
      skillExpanded: true,
      statusState: 'idle',
      statusProbed: false,
      dangerousBlocked: true,
      confirms: mainConfirms.map(c => ({ idLength: c.id.length, title: c.title })),
      deniedReads: 2,
      providerTurns: countProviderRequests(main.providerLog),
      lockBeforeQualified: false,
    };
  } catch (error) {
    await mainProc.kill().catch(() => {});
    throw error;
  }

  // ---- Run 2: PI_FORGE_DESKTOP_ENABLED=0 hides computer but keeps status diagnosis ----
  const disabled = makeRunEnv('disabled', { extra: { PI_FORGE_DESKTOP_ENABLED: '0' } });
  writeFileSync(disabled.scriptFile, JSON.stringify([
    { calls: [{ id: 'disabled-status', name: 'computer_status', args: {} }] },
    { text: 'disabled status complete' },
    { calls: [{ id: 'disabled-computer', name: 'computer', args: { action: 'list_windows' } }] },
    { text: 'disabled computer complete' },
  ]));
  const disabledConfirms = [];
  const disabledProc = spawnPiRpc({
    pi,
    args: standardArgs(['--session-id', 'native-disabled']),
    cwd: disabled.work,
    env: { ...disabled.env, OPENCODE_CUA_DRIVER_CMD: path.join(disabled.runRoot, 'missing-driver.exe') },
    label: 'native-disabled',
    onEvent(event) { if (event.type === 'extension_ui_request' && event.method === 'confirm') { disabledConfirms.push(event.title); disabledProc.respond(event, { confirmed: false }); } },
  });
  try {
    await prompt(disabledProc, 'disabled-status', 'Run disabled status.');
    const statusCall = disabledProc.records.find(e => e.type === 'tool_execution_end' && e.toolName === 'computer_status');
    assert(statusCall, 'computer_status must remain available when desktop is disabled');
    assert.match(textOf(statusCall), /"state":\s*"disabled"/);
    assert.match(textOf(statusCall), /"probed":\s*false/);
    assert.match(textOf(statusCall), /PI_FORGE_DESKTOP_ENABLED=0/);
    await prompt(disabledProc, 'disabled-computer', 'Run disabled computer.');
    const computerCall = disabledProc.records.find(e => e.type === 'tool_execution_end' && e.toolName === 'computer');
    assert(computerCall && computerCall.isError === true, 'computer call must fail when PI_FORGE_DESKTOP_ENABLED=0');
    assert.match(textOf(computerCall), /Tool computer not found/i);
    assert.equal(disabledConfirms.length, 0, 'disabled run must not prompt');
    const tools = readJsonl(disabled.providerLog)[0].tools;
    assert(tools.includes('computer_status'), 'status missing from tool declarations');
    assert(!tools.includes('computer'), `computer must be absent from default tools: ${JSON.stringify(tools)}`);
    assert.equal(disabledProc.extensionErrors().length, 0, JSON.stringify(disabledProc.extensionErrors()));
    const exitCode = await disabledProc.stop();
    assert.equal(exitCode, 0, `disabled exit ${exitCode}: ${disabledProc.stderr()}`);
    assert.deepEqual(readJsonl(disabled.fsState.networkLog), []);
    summary.runs.disabled = { exitCode, tools, statusState: 'disabled', statusProbed: false, computerRegistered: false, confirms: 0 };
  } catch (error) {
    await disabledProc.kill().catch(() => {});
    throw error;
  }

  // ---- Run 3: explicit --tools exclusion is not overridden and status stays inert ----
  const excluded = makeRunEnv('excluded', { extra: { OPENCODE_CUA_DRIVER_CMD: path.join(root, 'missing-driver.exe') } });
  writeFileSync(excluded.scriptFile, JSON.stringify([
    { calls: [{ id: 'excluded-status', name: 'computer_status', args: {} }] },
    { text: 'excluded status complete' },
  ]));
  const excludedProc = spawnPiRpc({
    pi,
    args: standardArgs(['--session-id', 'native-excluded', '--tools', 'computer_status,read']),
    cwd: excluded.work,
    env: excluded.env,
    label: 'native-excluded',
  });
  try {
    await prompt(excludedProc, 'excluded-status', 'Run excluded status.');
    const statusCall = excludedProc.records.find(e => e.type === 'tool_execution_end' && e.toolName === 'computer_status');
    assert(statusCall, 'explicitly allowed status tool must remain available');
    assert.match(textOf(statusCall), /"probed":\s*false/);
    const tools = readJsonl(excluded.providerLog)[0].tools;
    assert(tools.includes('computer_status'));
    assert(!tools.includes('computer'), `explicit exclusion must not be overridden: ${JSON.stringify(tools)}`);
    assert.equal(excludedProc.extensionErrors().length, 0, JSON.stringify(excludedProc.extensionErrors()));
    const exitCode = await excludedProc.stop();
    assert.equal(exitCode, 0, `excluded exit ${exitCode}: ${excludedProc.stderr()}`);
    assert.deepEqual(readJsonl(excluded.fsState.networkLog), []);
    summary.runs.excluded = { exitCode, tools, statusProbed: false, computerRegistered: false };
  } catch (error) {
    await excludedProc.kill().catch(() => {});
    throw error;
  }

  console.log(JSON.stringify({ versions: summary.versions, entry: extension, ...summary, realInference: 0, outboundAttempts: 0 }, null, 2));
} catch (error) {
  console.error(JSON.stringify({ error: String(error?.stack || error) }, null, 2));
  process.exitCode = 1;
} finally {
  try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
}
