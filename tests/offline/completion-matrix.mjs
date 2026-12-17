import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { checkVersions } from './version-check.mjs';
import { createCompletionProvider } from './completion-provider.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const pi = process.env.PI_CMD || path.join(process.env.USERPROFILE, '.pi', 'agent', 'bin', 'pi.cmd');
const extension = path.resolve(here, '../../src/index.ts');
const proofText = 'fixture proof';
const proofHash = createHash('sha256').update(proofText).digest('hex');
const containsDetail = `found in proof.txt (${proofText.length} chars)`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const only = process.argv.slice(2).filter((arg) => !arg.startsWith('--'));

function isolatedEnv(root, agent, networkLog, port) {
  return {
    SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, ComSpec: process.env.ComSpec,
    PATH: process.env.PATH, PATHEXT: process.env.PATHEXT,
    HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, TEMP: root, TMP: root,
    XDG_CONFIG_HOME: root, XDG_DATA_HOME: root, XDG_STATE_HOME: root, XDG_CACHE_HOME: root,
    PI_CODING_AGENT_DIR: agent, PI_CODING_AGENT_SESSION_DIR: path.join(root, 'sessions'),
    PI_FORGE_DATA_DIR: path.join(root, 'forge'), PI_OFFLINE: '1',
    OFFLINE_NETWORK_LOG: networkLog, OFFLINE_LOCAL_PORT: String(port),
    NODE_OPTIONS: `--require="${path.join(here, 'network-guard.cjs').replaceAll('\\', '/')}"`,
  };
}

function readNetwork(networkLog) {
  return existsSync(networkLog)
    ? readFileSync(networkLog, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
    : [];
}

const provider = createCompletionProvider();
const port = await provider.listen();
const versionRoot = mkdtempSync(path.join(here, '.completion-version-'));
mkdirSync(path.join(versionRoot, 'agent'));
mkdirSync(path.join(versionRoot, 'work'));
const versionNetwork = path.join(versionRoot, 'network.jsonl');
const versions = checkVersions(pi, isolatedEnv(versionRoot, path.join(versionRoot, 'agent'), versionNetwork, port), path.join(versionRoot, 'coverage'));
assert.deepEqual(readNetwork(versionNetwork), [], 'version probe attempted outbound traffic');
rmSync(versionRoot, { recursive: true, force: true });

const failures = [];
const passed = [];
let blockedOutbound = [];

async function runCase(hasPlan, mode, hasGoal) {
  const name = `${hasPlan ? 'plan' : 'none'}-${mode}-${hasGoal ? 'goal' : 'no-goal'}`;
  if (only.length && !only.includes(name)) return;
  const root = mkdtempSync(path.join(here, `.completion-${mode}-`));
  const agent = path.join(root, 'agent');
  const work = path.join(root, 'work');
  mkdirSync(agent); mkdirSync(path.join(agent, 'agents')); mkdirSync(work);
  writeFileSync(path.join(work, 'proof.txt'), proofText);
  writeFileSync(path.join(agent, 'agents', 'Explore.md'), '---\nname: Explore\ndescription: Offline completion worker\ntools: read\nmodel: offline-script/script\nextensions: false\nskills: false\n---\nReturn the scripted result.\n');
  writeFileSync(path.join(agent, 'models.json'), JSON.stringify({ providers: { 'offline-script': { baseUrl: `http://127.0.0.1:${port}/v1`, api: 'openai-completions', apiKey: 'fixture-only', models: [{ id: 'script', name: 'Script', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 512 }] } } }));
  const networkLog = path.join(root, 'network.jsonl');
  const env = isolatedEnv(root, agent, networkLog, port);
  const dbPath = path.join(root, 'forge', 'ledger.sqlite');

  const task = {
    id: 'first', description: `fixture-${name}-first`, dependencies: [],
    ...(mode === 'crew' ? { wave: 1 } : {}),
    claims: [{ path: 'proof.txt', mode: 'read' }], acceptance: ['proof'],
    checks: [{ kind: 'contains', file: 'proof.txt', text: proofText }],
  };
  const plan = { goal: 'fixture', context: 'offline', approach: 'check', tasks: ['verify'], risks: 'none', acceptance: ['proof'], checks: [{ kind: 'contains', file: 'proof.txt', text: proofText }] };
  const goalChecks = [{ kind: 'contains', file: 'proof.txt', text: proofText }];
  const planCalls = hasPlan ? [['plan_write', { object: name, plan }]] : [];
  const setupCalls = [];
  const completionCalls = [];
  if (mode !== 'solo') setupCalls.push([`${mode}_begin`, { object: name, objective: 'fixture', seats: 1, tasks: [task] }]);
  if (hasGoal) {
    if (hasPlan) {
      // Stage 4: goal_attach without explicit description/checks derives them
      // from an approved AND execution-authorized plan. plan_tick/plan_close
      // consume that authorization, so goal_attach must run right after the
      // approve-run decision, before any completion tool.
      completionCalls.unshift(['goal_attach', { object: name, maxTurns: 10 }]);
    } else if (mode !== 'solo') setupCalls.push(['goal_attach', { object: name, description: 'Verify fixture proof', checks: goalChecks, maxTurns: 10 }]);
    else setupCalls.push(['goal_write', { object: name, description: 'Verify fixture proof', checks: goalChecks, maxTurns: 10 }], ['goal_approve', { object: name }]);
  }
  if (hasPlan) completionCalls.push(['plan_tick', { object: name, task: 1 }]);
  if (mode !== 'solo') completionCalls.push([`${mode}_close`, { object: name }]);
  if (hasPlan) completionCalls.push(['plan_close', { object: name, evidence: [{ criterion: 'proof', pass: true, evidence: 'fixture proof verified' }] }]);
  if (hasGoal) completionCalls.push(['goal_complete', { object: name }]);
  const setupToolNames = [...planCalls, ...setupCalls].map(([tool]) => tool);
  const completionToolNames = completionCalls.map(([tool]) => tool);
  // Stage 4: plan+goal cases run goal_attach as the first completion-queue tool
  // right after approve-run, so its trusted confirm lands after the approve
  // response (the setup boundary) and is counted as a completion confirmation.
  const expectedSetupConfirmations = (hasPlan ? 1 : 0) + (mode !== 'solo' ? 1 : 0) + (hasGoal && !hasPlan ? 1 : 0);

  const readWorkflowStates = () => {
    if (!existsSync(dbPath)) return [];
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try { return db.prepare('SELECT state FROM workflows ORDER BY rowid').all().map((row) => row.state); }
    finally { db.close(); }
  };
  const isAccepted = () => {
    if (mode === 'solo') return true;
    try {
      const states = readWorkflowStates();
      if (!states.length) return false;
      const state = JSON.parse(states[0]);
      return Boolean(state.swarm?.tasks?.length) && state.swarm.tasks.every((taskState) => taskState.state === 'accepted');
    } catch { return false; }
  };
  const active = { name, hasPlan, mode, hasGoal, planCalls, setupCalls, completionCalls, isAccepted, blocked: null, root };
  provider.setActive(active);
  provider.clearError();

  const events = [];
  const confirmations = [];
  let setupBoundaryIndex = 0;
  let buffer = '';
  let stderr = '';
  const args = ['--mode', 'rpc', '--no-session', '--offline', '--approve', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--no-builtin-tools', '--provider', 'offline-script', '--model', 'script', '--extension', extension];
  const quoted = [pi, ...args].map((value) => `"${value.replaceAll('"', '""')}"`).join(' ');
  const child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoted}"`], { cwd: work, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: true });
  const send = (value) => child.stdin.write(JSON.stringify(value) + '\n');
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      try {
        const event = JSON.parse(line);
        events.push(event);
        if (event.type === 'extension_ui_request' && event.method === 'confirm') {
          confirmations.push({ eventIndex: events.length - 1, title: event.title, message: event.message });
          send({ type: 'extension_ui_response', id: event.id, confirmed: true });
        }
        if (event.type === 'extension_ui_request' && event.method === 'input') {
          send({ type: 'extension_ui_response', id: event.id, value: `contains "proof.txt" "fixture proof"; sha256=${proofHash}` });
        }
      } catch (error) { stderr += `\nparse error: ${error}`; }
    }
  });

  const waitFor = async (predicate, timeoutMs, label) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (provider.serverError) throw new Error(`provider error: ${provider.serverError}`);
      const value = predicate();
      if (value) return value;
      if (child.exitCode !== null) throw new Error(`Pi exited ${child.exitCode} while waiting for ${label}: ${stderr.slice(-1500)}`);
      await sleep(50);
    }
    throw new Error(`timeout waiting for ${label}; stderr=${stderr.slice(-1500)}`);
  };
  const sendPromptAndSettle = async (id, message) => {
    const from = events.length;
    send({ id, type: 'prompt', message });
    const settled = await waitFor(() => {
      const failure = events.slice(from).find((event) => event.type === 'response' && event.id === id && !event.success);
      if (failure) throw new Error(`prompt ${id} rejected: ${JSON.stringify(failure)}`);
      return events.slice(from).find((event) => event.type === 'agent_settled');
    }, 30000, `${id} settle`);
    return events.indexOf(settled);
  };
  const workflowSnapshot = () => {
    const states = readWorkflowStates();
    if (states.length !== 1) return { workflowCount: states.length };
    return JSON.parse(states[0]);
  };
  const summarizeState = () => {
    const state = workflowSnapshot();
    if (state.workflowCount !== undefined) return state;
    const planStatus = state.plan ? (/^status:\s*(.*)$/m.exec(state.plan)?.[1] ?? 'missing') : null;
    return {
      mode: state.mode,
      plan: state.plan ? { status: planStatus, approvalDigestSet: Boolean(state.approvedDigest), completion: Boolean(state.planCompletion) } : null,
      goal: state.goal ? { completed: Boolean(state.goal.completed), authorization: Boolean(state.goal.authorization), completionRequested: Boolean(state.goal.completionRequested), completionFailures: state.goal.completionFailures ?? null } : null,
      swarm: state.swarm ? { state: state.swarm.state, tasks: state.swarm.tasks.map((item) => ({ id: item.id, state: item.state, attempts: item.attempts.length, evidence: item.attempts.at(-1)?.evidence ?? null })) } : null,
    };
  };
  const signal = () => {
    if (child.exitCode === null) {
      try { child.stdin.end(); } catch { /* ignore */ }
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    }
  };

  try {
    const fromCommands = events.length;
    send({ id: 'commands', type: 'get_commands' });
    const commandsEvent = await waitFor(() => events.slice(fromCommands).find((event) => event.type === 'response' && event.id === 'commands'), 15000, 'get_commands');
    assert(commandsEvent.success, `get_commands failed: ${JSON.stringify(commandsEvent)}`);
    for (const command of ['plan', 'goal', 'crew', 'swarm']) {
      assert(commandsEvent.data.commands.some((entry) => entry.name === command), `missing extension command: ${command}`);
    }

    // Stage 4 semantics: plan approval is scoped to the displayed version.
    // Scope-defining setup (crew/swarm begin) changes the approval digest, so
    // the execution-approving decision must come AFTER setup.
    if (hasPlan) await sendPromptAndSettle('plan', `PLAN-${name}`);
    if (!hasPlan || setupCalls.length) setupBoundaryIndex = await sendPromptAndSettle('setup', `SETUP-${name}`);
    if (hasPlan) {
      const from = events.length;
      send({ id: 'approve', type: 'prompt', message: `/plan approve-run ${name}` });
      const approval = await waitFor(() => events.slice(from).find((event) => event.type === 'response' && event.id === 'approve'), 15000, 'plan approve response');
      assert(approval.success, `plan approve failed: ${JSON.stringify(approval)}`);
      await waitFor(() => {
        const state = workflowSnapshot();
        return state.plan && /^status:\s*approved$/m.test(state.plan) && state.executionAuthorization;
      }, 5000, 'persisted approved and execution-authorized plan');
      setupBoundaryIndex = events.indexOf(approval);
    }
    if (hasPlan && hasGoal && mode !== 'solo') {
      // The model must explicitly attach the Goal after plan execution is
      // authorized. The scripted parent then stops at acceptance instead of
      // closing unfinished work; the trusted review below unlocks closure.
      await sendPromptAndSettle('goalattach', `COMPLETE-${name}`);
    }

    // Stage 4: goal_attach without explicit description/checks derives them
    // from an approved AND execution-authorized plan, so it sits at the head
    // of the completion queue for plan+goal cases and runs before plan_tick/
    // plan_close consume the authorization. Solo cases have no worker receipt
    // and no goal to wake from (goalDecision is still "stop" before attach),
    // so the completion queue is driven by an explicit prompt; crew/swarm get
    // their activation wake from goal_attach once the trusted confirmation lands.
    const completionBaseline = setupBoundaryIndex;
    if (mode !== 'solo') {
      await waitFor(() => {
        const state = workflowSnapshot();
        return state.swarm?.tasks?.some((item) => item.state === 'reported' || item.state === 'accepted');
      }, 20000, 'worker task report');
      if (hasGoal) await sleep(500);
      const acceptFrom = events.length;
      send({ id: 'accept', type: 'prompt', message: `/${mode} accept ${name} first` });
      const acceptResponse = await waitFor(() => events.slice(acceptFrom).find((event) => event.type === 'response' && event.id === 'accept'), 15000, 'accept response');
      assert(acceptResponse.success, `accept failed: ${JSON.stringify(acceptResponse)}`);
      await waitFor(() => isAccepted(), 10000, 'task accepted');
      if (!hasGoal) {
        const parentTurnsBeforeComplete = provider.observations.parentTurns.filter((entry) => entry.case === name).length;
        await sleep(500);
        assert.equal(provider.observations.parentTurns.filter((entry) => entry.case === name).length, parentTurnsBeforeComplete, 'no-goal completion auto-woke parent model');
        assert.equal(events.filter((event) => event.type === 'message_end' && event.message?.customType === 'forge-wake').length, 0, 'no-goal completion emitted forge-wake');
        await sendPromptAndSettle('complete', `COMPLETE-${name}`);
      }
    } else if (!hasGoal || hasPlan) await sendPromptAndSettle('complete', `COMPLETE-${name}`);
    await waitFor(() => {
      if (active.blocked) throw new Error(active.blocked);
      if (completionToolNames.length) {
        const indexes = completionToolNames.map((tool) => events.findIndex((event, index) => index >= completionBaseline && event.type === 'tool_execution_end' && event.toolName === tool));
        if (indexes.some((index) => index < 0)) return false;
        const lastTool = Math.max(...indexes);
        return events.slice(lastTool + 1).some((event) => event.type === 'agent_settled');
      }
      return events.slice(completionBaseline).some((event) => event.type === 'agent_settled');
    }, 45000, 'completion settle');

    const expectedTerminal = () => {
      if (!hasPlan && mode === 'solo' && !hasGoal) return readWorkflowStates().length === 0;
      const state = workflowSnapshot();
      if (state.workflowCount !== undefined) return false;
      if (hasPlan) {
        const done = /^status:\s*done$/m.test(state.plan ?? '');
        const completion = state.planCompletion;
        if (!done || !completion) return false;
        if (completion.digest !== createHash('sha256').update(state.plan).digest('hex')) return false;
        if (!Array.isArray(completion.checks) || completion.checks.length !== 1) return false;
        if (!completion.checks.every((item) => item.pass && item.evidence === containsDetail)) return false;
      }
      if (mode !== 'solo') {
        if (state.mode !== mode || state.swarm?.state !== 'closed') return false;
        if (!state.swarm.tasks.every((item) => item.state === 'accepted')) return false;
      }
      if (hasGoal) {
        const goal = state.goal;
        if (!goal?.completed || !Array.isArray(goal.completionEvidence) || goal.completionEvidence.length !== 1) return false;
        if (!goal.completionEvidence.every((item) => item.pass && item.evidence === containsDetail)) return false;
      } else if (state.goal) return false;
      return true;
    };
    await waitFor(expectedTerminal, 4000, 'terminal workflow state');

    const toolResults = events.filter((event) => event.type === 'tool_execution_end');
    assert.deepEqual(toolResults.map((event) => event.toolName), [...setupToolNames, ...completionToolNames], 'unexpected tool call sequence');
    const toolErrors = toolResults.filter((event) => event.isError);
    assert.deepEqual(toolErrors.map((event) => ({ tool: event.toolName, result: event.result })), [], 'tool calls failed');
    assert(!events.some((event) => event.type === 'extension_error'), 'extension_error emitted');

    const setupConfirmations = confirmations.filter((item) => item.eventIndex <= setupBoundaryIndex).length;
    const completionConfirmations = confirmations.filter((item) => item.eventIndex > setupBoundaryIndex).length;
    assert.equal(setupConfirmations, expectedSetupConfirmations, 'unexpected setup confirmation count');
    // Stage 4: plan+goal cases attach the goal after approval from an
    // execution-authorized plan; goal attach is a deliberate trusted confirm,
    // so exactly one confirmation is expected during completion, the attach.
    const expectedCompletionConfirmations = (hasPlan && hasGoal ? 1 : 0) + (mode !== 'solo' ? 1 : 0);
    assert.equal(completionConfirmations, expectedCompletionConfirmations, 'ordinary completion requested confirmation');

    const states = readWorkflowStates();
    if (!hasPlan && mode === 'solo' && !hasGoal) {
      assert.equal(states.length, 0, 'ordinary solo fixture must not create workflow state');
    } else {
      assert.equal(states.length, 1);
      const state = JSON.parse(states[0]);
      if (hasPlan) {
        assert.match(state.plan, /^status:\s*done$/m);
        assert.equal(state.approvedDigest, undefined);
        assert.equal(state.planCompletion.digest, createHash('sha256').update(state.plan).digest('hex'));
        assert.equal(state.planCompletion.evidence.length, 1);
        assert(state.planCompletion.evidence.every((item) => item.pass && item.evidence.trim()));
        assert.equal(state.planCompletion.checks.length, 1);
        assert(state.planCompletion.checks[0].pass);
        assert.equal(state.planCompletion.checks[0].evidence, containsDetail);
      } else {
        assert.equal(state.plan, undefined);
        assert.equal(state.planCompletion, undefined);
      }
      if (mode === 'solo') {
        assert.equal(state.mode, 'solo');
        assert.equal(state.swarm, undefined);
      } else {
        assert.equal(state.mode, mode);
        assert.equal(state.swarm.state, 'closed');
        assert.equal(state.swarm.tasks.length, 1);
        const taskState = state.swarm.tasks[0];
        assert.equal(taskState.state, 'accepted');
        assert.deepEqual(taskState.checks, task.checks, 'frozen task checks drifted');
        assert.equal(taskState.attempts.length, 1);
        assert.match(JSON.stringify(taskState.attempts[0].evidence), /contains/);
        assert(taskState.attempts[0].evidence.some((entry) => entry.includes(`sha256=${proofHash}`)));
      }
      if (hasGoal) {
        assert(state.goal?.authorization, 'goal missing frozen authorization');
        assert.equal(state.goal.completed, true);
        assert.equal(state.goal.completionEvidence.length, 1);
        assert(state.goal.completionEvidence.every((item) => item.pass && item.evidence === containsDetail));
      } else {
        assert.equal(state.goal, undefined);
      }
    }

    if (mode !== 'solo') {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const attempts = db.prepare('SELECT * FROM attempts ORDER BY rowid').all();
        const claims = db.prepare('SELECT * FROM claims ORDER BY rowid').all();
        assert.equal(attempts.length, 1);
        assert.equal(attempts[0].state, 'reported');
        assert.equal(attempts[0].stopped, 1);
        assert.equal(attempts[0].accepted, 1);
        assert(attempts[0].child_id);
        assert(attempts[0].evidence.includes(`sha256=${proofHash}`));
        assert.equal(claims.length, 1);
        assert(claims.every((claim) => claim.mode === 'read' && claim.dispatch_id === attempts[0].dispatch_id));
        assert.match(claims[0].path, /proof\.txt$/i);
      } finally { db.close(); }
    }

    const network = readNetwork(networkLog);
    assert(network.every((entry) => entry.kind === 'allowed-loopback' && entry.port === port), `unexpected network entries: ${JSON.stringify(network)}`);
    const assistantMessages = events.filter((event) => event.type === 'message_end' && event.message?.role === 'assistant').map((event) => event.message);
    assert(assistantMessages.length > 0);
    for (const message of assistantMessages) {
      assert.equal(message.provider, 'offline-script');
      assert.equal(message.usage.totalTokens, 0);
    }
    const caseWorkerTurns = provider.observations.workerTurns.filter((entry) => entry.case === name);
    assert.equal(caseWorkerTurns.length, mode === 'solo' ? 0 : 1, 'unexpected worker turn count');
    const caseParentTurns = provider.observations.parentTurns.filter((entry) => entry.case === name);
    assert(caseParentTurns.length >= 1, 'missing parent turn');

    const summary = {
      case: name, outcome: 'pass',
      toolCalls: toolResults.map((event) => event.toolName),
      setupConfirmations, completionConfirmations,
      parentTurns: caseParentTurns.length, workerTurns: caseWorkerTurns.length,
      localConnections: network.length, blockedOutboundAttempts: 0, realModelTokens: 0,
    };
    passed.push(name);
    console.log(JSON.stringify(summary));
  } catch (error) {
    const toolErrors = events.filter((event) => event.type === 'tool_execution_end' && event.isError).map((event) => ({ tool: event.toolName, result: event.result }));
    let ledger = null;
    if (existsSync(dbPath)) {
      try {
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try {
          ledger = {
            attempts: db.prepare('SELECT dispatch_id,task_id,state,stopped,accepted,evidence FROM attempts ORDER BY rowid').all(),
            workflows: db.prepare('SELECT state FROM workflows ORDER BY rowid').all().map((row) => JSON.parse(row.state)),
          };
        } finally { db.close(); }
      } catch (readError) { ledger = { error: String(readError) }; }
    }
    failures.push(name);
    console.log(JSON.stringify({
      case: name, outcome: 'fail', error: String(error?.message || error),
      setupConfirmations: confirmations.filter((item) => item.eventIndex <= setupBoundaryIndex).length,
      completionConfirmations: confirmations.filter((item) => item.eventIndex > setupBoundaryIndex).length,
      confirmations: confirmations.map((item) => ({ eventIndex: item.eventIndex, title: item.title, message: item.message.length > 400 ? `${item.message.slice(0, 400)}…` : item.message })), toolErrors,
      toolCalls: events.filter((event) => event.type === 'tool_execution_end').map((event) => event.toolName),
      workflow: summarizeState(),
      ledgerAttempts: ledger?.attempts ?? null,
      providerError: provider.serverError ? String(provider.serverError) : null,
      eventTrace: events.slice(-30).map((event) => event.type === 'tool_execution_end' ? `tool:${event.toolName}:${Boolean(event.isError)}` : event.type === 'message_end' ? `message_end:${event.message?.role}:${event.message?.customType ?? ''}` : event.type),
      parentTurns: provider.observations.parentTurns.filter((entry) => entry.case === name).length,
      workerTurns: provider.observations.workerTurns.filter((entry) => entry.case === name).length,
      stderr: stderr.slice(-800),
    }));
  } finally {
    signal();
    provider.clearActive();
    await sleep(150);
    provider.clearError();
    blockedOutbound = blockedOutbound.concat(readNetwork(networkLog));
    rmSync(root, { recursive: true, force: true });
  }
}

try {
  console.log(JSON.stringify({ versions }));
  for (const hasPlan of [false, true]) {
    for (const mode of ['solo', 'crew', 'swarm']) {
      for (const hasGoal of [false, true]) await runCase(hasPlan, mode, hasGoal);
    }
  }
  const blocked = blockedOutbound.filter((entry) => entry.kind !== 'allowed-loopback');
  console.log(JSON.stringify({ summary: { total: 12, passed, failed: failures, blockedOutboundAttempts: blocked, realModelTokens: 0 } }));
  if (failures.length || blocked.length) process.exitCode = 1;
} finally {
  await provider.close();
}
