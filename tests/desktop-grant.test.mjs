import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { REQUIRED_TOOLS } from '../dist/forge/desktop/session.js';
import { canonicalCandidates } from '../dist/forge/desktop/driver-resolve.js';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { registerDesktop } from '../dist/forge/desktop/index.js';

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
 const controller = registerDesktop(pi, { contract: contractFor(driver), resolveInput, lockPath: join(dir, 'lock.sqlite'), sessionDeps: { spawnTransport: () => fake }, now: () => now });
 try { await fn({ pi, fake, ctx: context(), controller, setNow: n => { now = n; } }); }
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
  assert.doesNotMatch(result.content[0].text, /"ok":false|denied|cancelled|authorization changed/i, `${action}: ${result.content[0].text}`);
 }
 return askLog.slice(start);
}

test('session authorization scopes drive the 9/4/7/0 dialog matrix with live status and audit', async () => fixture(async ({ pi, ctx, controller }) => {
 const asks = [];
 ctx.ui.confirm = async (title) => { asks.push(title); return true; };
 assert.equal((await statusOf(pi, ctx)).authorization.scope, 'none');
 let dialogs = await runSeven(pi, ctx, asks);
 assert.equal(dialogs.length, 9);
 assert.equal(dialogs.filter(t => /computer:read/.test(t)).length, 5);
 assert.equal(dialogs.filter(t => /computer:foreground/.test(t)).length, 2);
 assert.equal(dialogs.filter(t => /Desktop permission: computer$/.test(t)).length, 2);

 controller.applySessionGrant('session-a', 'read', process.cwd());
 assert.equal(controller.authorizationFor('session-a').scope, 'read');
 dialogs = await runSeven(pi, ctx, asks);
 assert.equal(dialogs.length, 4);
 assert.equal(dialogs.filter(t => /computer:read/.test(t)).length, 0);
 assert.equal(dialogs.filter(t => /Desktop permission: computer$/.test(t)).length, 2);

 controller.applySessionGrant('session-a', 'background-input', process.cwd());
 dialogs = await runSeven(pi, ctx, asks);
 assert.equal(dialogs.length, 7);
 assert.equal(dialogs.filter(t => /computer:read/.test(t)).length, 5);
 assert.equal(dialogs.filter(t => /computer:foreground/.test(t)).length, 2);
 assert.equal(dialogs.filter(t => /Desktop permission: computer$/.test(t)).length, 0);
 const midStatus = await statusOf(pi, ctx);
 assert.equal(midStatus.authorization.scope, 'background-input');
 assert.ok(midStatus.authorization.audit.some(e => e.source === 'session-grant' && e.permission === 'computer' && e.scope === 'background-input'));
 assert.ok(midStatus.authorization.audit.some(e => e.source === 'single-confirmation' && e.permission === 'computer:read'));

 controller.applySessionGrant('session-a', 'all', process.cwd());
 dialogs = await runSeven(pi, ctx, asks);
 assert.equal(dialogs.length, 0);
 const waivedResult = await invoke(pi, ctx, 'list_windows', {});
 assert.match(waivedResult.content[0].text, /Desktop authorization: session grant \(all\) waived computer:read/);
 const allStatus = await statusOf(pi, ctx);
 assert.equal(allStatus.authorization.scope, 'all');
 assert.ok(allStatus.authorization.audit.some(e => e.source === 'session-grant' && e.permission === 'computer:foreground' && e.outcome === 'allowed'));

 controller.applySessionGrant('session-a', null, process.cwd());
 assert.equal(controller.authorizationFor('session-a').scope, 'none');
 dialogs = await runSeven(pi, ctx, asks);
 assert.equal(dialogs.length, 9);
}));

test('authorization change invalidates pending confirmations and undelivered granted actions', async () => fixture(async ({ pi, fake, ctx, controller }) => {
 await invoke(pi, ctx, 'capture', { pid: 11, window_id: 22 });
 let release; const waiting = new Promise(r => { release = r; });
 ctx.ui.confirm = () => new Promise(r => { waiting.then(() => r(true)); });
 const pending = invoke(pi, ctx, 'click', { element_index: 1 });
 await new Promise(r => setTimeout(r, 10));
 controller.applySessionGrant('session-a', 'all', process.cwd());
 release();
 const invalidated = await pending;
 assert.match(invalidated.content[0].text, /authorization changed/i);
 assert.equal(fake.calls.filter(c => c.name === 'click').length, 0);

 controller.applySessionGrant('session-a', 'all', process.cwd());
 const write = fake.write.bind(fake);
 let releaseList; const listStarted = new Promise(r => { releaseList = r; });
 let paused = false;
 fake.write = line => {
  const msg = JSON.parse(line);
  if (!paused && msg.method === 'tools/call' && msg.params.name === 'list_windows') {
   paused = true;
   fake.calls.push({ name: 'list_windows', args: msg.params.arguments });
   releaseList();
   const respond = () => queueMicrotask(() => fake.line(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [], structuredContent: { windows: [{ pid: 11, window_id: 22, title: 'Fake' }] } } })));
   setTimeout(() => { controller.applySessionGrant('session-a', 'read', process.cwd()); respond(); }, 20);
   return;
  }
  write(line);
 };
 const grantedPending = invoke(pi, ctx, 'click', { element_index: 1 });
 await listStarted;
 const blocked = await grantedPending;
 assert.match(blocked.content[0].text, /approval expired|denied|cancelled|authorization changed|before dispatch/i);
 assert.equal(fake.calls.filter(c => c.name === 'click').length, 0);
}));

test('worker binding looks up the owning main session grant live, keeps role eligibility, and never copies scope', async () => fixture(async ({ pi, ctx, controller }) => {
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
 assert.deepEqual(asks, ['computer:read']);
 controller.applySessionGrant('session-a', 'all', process.cwd());
 asks.length = 0;
 const clicked = await exec('click', { element_index: 1 });
 assert.equal(asks.length, 0);
 assert.match(clicked.content[0].text, /Desktop authorization: session grant \(all\) waived computer/);
 const status = JSON.parse((await tools.computer_status.execute('id', {}, undefined, undefined, ctx)).content[0].text);
 assert.equal(status.authorization.scope, 'all');
 assert.ok(status.authorization.audit.some(e => e.requester.startsWith('worker:') && e.source === 'session-grant'));
 eligible = { ok: false, reason: 'role disabled by computer_use:false' };
 const denied = await exec('click', { element_index: 1 });
 assert.match(denied.content[0].text, /role disabled/);
 assert.equal(asks.length, 0);
 eligible = { ok: true };
 controller.applySessionGrant('session-a', null, process.cwd());
 await exec('click', { element_index: 1 });
 assert.deepEqual(asks, ['computer']);
}));

test('full session grant still enforces eligibility, dangerous input rules, trust loss, and session boundaries', async () => fixture(async ({ pi, fake, ctx, controller }) => {
 controller.applySessionGrant('session-a', 'all', process.cwd());
 let confirms = 0; ctx.ui.confirm = async () => { confirms++; return true; };
 const blocked = await invoke(pi, ctx, 'key', { keys: 'ctrl+alt+delete' });
 assert.match(blocked.content[0].text, /blocked|refus/i);
 assert.equal(confirms, 0); assert.equal(fake.calls.length, 0);

 const untrusted = context(); untrusted.sessionManager.getSessionId = () => 'session-a';
 untrusted.isProjectTrusted = () => false;
 const trustRejected = await invoke(pi, untrusted, 'list_windows', {});
 assert.match(trustRejected.content[0].text, /trusted project/i);
 assert.equal(confirms, 0);
 assert.equal(controller.authorizationFor('session-a').scope, 'none');

 controller.applySessionGrant('session-a', 'all', process.cwd());
 const other = context(); other.sessionManager.getSessionId = () => 'session-b';
 other.ui.confirm = async () => { confirms++; return true; };
 const crossSession = await invoke(pi, other, 'list_windows', {});
 assert.equal(confirms, 1);
 assert.doesNotMatch(crossSession.content[0].text, /Desktop authorization/);

 controller.applySessionGrant('session-a', 'all', process.cwd());
 assert.equal(controller.authorizationFor('session-a').scope, 'all');
 await pi.events.get('session_before_switch')({}, ctx);
 assert.equal(controller.authorizationFor('session-a').scope, 'none');
 confirms = 0;
 const nextSession = context(); nextSession.sessionManager.getSessionId = () => 'session-c';
 nextSession.ui.confirm = async () => { confirms++; return true; };
 const afterSwitch = await invoke(pi, nextSession, 'list_windows', {});
 assert.equal(confirms, 1);
 assert.doesNotMatch(afterSwitch.content[0].text, /Desktop authorization/);
}));

test('grant changes validate session, scope, root, closed and disabled state', async () => {
 const dir = mkdtempSync(join(tmpdir(), 'desktop-grant-'));
 const { driver, resolveInput } = trustedFixture(dir);
 const controller = registerDesktop(fakePi(), { contract: contractFor(driver), resolveInput, lockPath: join(dir, 'lock.sqlite') });
 try {
  assert.equal(controller.authorizationFor('session-a').scope, 'none');
  assert.throws(() => controller.applySessionGrant('', 'all', process.cwd()), /valid session/i);
  assert.throws(() => controller.applySessionGrant('session-a', 'invalid', process.cwd()), /unknown desktop authorization scope/i);
  assert.throws(() => controller.applySessionGrant('session-a', 'all', undefined), /trusted project root/i);
  const view = controller.applySessionGrant('session-a', 'read', process.cwd());
  assert.equal(view.scope, 'read');
  assert.match(view.commands.revoke, /\/forge computer-use revoke/);
  await controller.shutdown();
  assert.throws(() => controller.applySessionGrant('session-a', 'all', process.cwd()), /closed/i);
  assert.equal(controller.authorizationFor('session-a').scope, 'none');
 } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }); }
 const previous = process.env.PI_FORGE_DESKTOP_ENABLED;
 try {
  process.env.PI_FORGE_DESKTOP_ENABLED = '0';
  const disabled = registerDesktop(fakePi(), { contract: contractFor(driver), resolveInput, lockPath: join(dir, 'disabled.sqlite') });
  assert.throws(() => disabled.applySessionGrant('session-a', 'all', process.cwd()), /disabled by PI_FORGE_DESKTOP_ENABLED=0/);
  await disabled.shutdown();
 } finally {
  if (previous === undefined) delete process.env.PI_FORGE_DESKTOP_ENABLED;
  else process.env.PI_FORGE_DESKTOP_ENABLED = previous;
 }
});
