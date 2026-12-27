// node tests/offline/workflow-widget.mjs rpc|tui|tui-gaps (after build, Windows Pi)
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import xterm from '@xterm/headless';
import { assertLoopbackOnly, createIsolatedEnv, readJsonl } from './hardened-env.mjs';
import { defaultPi, offlineDir, spawnPiRpc, until } from './rpc-harness.mjs';

const gaps = process.argv[2] === 'tui-gaps';
const mode = gaps ? 'tui' : process.argv[2];
assert(['rpc', 'tui'].includes(mode), 'select rpc or tui');
let server, port, serverFailure, providerRequests = 0;
if (gaps) {
  // The isolated TUI must reach a real scripted model so Goal continuation
  // advances real Pi turns and reaches the durable no-progress boundary.
  server = createServer(async (req, res) => {
    try {
      assert.equal(req.method, 'POST');
      assert.equal(req.url, '/v1/chat/completions');
      let body = ''; for await (const chunk of req) body += chunk;
      const request = JSON.parse(body);
      assert.equal(request.model, 'script');
      providerRequests++;
      const usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write(`data: ${JSON.stringify({ id: `widget-${providerRequests}`, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: { role: 'assistant', content: 'This script model does not choose or authorize workflow actions.' }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: `widget-${providerRequests}`, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage })}\n\n`);
      res.end('data: [DONE]\n\n');
    } catch (error) { serverFailure = error; try { res.writeHead(500); res.end(String(error)); } catch { /* closed response */ } }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
}
const root = mkdtempSync(path.join(offlineDir, '.workflow-widget-'));
const cwd = path.join(root, 'work');
const { env, agent, networkLog } = createIsolatedEnv(root, port ? { port } : {});
const key = 'pi-forge-workflows';
const peers = ['pi-forge-todos', 'pi-forge-workers'];
const args = ['--offline', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates',
  '--no-themes', '--no-context-files', '--no-builtin-tools', '--provider', 'offline-script', '--model', 'script',
  '--extension', path.resolve(offlineDir, '../../dist/index.js'), '--extension', path.join(offlineDir, 'widget-neighbours.mjs')];
const proof = [];
const checks = [{ kind: 'contains', file: 'sample.txt', text: 'fixture' }];
const plan = { goal: 'Read sample', context: 'isolated', approach: 'inspect', tasks: ['Read sample', 'Review'],
  risks: 'none', acceptance: ['fixture present'], checks };
const group = kind => JSON.stringify({ objective: 'Inspect sample', seats: 1, tasks: [{
  id: 'check', description: 'Inspect sample', dependencies: [], claims: [{ path: 'sample.txt', mode: 'read' }],
  ...(kind === 'crew' ? { wave: 1 } : {}), acceptance: plan.acceptance, checks,
}] });
const labels = { Plan: /Plan|计划/i, Goal: /Goal|目标/i, Crew: /Crew|团队|协作/i, Swarm: /Swarm|并行|蜂群/i };
const ratio = /0\s*\/\s*2(?!\d)/;
const paused = /paused|暂停/i;
const turns = /0\s*\/\s*17/;
function matches(lines, names, turnPattern = turns) {
  return lines.length === names.length && names.every(name => lines.some(line => labels[name].test(line)
    && (name === 'Goal' ? turnPattern.test(line) && paused.test(line) : name === 'Plan' ? ratio.test(line) : /\b1\b|1项/.test(line))));
}

function rpcHost(argv) {
  const p = spawnPiRpc({ args: ['--mode', 'rpc', '--approve', ...argv], cwd, env });
  const frames = () => p.uiRequests('setWidget');
  const latest = k => frames().findLast(f => f.widgetKey === k);
  let seq = 0, baseline;
  return {
    async command(message, title) {
      const start = p.records.length, id = `widget-${++seq}`;
      p.send({ id, type: 'prompt', message });
      if (title) {
        const confirmation = await p.waitRecordFrom(start, e => e.type === 'extension_ui_request' && e.method === 'confirm', message);
        assert.match(confirmation.title, title);
        p.respond(confirmation, { confirmed: true });
      }
      assert.equal((await p.waitResponse(id)).success, true);
      if (message === '/goal dashboard') await p.waitRecordFrom(start, e => e.method === 'notify' && /Turns: 0 \/ 17/.test(e.message), 'dashboard');
    },
    async notice(pattern, phase) {
      await until(() => p.uiRequests('notify').some(e => pattern.test(e.message ?? '')), phase);
      proof.push({ phase });
    },
    async expect(names, phase) {
      await until(() => peers.every(k => latest(k)?.widgetLines?.length) && matches(latest(key)?.widgetLines ?? [], names), phase);
      const neighbours = peers.map(k => latest(k).widgetLines);
      assert.match(neighbours[0].join(' '), /TodoNeighbour/);
      assert.match(neighbours[1].join(' '), /Explore/i);
      baseline ??= neighbours;
      assert.deepEqual(neighbours, baseline);
      const lines = latest(key)?.widgetLines ?? [];
      if (names.includes('Goal')) assert.match(lines[0], turns);
      proof.push({ phase, lines, neighbours });
    },
    async close() {
      assert.equal(await p.stop(), 0);
      assert.deepEqual(p.extensionErrors(), []);
      assert.doesNotMatch(p.stderr(), /INVALID_JSON_LINE/);
      const updates = frames().filter(f => f.widgetKey === key);
      for (const [i, f] of updates.entries()) {
        assert.equal(f.widgetPlacement, 'aboveEditor');
        if (!('widgetLines' in f)) continue;
        assert(Array.isArray(f.widgetLines) && f.widgetLines.length > 0 && f.widgetLines.length <= 4);
        for (const line of f.widgetLines) {
          assert(typeof line === 'string' && line.trim());
          assert.doesNotMatch(line, /[\x00-\x1f\x7f-\x9f]|executionAuthorization|sample\.txt/);
        }
        if (i) assert.notDeepEqual(f.widgetLines, updates[i - 1].widgetLines);
      }
      if (updates.length) {
        assert(updates.length >= 3);
        assert.equal(updates.filter(f => !('widgetLines' in f)).length, 1);
        assert(!('widgetLines' in updates.at(-1)));
        const span = frames().slice(frames().indexOf(updates[0]), frames().indexOf(updates.at(-1)) + 1);
        assert(!span.some(f => peers.includes(f.widgetKey) && !f.widgetLines));
      }
      proof.push({ frames: updates.map(({ widgetKey, widgetPlacement, widgetLines }) => ({ widgetKey, widgetPlacement, widgetLines })) });
    },
  };
}

function tuiHost(argv) {
  const terminal = new xterm.Terminal({ cols: 120, rows: 160, allowProposedApi: true });
  const quoted = [defaultPi, ...argv].map(v => `"${v.replaceAll('"', '""')}"`).join(' ');
  const child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoted}"`],
    { cwd, env, windowsHide: true, windowsVerbatimArguments: true });
  child.stdout.setEncoding('utf8').on('data', data => terminal.write(data));
  child.stderr.resume();
  let closed = false, pipeError;
  child.once('close', () => { closed = true; });
  child.once('error', error => { pipeError = error; });
  child.stdin.on('error', error => { pipeError = error; });
  async function visibleUntil(predicate, phase, options) {
    try {
      await until(() => {
        if (pipeError) throw pipeError;
        if (closed || child.exitCode !== null) throw Error(`Pi exited during ${phase}: ${child.exitCode}`);
        return predicate();
      }, phase, options);
    } catch (error) {
      // No raw terminal dump: record only the fixed fixture markers.
      const lines = screen();
      const markers = ['TodoNeighbour', 'WorkerNeighbour', 'Plan', 'Goal', 'Crew', 'Swarm'];
      console.error(JSON.stringify({ phase, visible: markers.filter(m => lines.some(l => l.includes(m))) }));
      throw error;
    }
  }
  // Only the current viewport counts, never scrollback or historical output.
  function screen() {
    const b = terminal.buffer.active;
    return Array.from({ length: terminal.rows }, (_, i) => b.getLine(b.viewportY + i)?.translateToString(true).trim() ?? '').filter(Boolean);
  }
  const ready = visibleUntil(() => {
    const lines = screen();
    return lines.some(line => /offline-script|\bscript\b/i.test(line))
      && lines.some(line => line.includes('TodoNeighbour'))
      && lines.some(line => line.includes('WorkerNeighbour'));
  }, 'Pi ready with mounted neighbours', { timeout: 30000 });
  return {
    ready,
    async command(message, title) {
      await ready;
      child.stdin.write(`\x1b[200~${message}\x1b[201~`); await delay(200);
      child.stdin.write('\r');
      if (title) {
        await visibleUntil(() => screen().some(line => title.test(line)), `confirmation ${title}`);
        child.stdin.write('\r');
        await visibleUntil(() => !screen().some(line => title.test(line)), 'confirmation dismissed');
      }
      if (message === '/goal dashboard') await visibleUntil(() => screen().some(line => /Turns: \d+ \/ \d+/.test(line)), 'dashboard');
      await delay(250);
    },
    async notice(pattern, phase) {
      await visibleUntil(() => screen().some(line => pattern.test(line)), phase);
      proof.push({ phase });
    },
    async absent(pattern, phase) { await visibleUntil(() => !screen().some(line => pattern.test(line)), phase); },
    async visible(pattern, phase) {
      await visibleUntil(() => screen().some(line => pattern.test(line)), phase);
      proof.push({ phase });
    },
    async expect(names, phase, goalStatus, turnPattern = turns) {
      let lines;
      await visibleUntil(() => {
        const visible = screen();
        const a = visible.findLastIndex(l => l.includes('TodoNeighbour'));
        const b = visible.findLastIndex(l => l.includes('WorkerNeighbour'));
        if (a < 0 || b < 0) return false;
        lines = visible.slice(Math.min(a, b) - 5 < 0 ? 0 : Math.min(a, b) - 5, Math.max(a, b) + 7)
          .filter(l => Object.values(labels).some(re => re.test(l)) && (ratio.test(l) || turnPattern.test(l) || /Crew|Swarm/i.test(l)) && !/[{}"]|^\//.test(l));
        if (goalStatus) return lines.length === 1 && labels.Goal.test(lines[0]) && turnPattern.test(lines[0]) && goalStatus.test(lines[0]);
        return matches(lines, names, turnPattern);
      }, phase);
      if (names.includes('Goal')) assert.match(lines[0], turnPattern);
      proof.push({ phase, lines, neighbours: ['TodoNeighbour', 'WorkerNeighbour'] });
    },
    async close(failed) {
      try {
        // Dismiss a pending selector and
        // clear partial input on failure before asking Pi to shut down.
        if (failed && child.exitCode === null && child.stdin.writable) {
          child.stdin.write('');
          await delay(200);
          child.stdin.write('');
          await delay(200);
        }
        if (child.exitCode === null && child.stdin.writable) { child.stdin.write('\x1b[200~/quit\x1b[201~'); await delay(200); child.stdin.write('\r'); }
        // Wait for the pipe handles as well as the cmd.exe exit status.
        await until(() => closed, 'Pi shutdown');
        assert.equal(child.exitCode, 0);
      } catch (shutdownError) {
        if (!closed && child.exitCode === null && child.pid) {
          // Only this invocation's isolated shell and descendants; never kill by name.
          const result = spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'],
            { windowsHide: true, timeout: 5000, stdio: 'ignore' });
          if (result.status !== 0) console.error('Pi fixture tree cleanup failed', result.status);
          await until(() => closed, 'Pi pipe close', { timeout: 5000 })
            .catch(() => console.error('Pi fixture pipes still open'));
        }
        throw shutdownError;
      } finally {
        child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
        terminal.dispose();
      }
    },
  };
}

async function session(id, run) {
  const argv = ['--session-id', id, ...args];
  let failure;
  const host = mode === 'rpc' ? rpcHost(argv) : tuiHost(argv);
  try {
    if (mode === 'rpc') await host.command('/widget-neighbours');
    else await host.ready;
    await run(host);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try { await host.close(Boolean(failure)); }
    catch (error) {
      if (!failure) throw error;
      console.error('Secondary shutdown failure:', error.message);
    }
  }
}

let primaryFailure;
try {
  mkdirSync(cwd);
  if (gaps) {
    mkdirSync(path.join(agent, 'agents'), { recursive: true });
    writeFileSync(path.join(agent, 'agents/widget-reader.md'), [
      '---', 'name: widget-reader', 'description: Read the isolated sample', 'tools: read',
      'model: offline-script/script', 'extensions: false', 'skills: false', '---', 'Read sample.txt only.',
    ].join('\n'));
  }
  writeFileSync(path.join(cwd, 'sample.txt'), 'fixture');
  writeFileSync(path.join(agent, 'settings.json'), JSON.stringify({ defaultProjectTrust: 'always' }));
  writeFileSync(path.join(agent, 'models.json'), JSON.stringify({ providers: { 'offline-script': {
    baseUrl: `http://127.0.0.1:${port ?? 1}/v1`, api: 'openai-completions', apiKey: 'fixture-only',
    models: [{ id: 'script', name: 'Script', reasoning: false, input: ['text'], contextWindow: 32768, maxTokens: 512,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
  } } }));
  if (mode === 'tui') env.NODE_OPTIONS += ` --require="${path.join(offlineDir, 'tui-pipe.cjs').replaceAll('\\', '/')}"`;
  const all = ['Goal', 'Plan', 'Crew', 'Swarm'];
  if (gaps) {
    // Verify the saved definition actually exists in a different session's project catalogue.
    await session('widget-source', async h => {
      await h.command('/plan write dormant ' + JSON.stringify({ plan }));
      await h.expect(['Plan'], 'source draft');
      const proposal = { ...JSON.parse(group('swarm')), kind: 'direct', mode: 'swarm', supervision: 'none', objective: plan.goal };
      proposal.tasks[0].agent = 'widget-reader';
      await h.command('/workflow save dormant plan ' + JSON.stringify(proposal));
      await h.notice(/"dispatched"\s*:\s*false/, 'saved without dispatch');
    });
    await session('widget-budget', async h => {
      await h.command('/workflow list');
      await h.notice(/"definitionId"\s*:\s*"dormant"/, 'unstarted project definition listed');
      await h.expect([], 'catalogue and foreign draft excluded');
      await h.command('/goal write limit ' + JSON.stringify({ description: 'Check sample', checks, maxTurns: 17, maxMinutes: 60 }));
      await h.expect(['Goal'], 'unapproved goal', /unapproved/i);
      await h.command('/goal approve limit', /Workflow goal approve: limit/i);
      // Approval binds the original session model; real Pi turns continue
      // automatically until the durable two-turn no-progress boundary stops them.
      await h.expect(['Goal'], 'automatic continuation stops at no-progress', /blocked: no progress|阻塞：无进展/i, /2\s*\/\s*17/);
      assert.equal(providerRequests, 2, 'expected exactly two automatic Goal turns');
      await delay(1200);
      await h.expect(['Goal'], 'blocked Goal retained without further turns', /blocked: no progress|阻塞：无进展/i, /2\s*\/\s*17/);
      assert.equal(providerRequests, 2, 'blocked Goal must not request more model turns');
      await h.command('/goal dashboard');
      await h.visible(/Status: blocked: no progress/, 'goal dashboard blocked status');
      await h.visible(/Turns: 2 \/ 17/, 'goal dashboard turns');
      await h.visible(/No progress: 2/, 'goal dashboard no-progress count');
      await h.command('/goal discard limit', /Workflow goal discard: limit/i);
      await h.visible(/Goal has usage, evidence or unsettled responsibility/, 'discard refused for used Goal');
      await h.expect(['Goal'], 'used Goal retained', /blocked: no progress/i, /2\s*\/\s*17/);
      await h.command('/goal write unused ' + JSON.stringify({ description: 'Unused', checks, maxTurns: 11 }));
      await h.visible(/Goal unused.*unapproved/i, 'unused draft');
      await h.command('/goal discard unused', /Workflow goal discard: unused/i);
      await h.absent(/Goal unused.*unapproved/i, "unused Goal removed");
      await h.expect(['Goal'], 'unused draft withdrawn, catalogue still excluded', /blocked: no progress/i, /2\s*\/\s*17/);
      assert.equal(providerRequests, 2);
    });
  } else await session('widget-alpha', async h => {
    await h.expect([], 'empty');
    await h.command('/plan write alpha ' + JSON.stringify({ plan }));
    await h.expect(['Plan'], 'draft');
    await h.command('/plan approve alpha run', /Approve and run/i);
    // Freeze dispatch before attaching supervision. Never request an unverified resume.
    await h.command('/plan pause alpha', /Workflow pause: alpha/i);
    await h.command('/goal attach alpha 17 60', /Workflow goal attach: alpha/i);
    await h.notice(/No Goal attached/i, 'unverified Goal attachment rejected');
    await h.expect(['Plan'], 'rejected goal leaves existing Plan');
    for (const kind of ['crew', 'swarm']) {
      await h.command(`/${kind} begin ${kind}-view ${group(kind)}`, new RegExp(`Workflow ${kind} begin: ${kind}-view`, 'i'));
      await h.expect(kind === 'crew' ? ['Plan', 'Crew'] : ['Plan', 'Crew', 'Swarm'], kind);
    }
    await h.command('/crew stop crew-view', /Workflow stop: crew-view/i);
    await h.expect(['Plan', 'Swarm'], 'partial');
    await h.command('/swarm stop swarm-view', /Workflow stop: swarm-view/i);
    await h.expect(['Plan'], 'dispatch still paused');
    await h.command('/plan stop alpha', /Workflow stop: alpha/i);
    await h.expect([], 'withdrawn');
  });
  // A different project session must not inherit outstanding drafts; reopen A without dispatch.
  if (!gaps && mode === 'tui') {
    await session('widget-restore', async h => {
      await h.command('/plan write retained ' + JSON.stringify({ plan }));
      await h.expect(['Plan'], 'retained draft');
    });
    await session('widget-empty', async h => {
      await h.command('/plan list');
      await h.expect([], 'other session');
    });
    await session('widget-restore', async h => {
      await h.expect(['Plan'], 'restored draft');
      await h.command('/plan discard retained', /Workflow discard: retained/i);
      await h.expect([], 'discarded');
    });
  }
  assert.equal(serverFailure, undefined, `local script provider failed: ${String(serverFailure)}`);
  if (gaps) assertLoopbackOnly(networkLog, port);
  else assert.deepEqual(readJsonl(networkLog), []);
} catch (error) {
  primaryFailure = error;
  throw error;
} finally {
  try {
    if (server) {
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
    }
    rmSync(root, { force: true, recursive: true, maxRetries: 4 });
  }
  catch (error) {
    if (!primaryFailure) throw error;
    console.error('Secondary cleanup failure:', error.code, path.basename(root));
  }
}
console.log(JSON.stringify({ mode, gaps, providerRequests, proof, network: gaps ? 'loopback-only' : 0 }));
