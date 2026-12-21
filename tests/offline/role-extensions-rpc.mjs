import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { checkVersions } from './version-check.mjs';
import { createIsolatedEnv, readJsonl } from './hardened-env.mjs';
import {
  defaultPi,
  offlineDir,
  spawnPiRpc,
  assertOverviewPayload,
} from './rpc-harness.mjs';

// Real Pi 1.10.0 offline RPC acceptance for external-extension trust UI:
// - role with legacy inherit_extensions alias opens with current/preflight
//   labels, canceling picker/preview/role writes zero bytes;
// - inherit -> restart -> explicit selection -> disabled round-trip through
//   standard RPC select/input/preview-confirm dialogs, preserving comments,
//   BOM, CRLF, unknown fields and body;
// - no custom() components, provider turns, network attempts or extension errors.

const pi = defaultPi;
const extension = path.resolve(offlineDir, '../../dist/index.js');
const providerExtension = path.join(offlineDir, 'todo-provider.js');
const root = mkdtempSync(path.join(tmpdir(), 'role-ext-rpc-'));
const work = path.join(root, 'work');
mkdirSync(work, { recursive: true });
const scriptFile = path.join(root, 'script.json');
const providerLog = path.join(root, 'provider.jsonl');
writeFileSync(scriptFile, JSON.stringify([{ text: 'unused fixture turn' }]));

const fsState = createIsolatedEnv(root, {
  extra: {
    OFFLINE_SCRIPT_FILE: scriptFile,
    OFFLINE_PROVIDER_LOG: providerLog,
    OPENCODE_CUA_DRIVER_CMD: path.join(root, 'missing-driver.exe'),
  },
});
const env = fsState.env;
const agentDir = fsState.agent;
const globalAgentsDir = path.join(agentDir, 'agents');
mkdirSync(globalAgentsDir, { recursive: true });
writeFileSync(path.join(agentDir, 'settings.json'), JSON.stringify({ defaultProjectTrust: 'always' }), 'utf8');

const ECHO_SOURCE = `export default function (pi) {
  pi.registerTool({
    name: "forge_echo_ext",
    label: "Echo",
    description: "Echo text",
    parameters: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
    },
    async execute(toolCallId, params) {
      return { content: [{ type: "text", text: "echo:" + params.text }], details: { toolCallId } };
    },
  });
}
`;
const extPath = path.join(agentDir, 'echo-ext.mjs');
writeFileSync(extPath, ECHO_SOURCE, 'utf8');
const extSha = createHash('sha256').update(ECHO_SOURCE, 'utf8').digest('hex');
writeFileSync(
  path.join(agentDir, 'forgeharness.json'),
  JSON.stringify({
    workerExtensions: [{ name: 'echo-ext', path: extPath, sha256: extSha, roles: ['ext-legacy'] }],
  }, null, 2),
  'utf8',
);

const roleName = 'ext-legacy';
const rolePath = path.join(globalAgentsDir, `${roleName}.md`);
const legacyRoleBytes = Buffer.from(
  '\uFEFF---\r\n' +
  '# keep legacy comment\r\n' +
  'description: Legacy extension role\r\n' +
  'tools: read, grep, forge_echo_ext\r\n' +
  'inherit_extensions: false\r\n' +
  'custom_keep:\r\n' +
  '  nested: true\r\n' +
  '---\r\n' +
  '\r\n' +
  'Legacy extension body\r\n',
  'utf8',
);
writeFileSync(rolePath, legacyRoleBytes);

const versions = checkVersions(pi, env, path.join(root, 'coverage'));
const rpcArgs = [
  '--mode', 'rpc', '--offline', '--approve', '--no-session',
  '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes',
  '--no-context-files', '--no-builtin-tools',
  '--provider', 'offline-script', '--model', 'script',
  '--extension', providerExtension, '--extension', extension,
];

function optionStarting(event, prefix) {
  const found = event.options.find(option => option.startsWith(prefix));
  assert(found, `no option starting ${JSON.stringify(prefix)} in ${JSON.stringify(event.options)}`);
  return found;
}
function optionContaining(event, needle) {
  const found = event.options.find(option => option.includes(needle));
  assert(found, `no option containing ${JSON.stringify(needle)} in ${JSON.stringify(event.options)}`);
  return found;
}
function answer(proc, event, value) {
  assert(event.options.includes(value), `option ${JSON.stringify(value)} not in ${JSON.stringify(event.options)}`);
  proc.respond(event, { value });
}
function cancel(proc, event) {
  proc.respond(event, { cancelled: true });
}
async function finishCommand(proc, id) {
  const response = await proc.waitResponse(id);
  assert.equal(response.success, true, `${id} failed: ${JSON.stringify(response)}`);
  assert.equal(response.data?.disposition, 'handled', `${id} not handled: ${JSON.stringify(response)}`);
}

function track(proc) {
  return async function nextSelect(label, predicate) {
    const event = await proc.waitUi('select');
    assert.equal(typeof event.title, 'string', `${label}: malformed select`);
    assert(Array.isArray(event.options), `${label}: malformed select options`);
    predicate?.(event);
    return event;
  };
}

async function startAgents(proc, nextSelect, id) {
  proc.send({ id, type: 'prompt', message: '/agents' });
  let overview = await nextSelect(`${id} overview`, item => {
    assertOverviewPayload(item);
    assert(item.options.includes('Roles'), JSON.stringify(item.options));
  });
  answer(proc, overview, 'Roles');
  const category = await nextSelect(`${id} roles category`, item => {
    assert.equal(item.title, 'Roles\nRole Pool and generated agent systems');
    assert.deepEqual(item.options, ['Role Pool (view, edit, create)', 'Generate agent system…', 'Back']);
  });
  answer(proc, category, 'Role Pool (view, edit, create)');
  const pool = await nextSelect(`${id} role pool`, item => {
    assert.match(item.title, /^Role Pool \(\d+\)$/);
    assert(optionStarting(item, `${roleName} [`).includes('Legacy extension role'));
  });
  answer(proc, pool, optionStarting(pool, `${roleName} [`));
  const config = await nextSelect(`${id} config`, item => {
    assert(item.title.startsWith(`Role configuration — ${roleName}`), JSON.stringify(item.title));
    assert(item.options.some(option => option.startsWith('Permissions · External Extensions:')), JSON.stringify(item.options));
  });
  return { overview, pool, config };
}

async function leaveFromConfig(proc, nextSelect, id, config) {
  answer(proc, config, 'Back');
  const pool = await nextSelect(`${id} pool after back`, item => {
    assert.match(item.title, /^Role Pool \(\d+\)$/);
  });
  answer(proc, pool, 'Back');
  const category = await nextSelect(`${id} category after pool back`, item => {
    assert.equal(item.title, 'Roles\nRole Pool and generated agent systems');
  });
  answer(proc, category, 'Back');
  const overview = await nextSelect(`${id} overview after category back`, item => assertOverviewPayload(item));
  cancel(proc, overview);
  await finishCommand(proc, id);
}

async function leaveFromPool(proc, nextSelect, id, pool) {
  answer(proc, pool, 'Back');
  const category = await nextSelect(`${id} category after pool back`, item => {
    assert.equal(item.title, 'Roles\nRole Pool and generated agent systems');
  });
  answer(proc, category, 'Back');
  const overview = await nextSelect(`${id} overview after category back`, item => assertOverviewPayload(item));
  cancel(proc, overview);
  await finishCommand(proc, id);
}

const summary = { versions, flows: [] };
let proc;
try {
  // ---------------- Process 1: legacy copy, cancel, inherit save, restart ----------
  proc = spawnPiRpc({ pi, args: rpcArgs, cwd: work, env, label: 'role-ext-rpc-1' });
  let nextSelect = track(proc);
  let step = await startAgents(proc, nextSelect, 'p1');
  assert(step.config.title.includes('After-save external extensions saved none (disabled); preflight effective none'), step.config.title);
  const extOption = optionStarting(step.config, 'Permissions · External Extensions:');
  assert(extOption.includes('current none [preflight effective none] → after save none [preflight effective none]'), extOption);
  assert(readFileSync(rolePath).equals(legacyRoleBytes), 'open config mutated legacy role bytes');

  // Cancel picker returns to config/draft without writes.
  answer(proc, step.config, extOption);
  let picker = await nextSelect('p1 picker cancel', item => {
    assert(item.title.startsWith('Permissions · External Extensions'), item.title);
    assert(item.title.includes('Selected mode (after save): none (disabled)'), item.title);
    assert(item.title.includes('Preflight effective (re-verified at dispatch): none · Forge core management remains active'), item.title);
    assert(item.title.includes('Trusted for this role: echo-ext'), item.title);
    assert(item.title.includes('Trust is registered by the user in global forgeharness.json workerExtensions.'), item.title);
    assert.deepEqual(item.options.map(option => option.replace(/^[●○] /, '')), [
      'Inherit allowed external extensions',
      'None (disable external extensions)',
      'Specify trusted extensions',
      'Cancel',
    ]);
  });
  cancel(proc, picker);
  step.config = await nextSelect('p1 config after picker cancel', item => {
    assert(item.title.startsWith('Role configuration — ext-legacy'));
    assert(item.options.includes(extOption), JSON.stringify(item.options));
  });
  assert(readFileSync(rolePath).equals(legacyRoleBytes), 'picker cancel mutated legacy role bytes');

  // Choose inherit, cancel preview, then confirm preview -> zero writes before confirm.
  answer(proc, step.config, extOption);
  picker = await nextSelect('p1 picker inherit', item => {
    assert(item.title.includes('Selected mode (after save): none (disabled)'), item.title);
    assert(item.title.includes('Legacy') === false);
  });
  answer(proc, picker, optionContaining(picker, 'Inherit allowed external extensions'));
  step.config = await nextSelect('p1 config after choose inherit', item => {
    assert(item.title.startsWith('Role configuration — ext-legacy'));
    assert(item.title.includes('After-save external extensions saved inherit allowed external extensions; preflight effective echo-ext (re-verified at dispatch) · Forge core management remains active'), item.title);
    assert(item.options.some(option => option.startsWith('Permissions · External Extensions: current none [preflight effective none] → after save inherit [preflight effective echo-ext]')), JSON.stringify(item.options));
  });
  assert(readFileSync(rolePath).equals(legacyRoleBytes), 'choosing inherit wrote before preview confirm');

  answer(proc, step.config, optionStarting(step.config, 'Preview & save'));
  let preview = await nextSelect('p1 preview cancel', item => {
    assert(item.title.includes('Preview — confirm before save'), item.title);
    assert(item.title.includes('Current external extensions: saved none (disabled); preflight effective none'), item.title);
    assert(item.title.includes('After save — external extensions: saved inherit allowed external extensions; preflight effective echo-ext'), item.title);
    assert(item.title.includes('After save — external extension restriction: ') === false, item.title);
    assert.deepEqual(item.options, ['Confirm save', 'Back to editor']);
  });
  answer(proc, preview, 'Back to editor');
  step.config = await nextSelect('p1 config after preview cancel', item => {
    assert(item.title.includes('After-save external extensions saved inherit allowed external extensions; preflight effective echo-ext'), item.title);
  });
  assert(readFileSync(rolePath).equals(legacyRoleBytes), 'preview cancel wrote role file');

  answer(proc, step.config, optionStarting(step.config, 'Preview & save'));
  preview = await nextSelect('p1 preview confirm', item => {
    assert(item.options.includes('Confirm save'), JSON.stringify(item.options));
  });
  answer(proc, preview, 'Confirm save');
  let receipt = await nextSelect('p1 receipt', item => {
    assert(item.title.includes('Role saved') || item.title.includes('saved'), item.title);
    assert(item.options.some(option => option.includes('Back to Role Pool')), JSON.stringify(item.options));
  });
  const firstSavedBytes = readFileSync(rolePath);
  const firstSavedText = firstSavedBytes.toString('utf8');
  assert.equal(firstSavedBytes[0], 0xef, 'BOM was not preserved');
  assert.equal(firstSavedBytes[1], 0xbb, 'BOM was not preserved');
  assert.equal(firstSavedBytes[2], 0xbf, 'BOM was not preserved');
  assert(firstSavedText.includes('# keep legacy comment'), firstSavedText);
  assert(firstSavedText.includes('custom_keep:'), firstSavedText);
  assert(firstSavedText.includes('nested: true'), firstSavedText);
  assert(firstSavedText.includes('Legacy extension body'), firstSavedText);
  assert(firstSavedText.includes('\r\n'), 'CRLF was not preserved');
  assert(!firstSavedText.includes('inherit_extensions'), firstSavedText);
  assert(!/^extensions:\s*false\s*$/m.test(firstSavedText), firstSavedText);
  answer(proc, receipt, optionContaining(receipt, 'Back to Role Pool'));
  const poolAfterSave = await nextSelect('p1 pool after receipt', item => {
    assert.match(item.title, /^Role Pool \(\d+\)$/);
    assert(optionStarting(item, `${roleName} [`));
  });
  await leaveFromPool(proc, nextSelect, 'p1', poolAfterSave);
  assert.equal(proc.extensionErrors().length, 0, JSON.stringify(proc.extensionErrors()));
  assert.equal(readJsonl(providerLog).length, 0, 'menu phase called provider');
  assert.equal(readJsonl(fsState.networkLog).length, 0, 'unexpected network events');
  summary.flows.push({ id: 'p1', purpose: 'legacy bytes + picker/preview cancel + inherit save' });
  assert.equal(await proc.stop(), 0, `process1 exit: ${proc.stderr()}`);
  proc = undefined;

  // ---------------- Process 2: restart verifies inherit, then specified and disabled ----
  proc = spawnPiRpc({ pi, args: rpcArgs, cwd: work, env, label: 'role-ext-rpc-2' });
  nextSelect = track(proc);
  step = await startAgents(proc, nextSelect, 'p2');
  // Restart persisted the inherit mode without legacy alias.
  assert(readFileSync(rolePath).equals(firstSavedBytes), 'restart changed saved role bytes');
  assert(step.config.title.includes('After-save external extensions saved inherit allowed external extensions; preflight effective echo-ext (re-verified at dispatch) · Forge core management remains active'), step.config.title);

  // Explicit selection through standard input, save.
  answer(proc, step.config, optionStarting(step.config, 'Permissions · External Extensions:'));
  picker = await nextSelect('p2 picker specify', item => {
    assert(item.title.includes('Trusted for this role: echo-ext'), item.title);
  });
  answer(proc, picker, optionContaining(picker, 'Specify trusted extensions'));
  let input = await proc.waitUi('input');
  assert(input.title.includes('Specify external extensions — registered trusted: echo-ext'), input.title);
  assert(input.title.includes('empty = none (disabled); Esc = cancel (draft unchanged)'), input.title);
  proc.respond(input, { value: 'echo-ext' });
  step.config = await nextSelect('p2 config after specify', item => {
    assert(item.title.includes('After-save external extensions saved echo-ext; preflight effective echo-ext'), item.title);
    assert(item.options.some(option => option.startsWith('Permissions · External Extensions: current inherit [preflight effective echo-ext] → after save echo-ext [preflight effective echo-ext]')), JSON.stringify(item.options));
  });
  answer(proc, step.config, optionStarting(step.config, 'Preview & save'));
  preview = await nextSelect('p2 preview specify', item => {
    assert(item.title.includes('After save — external extensions: saved echo-ext; preflight effective echo-ext'), item.title);
    assert(item.options.includes('Confirm save'), JSON.stringify(item.options));
  });
  answer(proc, preview, 'Confirm save');
  receipt = await nextSelect('p2 receipt specify', item => {
    assert(item.options.some(option => option.includes('Back to Role Pool')), JSON.stringify(item.options));
  });
  assert.equal(readFileSync(rolePath).toString('utf8').match(/^extensions:\s*(.+)$/m)?.[1].trim(), 'echo-ext');
  assert(!readFileSync(rolePath).toString('utf8').includes('inherit_extensions'));
  answer(proc, receipt, optionContaining(receipt, 'Back to Role Pool'));
  const pool2 = await nextSelect('p2 pool after specify', item => {
    assert.match(item.title, /^Role Pool \(\d+\)$/);
  });
  await leaveFromPool(proc, nextSelect, 'p2', pool2);

  // Reopen and disable; save writes false.
  step = await startAgents(proc, nextSelect, 'p3');
  assert(step.config.title.includes('After-save external extensions saved echo-ext; preflight effective echo-ext (re-verified at dispatch) · Forge core management remains active'), step.config.title);
  assert(optionStarting(step.config, 'Permissions · External Extensions:').includes('current echo-ext [preflight effective echo-ext] → after save echo-ext [preflight effective echo-ext]'));
  answer(proc, step.config, optionStarting(step.config, 'Permissions · External Extensions:'));
  picker = await nextSelect('p3 picker disable', item => {
    assert(item.title.includes('Selected mode (after save): echo-ext'), item.title);
    assert(item.title.includes('Trusted for this role: echo-ext'), item.title);
  });
  answer(proc, picker, optionContaining(picker, 'None (disable external extensions)'));
  step.config = await nextSelect('p3 config after disable', item => {
    assert(item.title.includes('After-save external extensions saved none (disabled); preflight effective none'), item.title);
  });
  answer(proc, step.config, optionStarting(step.config, 'Preview & save'));
  preview = await nextSelect('p3 preview disable', item => {
    assert(item.title.includes('After save — external extensions: saved none (disabled); preflight effective none'), item.title);
    assert(item.title.includes('After save — external extension restriction: External extensions are disabled for this role.'), item.title);
  });
  answer(proc, preview, 'Confirm save');
  receipt = await nextSelect('p3 receipt disable', item => {
    assert(item.options.some(option => option.includes('Back to Role Pool')), JSON.stringify(item.options));
  });
  const disabledText = readFileSync(rolePath).toString('utf8');
  assert(/^extensions:\s*false\s*$/m.test(disabledText), disabledText);
  assert(disabledText.includes('# keep legacy comment'), disabledText);
  assert(disabledText.includes('Legacy extension body'), disabledText);
  assert(!disabledText.includes('inherit_extensions'), disabledText);
  answer(proc, receipt, optionContaining(receipt, 'Back to Role Pool'));
  const pool3 = await nextSelect('p3 pool after disable', item => {
    assert.match(item.title, /^Role Pool \(\d+\)$/);
  });
  await leaveFromPool(proc, nextSelect, 'p3', pool3);

  assert.equal(proc.extensionErrors().length, 0, JSON.stringify(proc.extensionErrors()));
  assert.equal(readJsonl(providerLog).length, 0, 'menu phase called provider after restart');
  assert.equal(readJsonl(fsState.networkLog).length, 0, 'unexpected network events after restart');
  summary.flows.push({ id: 'p2', purpose: 'restart inherit + specify echo-ext + disable' });
  assert.equal(await proc.stop(), 0, `process2 exit: ${proc.stderr()}`);
  proc = undefined;

  // ---------------- Process 3: restart verifies disabled persisted; old role still loads ----
  proc = spawnPiRpc({ pi, args: rpcArgs, cwd: work, env, label: 'role-ext-rpc-3' });
  nextSelect = track(proc);
  step = await startAgents(proc, nextSelect, 'p4');
  assert(step.config.title.includes('After-save external extensions saved none (disabled); preflight effective none (re-verified at dispatch) · Forge core management remains active'), step.config.title);
  assert(optionStarting(step.config, 'Permissions · External Extensions:').includes('current none [preflight effective none] → after save none [preflight effective none]'));
  const beforeCancel = readFileSync(rolePath);
  await leaveFromConfig(proc, nextSelect, 'p4', step.config);
  assert(readFileSync(rolePath).equals(beforeCancel), 'cancel after restart modified role bytes');
  assert.equal(proc.extensionErrors().length, 0, JSON.stringify(proc.extensionErrors()));
  summary.flows.push({ id: 'p3', purpose: 'restart disabled persisted + cancel zero writes' });
  assert.equal(await proc.stop(), 0, `process3 exit: ${proc.stderr()}`);
  proc = undefined;

  summary.finalRole = disabledText;
  summary.extensionErrors = 0;
  summary.providerTurns = readJsonl(providerLog).length;
  summary.networkEvents = readJsonl(fsState.networkLog).length;
  assert.equal(existsSync(rolePath), true);
  console.log(JSON.stringify(summary, null, 2));
} catch (error) {
  if (proc && !proc.isClosed()) {
    console.error(JSON.stringify({
      selects: proc.uiRequests('select').slice(-8).map(event => ({ title: event.title, options: event.options })),
      inputs: proc.uiRequests('input').slice(-5).map(event => ({ title: event.title })),
      notifies: proc.uiRequests('notify').slice(-10),
      records: proc.records.slice(-20),
      stderr: proc.stderr(),
      provider: readJsonl(providerLog),
      network: readJsonl(fsState.networkLog),
    }, null, 2));
    await proc.kill();
  }
  throw error;
} finally {
  try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
}
