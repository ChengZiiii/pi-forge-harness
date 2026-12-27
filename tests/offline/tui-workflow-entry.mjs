import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import xterm from '@xterm/headless';
import { createIsolatedEnv, readJsonl } from './hardened-env.mjs';
import { defaultPi, until } from './rpc-harness.mjs';
import { checkExecutedSdk, checkVersions } from './version-check.mjs';

// Real Pi 1.10.0 interactive host, actual TUI keystrokes, exact xterm-visible
// viewport lines. Run after the parent has built the exact candidate dist.
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
const extension = path.join(repo, 'dist/index.js');
const providerExtension = path.join(here, 'tui-workflow-entry-provider.mjs');
const neighboursExtension = path.join(here, 'widget-neighbours.mjs');
const pi = defaultPi;
const sessionViews = process.env.PI_FORGE_SESSION_VIEWS === '1';
const planGoal = process.env.PI_FORGE_PLAN_GOAL_ENTRY === '1';
const evidenceDir = planGoal ? path.join(repo, 'archive/2026-12-27-forge-review/unify-plan-goal-command-entry')
  : sessionViews ? path.join(repo, 'archive/2026-12-27-forge-review/align-workflow-session-and-project-views')
  : path.join(repo, 'archive', '2026-12-26-workflow-entry');
const evidencePrefix = 'tui-';
const requested = process.argv.slice(2);
const allowed = new Set(['zh-wide', 'zh-narrow', 'en-wide', 'en-narrow', 'completion-cancel', 'completion-accept', 'plain-message', 'en-long-list']);
if (planGoal) { allowed.add('plan-draft'); allowed.add('goal-draft'); }
assert(requested.every(value => value.startsWith('--scenario=') && allowed.has(value.slice(11))), `choose ${[...allowed].map(name => `--scenario=${name}`).join('|')}`);
const scenarios = requested.length ? requested.map(value => value.slice(11)) : [...allowed];

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const evidence = [];
const widthOf = value => {
  let width = 0;
  for (const ch of Array.from(value)) {
    const cp = ch.codePointAt(0) ?? 0;
    const wide = (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe10 && cp <= 0xfe6f) || (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x1f300 && cp <= 0x1f64f) || (cp >= 0x1f900 && cp <= 0x1f9ff) || (cp >= 0x20000 && cp <= 0x3fffd);
    width += wide ? 2 : 1;
  }
  return width;
};
const clean = value => value.replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, '').replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\u001b[@-_]/g, '');

async function runScenario(name) {
  const cols = name === 'zh-narrow' || name === 'en-narrow' || name === 'en-long-list' ? 48 : 80;
  const rows = 24;
  const root = mkdtempSync(path.join(here, '.tui-workflow-entry-'));
  const work = path.join(root, 'work');
  const agent = path.join(root, 'agent');
  const coverage = path.join(root, 'coverage-check');
  const providerLog = path.join(root, 'provider.jsonl');
  const shim = path.join(root, 'tui-pipe-fixture.cjs');
  mkdirSync(work, { recursive: true });
  mkdirSync(agent, { recursive: true });
  writeFileSync(shim, `Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });\nObject.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });\nprocess.stdout.columns = Number(process.env.TUI_COLS);\nprocess.stdout.rows = Number(process.env.TUI_ROWS);\n`);
  const isolated = createIsolatedEnv(root, { extra: { OFFLINE_PROVIDER_LOG: providerLog,
    NODE_OPTIONS: `--require="${path.join(here, 'network-guard.cjs').replaceAll('\\', '/') }" --require="${shim.replaceAll('\\', '/') }"`, TUI_COLS: String(cols), TUI_ROWS: String(rows) } });
  const networkLog = isolated.networkLog;
  const versions = checkVersions(pi, isolated.env, coverage);
  isolated.env.NODE_V8_COVERAGE = coverage;
  writeFileSync(path.join(agent, 'forgeharness.json'), JSON.stringify({ language: name.startsWith('zh-') ? 'zh' : 'en' }));
  writeFileSync(path.join(agent, 'settings.json'), JSON.stringify({ defaultProjectTrust: 'always' }));
  const terminal = new xterm.Terminal({ cols, rows, allowProposedApi: true });
  const sessionId = `workflow-entry-${name}`;
  const args = ['--session-id', sessionId, '--offline', '--approve', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--no-builtin-tools',
    '--provider', 'offline-script', '--model', 'script', '--extension', extension, '--extension', providerExtension, '--extension', neighboursExtension];
  const quoted = [pi, ...args].map(value => `"${String(value).replaceAll('"', '""')}"`).join(' ');
  const child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoted}"`], { cwd: work, env: isolated.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: true });
  let stdout = '', stderr = '', closed = false;
  child.stdout.on('data', chunk => { const text = chunk.toString(); stdout += text; terminal.write(text); });
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });
  child.once('close', () => { closed = true; });
  const visibleLines = async () => new Promise(resolve => terminal.write('', () => {
    const buffer = terminal.buffer.active;
    resolve(Array.from({ length: rows }, (_, index) => (buffer.getLine(buffer.viewportY + index)?.translateToString(true) ?? '').replace(/\s+$/, '')));
  }));
  const screen = async () => (await visibleLines()).join('\n');
  const providerRows = () => readJsonl(providerLog);
  const eventLog = [];
  const key = async value => { if (child.stdin.destroyed) throw new Error('Pi stdin already closed'); child.stdin.write(value); await delay(180); };
  const wait = async (label, predicate, timeout = 20000) => {
    const end = Date.now() + timeout;
    let current = '';
    while (Date.now() < end) {
      current = await screen();
      if (predicate(current)) return current;
      if (closed || child.exitCode !== null) throw new Error(`${name}: Pi exited during ${label} (${child.exitCode}) ${stderr}`);
      await delay(80);
    }
    throw new Error(`${name}: timeout waiting ${label}\n${current}\n--- stderr ---\n${stderr}`);
  };
  const submit = async text => {
    // Bracketed paste prevents native slash completion from consuming submit.
    await key(`\x1b[200~${text}\x1b[201~`);
    await key('\r');
  };
  const flush = async () => { await key('\x15'); await key('\x1b'); };
  const assertViewport = async label => {
    const lines = await visibleLines();
    assert.equal(lines.length, rows, `${name}/${label}: expected actual ${rows}-row viewport`);
    const visible = lines.map((line, index) => ({ index, text: line.trimEnd(), width: widthOf(clean(line)) })).filter(line => line.text.length);
    assert(visible.every(line => line.width <= cols), `${name}/${label}: visible line exceeds ${cols} columns: ${JSON.stringify(visible.filter(line => line.width > cols))}`);
    assert(!visible.some(line => line.text.includes('\ufffd')), `${name}/${label}: replacement glyph on screen`);
    const proof = { scenario: name, label, cols, rows, visibleRows: visible, viewport: lines };
    eventLog.push(proof);
    return proof;
  };
  const pickSelect = async (needle, label, max = 18) => {
    for (let index = 0; index <= max; index++) {
      const lines = await visibleLines();
      const selected = lines.find(line => /^\s*→\s/.test(line) && line.includes(needle));
      if (selected) { await key('\r'); return selected.trim(); }
      await key('\x1b[B');
    }
    throw new Error(`${name}/${label}: could not find selected option ${needle}\n${await screen()}`);
  };
  const top = async (count = 16) => { for (let index = 0; index < count; index++) await key('\x1b[A'); };
  let failure;
  try {
    await wait('offline Pi startup', value => /offline-script|Script/i.test(value));
    await delay(1000);
    assert.equal(providerRows().length, 0, 'startup must not call scripted provider');
    const startup = await assertViewport('startup');
    assert(startup.visibleRows.some(row => /TodoNeighbour/.test(row.text)) && startup.visibleRows.some(row => /WorkerNeighbour/.test(row.text)), 'real concurrent Todo/Worker components missing');
    assert.deepEqual(readJsonl(networkLog), [], 'unexpected network request before keyboard test');

      const expected = name.startsWith('zh-') ? {
      overview: '工作流', workflows: '工作流', entries: ['Plan 状态', 'Crew 状态', 'Goal 状态', 'Swarm 状态', 'Dynamic 状态'],
      empty: { crew: '当前会话没有 crew 对象。', swarm: '当前会话没有 swarm 对象。', dynamic: '暂无运行' },
    } : {
      overview: 'Workflows', workflows: 'Workflows', entries: ['Plan status', 'Crew status', 'Goal status', 'Swarm status', 'Dynamic status'],
      empty: { crew: 'No crew objects in this session.', swarm: 'No swarm objects in this session.', dynamic: 'No runs.' },
    };
    if (['zh-wide', 'zh-narrow', 'en-wide', 'en-narrow'].includes(name)) {
      const widthBefore = await assertViewport('before-agents');
      await submit('/agents');
      let page = await wait('agents overview', value => value.includes(expected.overview));
      let overview = await assertViewport('agents-overview');
      assert(overview.visibleRows.some(row => row.text.includes(expected.overview)), 'agents overview did not render in visible viewport');
      await pickSelect(expected.workflows, 'open workflows category');
      page = await wait('workflow category', value => expected.entries.every(label => value.includes(label)));
      let category = await assertViewport('workflow-category');
      assert(expected.entries.every(label => category.visibleRows.some(row => row.text.includes(label))), `workflow entries not all actually visible in ${cols}x${rows}: ${JSON.stringify(category.visibleRows)}`);

      // Choose each visible type by key, then verify its real rendered empty state.
      const selections = [
        ...(sessionViews || planGoal ? [0, 2].map(i => ({ label: expected.entries[i], needle: i ? 'Goal' : 'Plan', name: i ? 'goal' : 'plan', labelProbe: expected.entries[i] })) : []),
        { label: expected.entries[1], needle: 'Crew', name: 'crew', labelProbe: name.startsWith('zh-') ? 'Crew 状态' : 'Crew status' },
        { label: expected.entries[3], needle: 'Swarm', name: 'swarm', labelProbe: name.startsWith('zh-') ? 'Swarm 状态' : 'Swarm status' },
        { label: expected.entries[4], needle: name.startsWith('zh-') ? 'Dynamic 状态' : 'Dynamic status', name: 'dynamic', labelProbe: name.startsWith('zh-') ? 'Dynamic 状态' : 'Dynamic status' },
      ];
      const firstCategoryItem = category.visibleRows.find(row => row.text.includes('→'));
      assert(firstCategoryItem, 'workflow category did not expose a focused item');
      const firstItemLabel = firstCategoryItem.text.split('→').pop().trim();
      assert(expected.entries.some(label => label === firstItemLabel || firstItemLabel.startsWith(label)), `could not map focused category row to entries: ${firstItemLabel}`);
      for (const item of selections) {
        let picked;
        const found = expected.entries.findIndex(label => label === item.label);
        assert(found >= 0, `${item.name} category label is not visible`);
        const downSteps = found;
        for (let count = 0; count < downSteps; count++) await key('\x1b[B');
        const focused = await assertViewport(`${item.name}-category-focused`);
        const focusedLabel = focused.visibleRows.find(row => row.text.includes('→'));
        assert(focusedLabel?.text.includes(item.labelProbe), `${item.name}: Enter is not targeting the intended visible option: ${focused.viewport.join('\n')}`);
        await key('\r');
        picked = `keyboard Enter on ${focusedLabel.text.trim()}`;
        page = await wait(`${item.name} status content`, value => value.includes(item.name === 'dynamic' ? 'Dynamic ·' : `${item.needle} ·`) && value.includes(`/${item.name}`));
        const actual = await assertViewport(`${item.name}-status`);
        assert(actual.visibleRows.some(row => row.text.includes(item.name === 'dynamic' ? 'Dynamic ·' : `${item.needle} ·`)), `${item.name}: type headline missing from actual viewport; selected=${picked}\n${actual.viewport.join('\n')}`);
        assert(actual.visibleRows.some(row => row.text.includes(`/${item.name}`)), `${item.name}: empty-state command example absent from actual viewport; selected=${picked}\n${actual.viewport.join('\n')}`);
        assert(actual.visibleRows.filter(row => row.text.includes(`/${item.name}`)).length === 1, `${item.name}: command example is not the single visible example row`);
        assert.equal(providerRows().length, 0, `${item.name}: opening status requested the model`);
        await key('\x1b[B'); await key('\r');
        await delay(250);
        const afterDisplayOnlyExample = await assertViewport(`${item.name}-example-not-an-action`);
        assert(afterDisplayOnlyExample.visibleRows.some(row => row.text.includes(`/${item.name}`)), `${item.name}: arrow/Enter changed or submitted display-only example`);
        assert.equal(providerRows().length, 0, `${item.name}: display-only example triggered a model request`);
        eventLog.push({ scenario: name, action: `open-${item.name}`, selected: picked, page: actual, afterDisplayOnlyExample });
        await key('\x1b');
        await wait(`return to workflow category after ${item.name}`, value => expected.entries.every(label => value.includes(label)));
        await assertViewport(`category-return-${item.name}`);
      }
      await key('\x1b');
      await wait('return to agents overview', value => value.includes(expected.overview) && !expected.entries.every(label => value.includes(label)));
      await assertViewport('agents-return');
      await key('\x1b');
      await wait('close agents overview to editor', value => !value.includes(expected.overview));
      await assertViewport('agents-close');
      for (const [command, headline, label] of [['/plan', 'Plan ·', 'bare-plan-command'], ['/goal', 'Goal ·', 'bare-goal-command'], ['/crew', 'Crew ·', 'bare-crew-command'], ['/swarm', 'Swarm ·', 'bare-swarm-command'], ['/dynamic', 'Dynamic ·', 'bare-dynamic-command']]) {
        await submit(command);
        page = await wait(`${label} opens its type status`, value => value.includes(headline) && value.includes(command));
        const state = await assertViewport(label);
        assert(state.visibleRows.some(row => row.text.includes(command)), `${label}: command example missing from visible state`);
        assert.equal(state.visibleRows.filter(row => row.text.includes(command)).length, 1, `${label}: expected one display-only example line`);
        await key('\x1b');
        await wait(`${label} Esc returns to editor`, value => !value.includes(command));
      }
      await key('ordinary text after all status viewing'); await key('\r');
      await wait('ordinary chat after entry viewing', value => value.replace(/\s+/g, ' ').includes('offline reply: ordinary text after all status viewing'));
      assert.deepEqual(providerRows().map(row => row.userText), ['ordinary text after all status viewing'], 'status view or return key consumed the wrong next message');
      eventLog.push({ scenario: name, beforeAgents: widthBefore, overview, category, finalProviderTurn: providerRows()[0] });
    } else if (name === 'en-long-list') {
      const agentsDir = path.join(agent, 'agents');
      mkdirSync(agentsDir, { recursive: true });
      writeFileSync(path.join(agent, 'settings.json'), JSON.stringify({ defaultProjectTrust: 'always', defaultProvider: 'offline-script', defaultModel: 'script' }));
      writeFileSync(path.join(agent, 'models.json'), JSON.stringify({ providers: { 'offline-script': {
        baseUrl: 'http://127.0.0.1:1/v1', api: 'openai-completions', apiKey: 'fixture-only',
        models: [{ id: 'script', name: 'Script', reasoning: false, input: ['text'], contextWindow: 128000, maxTokens: 4096,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
      } } }));

      const program = JSON.stringify({ v: 1, limits: { parallel: 1, steps: 2, attempts: 2, seconds: 30 },
        body: [{ id: 'inspect', op: 'stage', group: 'inspect', mode: 'solo', args: {} }], final: ['verify'] });
      const bindingsFor = objectId => JSON.stringify({ roles: ['Explore'], modules: {}, inputs: {}, questions: {}, artifacts: {},
        groups: { inspect: { mode: 'solo', inputs: {}, result: 'job', tasks: { job: {
          role: 'Explore', description: `Read-only prepared record ${objectId}. Return a local fixture receipt.`, acceptance: ['receipt'],
          attempts: 1, dependencies: [], resources: [], output: 'bool',
        } } } }, checks: { verify: { entry: 'suite.mjs', args: [], cwd: '.', timeout: 10, artifacts: [] } } });

      // Populate the real isolated preparation store through the real /dynamic
      // command path. This creates no workflow run and must never request a model.
      const seedMessage = 'Seed a read-only Dynamic list session basis.';
      await key(seedMessage); await key('\r');
      await wait('offline provider establishes session basis', value => value.replace(/\s+/g, ' ').includes(`offline reply: ${seedMessage}`));
      assert.deepEqual(providerRows().map(row => row.userText), [seedMessage], 'only the explicit seed message may use the offline provider');
      writeFileSync(path.join(work, 'long-list-source.md'), 'Read-only local source for prepared status rows.');
      writeFileSync(path.join(work, 'suite.mjs'), 'export {};\n');
      const preparedIds = [];
      for (let index = 1; index <= 12; index++) {
        const suffix = String(index).padStart(2, '0');
        const objectId = `long-list-${suffix}`;
        const envelope = { objectId, targetId: 'long-list-target', objective: `Long List Record ${suffix}`,
          source: { kind: 'session' }, program, bindings: bindingsFor(objectId) };
        await submit(`/dynamic prepare ${JSON.stringify(envelope)}`);
        await delay(350);
        const commandScreen = await screen();
        assert(!commandScreen.includes('Error:'), `real preparation ${objectId} failed on screen: ${commandScreen}`);
        assert.equal(providerRows().length, 1, `preparing ${objectId} must not request another model`);
        preparedIds.push(objectId);
      }
      assert.equal(preparedIds.length, 12);
      assert.deepEqual(readJsonl(networkLog), [], 'preparing the list must not use the network');
      const prepared = await assertViewport('twelve-real-preparations-ready');

      const overviewBefore = await assertViewport('long-list-before-agents');
      await submit('/agents');
      await wait('agents overview for long-list', value => value.includes('Workflows'));
      await pickSelect('Workflows', 'open workflows for long-list');
      await wait('workflow category for long-list', value => value.includes('Dynamic status'));
      const category = await assertViewport('long-list-workflow-category');
      await pickSelect('Dynamic status', 'open populated Dynamic status');
      await wait('populated Dynamic status browser', value => value.includes('Dynamic ·') && value.includes(preparedIds[0]));
      const initialList = await assertViewport('long-list-initial-visible-rows');
      assert(initialList.visibleRows.some(row => row.text.includes(preparedIds[0])), 'first prepared row is not visible in the real status viewport');

      const targetId = preparedIds.at(-1);
      let selectedLine;
      for (let step = 0; step <= preparedIds.length; step++) {
        const lines = await visibleLines();
        selectedLine = lines.find(line => /^\s*>\s/.test(line) && line.includes(targetId));
        if (selectedLine) break;
        if (step < preparedIds.length) await key('\x1b[B');
      }
      assert(selectedLine, `Down did not scroll the unique final preparation into focus: ${targetId}\\n${await screen()}`);
      const scrolledList = await assertViewport('long-list-scrolled-target-focused');
      assert(scrolledList.visibleRows.some(row => /^\s*>\s/.test(row.text) && row.text.includes(targetId)),
        `last unique preparation is not the visibly focused row: ${scrolledList.viewport.join('\n')}`);
      await delay(1200);
      const afterRefresh = await assertViewport('long-list-focused-after-refresh-before-enter');
      assert(afterRefresh.visibleRows.some(row => /^\s*>\s/.test(row.text) && row.text.includes(targetId)),
        `status refresh changed focused row before Enter: ${afterRefresh.viewport.join('\n')}`);
      await key('\r');
      await wait('selected preparation preview', value => value.includes('Dynamic workflow · Long List Record 12') && value.replace(/\s+/g, ' ').includes('Prepared only · not started · no work has executed'));
      const preview = await assertViewport('selected-preparation-preview-not-started');
      const previewTitle = preview.viewport.find(line => /\bpreview\b/i.test(line));
      assert(previewTitle && !/\bnot starte\b/i.test(previewTitle),
        `preview title missing or truncated: ${preview.viewport.join('\n')}`);
      assert(preview.viewport.some(line => /\bEsc\b[\s:·-]+(?:close|back|return)\b/i.test(line)),
        `preview must visibly explain how to close or return with Esc: ${preview.viewport.join('\n')}`);
      assert(preview.visibleRows.some(row => row.text.includes('Long List Record 12')), 'selected preview did not identify the final preparation in the actual viewport');
      assert(preview.visibleRows.some(row => row.text.includes('Prepared only · not started')) || preview.viewport.join(' ').includes('Prepared only · not started · no work has executed'), 'selected preparation preview did not expose non-started status');
      assert.deepEqual(providerRows().map(row => row.userText), [seedMessage], 'opening a prepared row preview must not request any model turn beyond the seed message');
      await key('\x1b');
      await wait('Esc returns from preview to populated status', value => value.includes('Dynamic ·') && value.includes(targetId));
      const listReturn = await assertViewport('long-list-preview-esc-return');
      assert(listReturn.visibleRows.some(row => /^\s*>\s/.test(row.text) && row.text.includes(targetId) && row.text.includes('Long List Record 12')), 'Esc lost focus on the selected final preparation');
      await key('\x1b');
      await wait('Esc returns to workflow category', value => value.includes('Dynamic status'));
      const categoryReturn = await assertViewport('long-list-status-esc-return');
      await key('\x1b');
      await wait('Esc returns to agents overview', value => value.includes('Workflows') && !value.includes('Dynamic status'));
      const overviewReturn = await assertViewport('long-list-category-esc-return');
      await key('\x1b');
      await wait('Esc closes agents overview', value => !value.includes('Workflows'));
      const editorReturn = await assertViewport('long-list-overview-esc-return');
      assert.deepEqual(providerRows().map(row => row.userText), [seedMessage], 'TUI list navigation and preview must not call the provider beyond the seed message');
      assert.deepEqual(readJsonl(networkLog), [], 'TUI list navigation and preview must not use the network');
      eventLog.push({ scenario: name, preparationCount: preparedIds.length, prepared, overviewBefore, category,
        initialList, scrolledList, afterRefresh, targetId, preview, listReturn, categoryReturn, overviewReturn, editorReturn,
        providerTurns: providerRows(), workerLaunches: 0 });
    } else if (name === 'plan-draft' || name === 'goal-draft') {
      const type = name.split('-')[0];
      const prefix = `/${type} dr`;
      await key(prefix);
      await wait('draft completion', value => value.includes('Draft literally'));
      const completion = await assertViewport('draft-menu');
      await key('\x1b');
      await wait('dismissed draft menu', value => value.includes(prefix) && !value.includes('Draft literally'));
      await key('\x15');
      await key(prefix);
      await wait('draft completion again', value => value.includes('Draft literally'));
      await key('\t');
      await wait('editable draft', value => value.includes(`/${type} draft`));
      assert.equal(providerRows().length, 0);
      const text = `${type === 'plan' ? 'new' : 'attach'} audit\n  two turns`;
      await key(`\x1b[200~${text}\x1b[201~`);
      const editing = await assertViewport('draft-before-submit');
      assert.equal(providerRows().length, 0);
      await key('\r');
      await wait('draft response', value => value.includes(`offline reply: [${type}]`));
      assert.deepEqual(providerRows().map(row => row.userText), [`[${type}]\n${text}`]);
      await submit('ordinary after draft');
      await wait('ordinary response', value => value.includes('offline reply: ordinary after draft'));
      assert.deepEqual(providerRows().map(row => row.userText), [`[${type}]\n${text}`, 'ordinary after draft']);
      eventLog.push({ scenario: name, completion, editing, providerTurns: providerRows() });
    } else if (name === 'completion-cancel' || name === 'completion-accept') {
      const type = 'dynamic';
      await key('/dynamic n');
      let menu = await wait('native argument completion', value => /new/.test(value) && /draft|起草/.test(value));
      let completion = await assertViewport('native-argument-completion');
      assert(completion.visibleRows.some(row => /new/.test(row.text)), 'native argument candidate is not in actual viewport');
      assert.equal(providerRows().length, 0);
      if (name === 'completion-cancel') {
        await key('\x1b');
        await wait('completion cancellation', value => /\/dynamic n/.test(value) && !/draft a Dynamic|Dynamic workflow/.test(value));
        await assertViewport('completion-cancelled');
        await key('\x15');
        await key('plain after cancelled completion');
        await key('\r');
        await wait('plain message after completion cancellation', value => value.includes('offline reply: plain after cancelled completion'));
        assert.deepEqual(providerRows().map(row => row.userText), ['plain after cancelled completion']);
      } else {
        await key('\x1b[B');
        await delay(150);
        await key('\t');
        let chosen = await assertViewport('candidate-accepted-editable');
        assert(chosen.viewport.some(line => line.includes('/dynamic new ')), `accepted candidate not inserted in editor: ${chosen.viewport.join('\n')}`);
        await key('offline candidate acceptance must remain editable');
        chosen = await assertViewport('candidate-body-edited');
        assert(chosen.viewport.some(line => line.includes('/dynamic new offline candidate acceptance must remain editable')), `candidate body replaced or not editable: ${chosen.viewport.join('\n')}`);
        await key('\x15'); await key('\x1b');
        await key('plain after accepted but unsubmitted completion'); await key('\r');
        await wait('ordinary message after unsubmitted candidate', value => value.includes('offline reply: plain after accepted but unsubmitted completion'));
        assert.deepEqual(providerRows().map(row => row.userText), ['plain after accepted but unsubmitted completion']);
      }
      eventLog.push({ scenario: name, menu: completion, providerTurns: providerRows() });
    } else if (name === 'plain-message') {
      await key('ordinary message should be passed through exactly once');
      await key('\r');
      await wait('ordinary chat answer', value => value.includes('offline reply: ordinary message should be passed through exactly once'));
      assert.deepEqual(providerRows().map(row => row.userText), ['ordinary message should be passed through exactly once']);
      const actual = await assertViewport('ordinary-chat-reply');
      eventLog.push({ scenario: name, providerTurns: providerRows(), reply: actual });
    }

    await flush();
    if (child.exitCode === null) {
      await submit('/quit');
      await until(() => closed, `${name} Pi shutdown`, { timeout: 12000 });
    }
    assert.equal(child.exitCode, 0, `${name}: Pi shutdown exit status; ${stderr}`);
    assert.deepEqual(readJsonl(networkLog), [], `${name}: outbound traffic blocked or attempted`);
    const distBytes = await import('node:fs/promises').then(fs => fs.readFile(extension));
    const executedSdk = checkExecutedSdk(coverage, 1);
    const report = { scenario: name, versions, executedSdk, extension, distSha256: createHash('sha256').update(distBytes).digest('hex'), cols, rows,
      providerTurns: providerRows(), network: readJsonl(networkLog), rawTail: stdout.slice(-3000), evidence: eventLog };
    const evidenceFile = path.join(evidenceDir, `${evidencePrefix}entry-${name}.json`);
    writeFileSync(evidenceFile, JSON.stringify(report, null, 2));
    evidence.push({ scenario: name, evidence: evidenceFile, providerTurns: providerRows().length, network: 0, cols, rows });
  } catch (error) {
    failure = error;
    const distBytes = await import('node:fs/promises').then(fs => fs.readFile(extension));
    console.error(JSON.stringify({ scenario: name, cols, rows, extension, distSha256: createHash('sha256').update(distBytes).digest('hex'), error: String(error), screen: await screen().catch(() => ''), visibleRows: await visibleLines().catch(() => []), stdoutTail: stdout.slice(-7000), stderr: stderr.slice(-4000), provider: providerRows(), network: readJsonl(networkLog), evidence: eventLog }, null, 2));
  } finally {
    if (child.exitCode === null && child.pid) {
      try { child.stdin.write('\x03'); } catch { /* best effort */ }
      await Promise.race([new Promise(resolve => child.once('close', resolve)), delay(1200)]);
      if (child.exitCode === null) {
        const result = spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 5000 });
        assert(result.status === 0, `${name}: isolated Pi process tree cleanup failed`);
        await Promise.race([new Promise(resolve => child.once('close', resolve)), delay(2000)]);
      }
    }
    terminal.dispose();
    try { rmSync(root, { recursive: true, force: true, maxRetries: 5 }); } catch { /* isolated throwaway fixture only */ }
  }
  if (failure) throw failure;
}

assert(existsSync(extension), `built extension missing at ${extension}; do not build inside this probe`);
assert(existsSync(providerExtension) && existsSync(neighboursExtension), 'isolated local TUI fixtures missing');
mkdirSync(evidenceDir, { recursive: true });
for (const scenario of scenarios) await runScenario(scenario);
  console.log(JSON.stringify({ distSha256: createHash('sha256').update(await import('node:fs/promises').then(fs => fs.readFile(extension))).digest('hex'), evidence }, null, 2));
