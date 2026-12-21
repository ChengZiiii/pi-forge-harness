import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { REQUIRED_TOOLS } from '../dist/forge/desktop/session.js';
import { canonicalCandidates } from '../dist/forge/desktop/driver-resolve.js';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { registerDesktop } from '../dist/forge/desktop/index.js';
import { loadSettings, saveGlobalSetting } from '../dist/settings.js';
import { isComputerUseEnabled, setComputerUseEnabled } from '../dist/agent-registry.js';

function fakePi() { const tools = new Map(), events = new Map(); return { tools, events, registerTool(t) { tools.set(t.name, t); }, on(e, f) { events.set(e, f); return () => {}; } }; }
function context() { return { hasUI: true, isProjectTrusted: () => true, sessionManager: { getSessionId: () => 'session-a' }, cwd: process.cwd(), ui: { confirm: async () => true } }; }
function trustedFixture(root) {
 const localAppData = join(root, 'local'), home = join(root, 'home');
 const driver = canonicalCandidates(process.platform, home, localAppData)[0];
 mkdirSync(dirname(driver), { recursive: true }); writeFileSync(driver, 'fake-driver');
 const resolveInput = { env: {}, platform: process.platform, home, localAppData, cwd: process.cwd(), whichAll: () => [] };
 return { driver, resolveInput };
}
function contractFor(driver) { return { ready: true, resolved: driver, version: '0.28.2', reason: '', mcpInvocation: { command: driver, args: [] } }; }

class FakeDriver {
 calls = [];
 onLine(cb) { this.line = cb; }
 onExit(cb) { this.exit = cb; }
 kill() { this.exit?.(0); }
 write(line) {
  const msg = JSON.parse(line); if (msg.id === undefined) return;
  let result;
  if (msg.method === 'initialize') result = { serverInfo: { name: 'fake', version: '0.28.2' } };
  else if (msg.method === 'tools/list') result = { tools: REQUIRED_TOOLS.concat(['verify_state', 'zoom']).map(name => ({ name, inputSchema: { type: 'object', properties: { session: { type: 'string' } } } })) };
  else if (msg.method === 'tools/call') {
   const { name, arguments: args } = msg.params; this.calls.push({ name, args });
   let structuredContent = {}; let content = [{ type: 'text', text: 'ok' }];
   if (name === 'list_windows') structuredContent = { windows: [{ pid: 11, window_id: 22, title: 'Fake' }] };
   if (name === 'get_window_state') { structuredContent = { snapshot_id: 'snap', elements: [{ element_index: 1, element_token: 'token', label: 'button' }], screenshot_width: 100, screenshot_height: 100, window_bounds: { w: 200, h: 200 } }; content = [{ type: 'image', data: 'YWJj', mimeType: 'image/png' }]; }
   if (['click', 'double_click', 'right_click', 'drag', 'scroll', 'type_text', 'press_key', 'set_value', 'invoke_menu', 'launch_app', 'bring_to_front'].includes(name)) structuredContent = { ok: true, verified: true, effect: 'changed', pid: 11 };
   result = { content, structuredContent };
  }
  queueMicrotask(() => this.line(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })));
 }
}
async function fixture(fn) {
 const dir = mkdtempSync(join(tmpdir(), 'desktop-grant-fake-')), pi = fakePi(), fake = new FakeDriver();
 const { driver, resolveInput } = trustedFixture(dir);
 let now = 0;
 let enabled = true;
 const controller = registerDesktop(pi, {
  contract: contractFor(driver), resolveInput, lockPath: join(dir, 'lock.sqlite'),
  sessionDeps: { spawnTransport: () => fake }, now: () => now, isEnabled: () => enabled,
 });
 try { await fn({ pi, fake, ctx: context(), controller, setNow: n => { now = n; }, setEnabled: v => { enabled = v; } }); }
 finally { await pi.events.get('session_shutdown')({}); rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }); }
}
const invoke = (pi, ctx, action, extra = {}, signal) => pi.tools.get('computer').execute(crypto.randomUUID(), { action, ...extra }, signal, undefined, ctx);
const statusOf = async (pi, ctx) => JSON.parse((await pi.tools.get('computer_status').execute('id', {}, undefined, undefined, ctx)).content[0].text);

const SEVEN = [
 ['list_windows', {}],
 ['capture', { pid: 11, window_id: 22, mode: 'ax' }],
 ['capture', { pid: 11, window_id: 22, mode: 'vision' }],
 ['zoom', { x: 0, y: 0, w: 20, h: 20 }],
 ['type', { text: 'abc', delivery_mode: 'foreground' }],
 ['key', { keys: 'enter', delivery_mode: 'foreground' }],
 ['capture', { pid: 11, window_id: 22, mode: 'ax' }],
];
async function runSeven(pi, ctx, askLog) {
 const start = askLog.length;
 for (const [action, args] of SEVEN) {
  const result = await invoke(pi, ctx, action, args);
  assert.doesNotMatch(result.content[0].text, /"ok":false|denied|cancelled/i, `${action}: ${result.content[0].text}`);
 }
 return askLog.slice(start);
}

test('enabled setting allows all seven actions with zero dialogs and status exposes the switch', async () => fixture(async ({ pi, ctx, controller, setEnabled }) => {
 const asks = [];
 ctx.ui.confirm = async (title) => { asks.push(title); return true; };
 const dialogs = await runSeven(pi, ctx, asks);
 assert.equal(dialogs.length, 0);
 const status = await statusOf(pi, ctx);
 assert.equal(status.settingEnabled, true);
 assert.equal(status.enabled, true);
 assert.equal(controller.status().settingEnabled, true);

 setEnabled(false);
 const disabled = await invoke(pi, ctx, 'list_windows', {});
 assert.match(disabled.content[0].text, /disabled in settings/i);
 const offStatus = await statusOf(pi, ctx);
 assert.equal(offStatus.settingEnabled, false);
 assert.equal(offStatus.enabled, false);
 assert.match(offStatus.problem, /disabled in settings/i);
 assert.equal(asks.length, 0);
}));

test('worker binding works without dialogs and respects role eligibility and the setting', async () => fixture(async ({ pi, ctx, controller, setEnabled }) => {
 let eligible = { ok: true };
 const asks = [];
 const binding = {
  kind: 'worker', mainSessionId: 'session-a', driverSessionId: 'worker:session-a:w1:test',
  root: process.cwd(), label: 'worker test #w1',
  checkEligible: () => eligible,
  confirm: async request => { asks.push(request.permission); return true; },
 };
 const tools = controller.createToolsForBinding(binding);
 const exec = (action, args = {}) => tools.computer.execute('id', { action, ...args }, undefined, undefined, ctx);
 await exec('capture', { pid: 11, window_id: 22 });
 await exec('click', { element_index: 1 });
 assert.deepEqual(asks, []);

 eligible = { ok: false, reason: 'role disabled by computer_use:false' };
 const denied = await exec('click', { element_index: 1 });
 assert.match(denied.content[0].text, /role disabled/);
 assert.equal(asks.length, 0);

 eligible = { ok: true };
 setEnabled(false);
 const off = await exec('list_windows', {});
 assert.match(off.content[0].text, /disabled in settings/i);
 assert.equal(asks.length, 0);
}));

test('enabled mode works without project trust or UI and still enforces dangerous input and session boundaries', async () => fixture(async ({ pi, fake, ctx }) => {
 let confirms = 0; ctx.ui.confirm = async () => { confirms++; return true; };
 const blocked = await invoke(pi, ctx, 'key', { keys: 'ctrl+alt+delete' });
 assert.match(blocked.content[0].text, /blocked|refus/i);
 assert.equal(confirms, 0); assert.equal(fake.calls.length, 0);

 const untrustedNoUi = context();
 untrustedNoUi.sessionManager.getSessionId = () => 'session-a';
 untrustedNoUi.isProjectTrusted = () => false;
 untrustedNoUi.hasUI = false;
 untrustedNoUi.ui = {};
 const allowed = await invoke(pi, untrustedNoUi, 'list_windows', {});
 assert.equal(JSON.parse(allowed.content[0].text).ok, true, allowed.content[0].text);
 assert.equal(confirms, 0);

 let sessionCalls = 0;
 const changed = context(); changed.sessionManager.getSessionId = () => (++sessionCalls === 1 ? 'session-a' : 'session-b');
 const sessionChanged = await invoke(pi, changed, 'list_windows', {});
 assert.match(sessionChanged.content[0].text, /session changed/i);
 assert.equal(confirms, 0);
}));

test('global computerUse setting persists to the global settings file and cannot be overridden by a project file', () => {
 const dir = mkdtempSync(join(tmpdir(), 'desktop-settings-'));
 const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
 const previous = isComputerUseEnabled();
 try {
  const agentDir = join(dir, 'agent');
  const project = join(dir, 'project');
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(join(project, '.pi'), { recursive: true });
  process.env.PI_CODING_AGENT_DIR = agentDir;
  saveGlobalSetting('computerUse', true);
  const globalRaw = JSON.parse(readFileSync(join(agentDir, 'forgeharness.json'), 'utf8'));
  assert.equal(globalRaw.computerUse, true);

  writeFileSync(join(project, '.pi', 'forgeharness.json'), JSON.stringify({ computerUse: false }));
  assert.equal(loadSettings(project, { projectTrusted: true }).computerUse, true);

  saveGlobalSetting('computerUse', false);
  assert.equal(loadSettings(project, { projectTrusted: true }).computerUse, false);
  assert.equal(JSON.parse(readFileSync(join(agentDir, 'forgeharness.json'), 'utf8')).computerUse, false);
 } finally {
  setComputerUseEnabled(previous);
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
 }
});
