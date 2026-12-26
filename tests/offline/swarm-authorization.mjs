import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
// The workflow import chain crosses out of src/forge/ (forge/workflows/* →
// ../../agent-types.ts → ./context-mode-bridge.js), so relative .js → .ts
// resolution must cover any parent inside this repo's src tree, not just
// /src/forge/ parents. Bare specifiers and node builtins fall through.
registerHooks({ resolve(specifier, context, next) { if (specifier.startsWith('.') && specifier.endsWith('.js') && context.parentURL?.includes('/src/')) { const target = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL); if (existsSync(fileURLToPath(target))) return { url: target.href, shortCircuit: true }; } return next(specifier, context); }, load(url, context, next) { if (url.endsWith('.ts')) return { format: 'module', shortCircuit: true, source: stripTypeScriptTypes(readFileSync(fileURLToPath(url), 'utf8'), { mode: 'transform' }) }; return next(url, context); } });
const { registerWorkflows } = await import('../../src/forge/workflows/index.ts');
const { registerWorkflowCommands } = await import('../../src/forge/workflows/commands.ts');
const { mkdtempSync, rmSync } = await import('node:fs');
const { tmpdir } = await import('node:os');
const { join } = await import('node:path');
const isolatedAgentDir = mkdtempSync(join(tmpdir(), 'pi-forge-swarm-auth-'));
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = isolatedAgentDir;
process.on('exit', () => rmSync(isolatedAgentDir, { recursive: true, force: true }));
const task = { id: 'a', description: 'a', dependencies: [], claims: [{ path: 'a', mode: 'read' }], acceptance: ['proof'], wave: 1 };
const args = { object: 'x', objective: 'work', tasks: [task] };
function setup() { const tools = new Map(); const pi = { registerCommand() {}, registerTool(t) { tools.set(t.name, t); }, on() {} }; const workflows = registerWorkflows(pi); registerWorkflowCommands(pi, workflows); const ctx = { cwd: process.cwd(), hasUI: true, isProjectTrusted: () => true, sessionManager: { getSessionId: () => 's' }, ui: { confirm: async () => true } }; const call = (name, value = args) => tools.get(name).execute('id', value, undefined, undefined, ctx); return { workflows, ctx, call }; }
for (const mode of ['swarm', 'crew']) test(`${mode} validates before confirmation and rejection leaves no binding`, async () => { const f = setup(); let count = 0; f.ctx.ui.confirm = async (_title, message) => { count++; assert.match(message, /"objective": "work"/); assert.match(message, /"claims"/); return false; }; await assert.rejects(f.call(`${mode}_begin`, { ...args, tasks: [{ ...task, dependencies: ['a'] }] }), /dependency/); assert.equal(count, 0); await f.call(`${mode}_begin`); assert.equal(count, 1); assert.deepEqual(f.workflows.snapshot('s'), []); f.ctx.ui.confirm = async () => true; await f.call(`${mode}_begin`); assert.equal(f.workflows.getState('s', 'x').mode, mode); });
test('existing unauthorized goal is retained and still blocks dispatch', async () => { const f = setup(); await f.call('goal_write', { object: 'x', maxTurns: 10 }); await f.call('swarm_begin'); assert.ok(f.workflows.getState('s', 'x').goal); assert.deepEqual(f.workflows.dispatch('s', 'x'), []); });
test('concurrent creation during approval never overwrites binding', async () => { const f = setup(); f.ctx.ui.confirm = async () => { await f.call('goal_write', { object: 'x', maxTurns: 10 }); return true; }; await assert.rejects(f.call('swarm_begin'), /created during confirmation/); assert.equal(f.workflows.getState('s', 'x').mode, 'solo'); });
