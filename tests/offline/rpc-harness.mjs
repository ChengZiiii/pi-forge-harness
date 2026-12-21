import { spawn, spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const offlineDir = here;
export const defaultPi = process.env.PI_CMD || path.join(process.env.USERPROFILE, '.pi', 'agent', 'bin', 'pi.cmd');

/** Spawn real Pi in RPC mode with a whitelist-isolated environment. */
export function spawnPiRpc({ pi = defaultPi, args, cwd, env, label = 'pi', onEvent }) {
  const quoted = [pi, ...args].map(v => `"${String(v).replaceAll('"', '""')}"`).join(' ');
  const child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoted}"`], {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    windowsVerbatimArguments: true,
  });
  const records = [];
  const stderrChunks = [];
  let buffer = '';
  let closed = false;
  let exitCode;
  let cursor = 0;
  const waiters = new Set();
  const exited = new Promise(resolve => child.on('exit', code => {
    closed = true;
    exitCode = code;
    resolve(code);
    for (const waiter of waiters) waiter.check();
  }));
  child.on('error', error => { stderrChunks.push(String(error)); closed = true; });
  child.stderr.on('data', chunk => { stderrChunks.push(chunk.toString()); });
  const notify = () => {
    for (const waiter of [...waiters]) {
      try { waiter.check(); } catch (error) { waiter.reject(error); }
    }
  };
  child.stdout.on('data', chunk => {
    buffer += chunk.toString();
    let index;
    while ((index = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let event;
      try { event = JSON.parse(line); } catch (error) {
        stderrChunks.push(`INVALID_JSON_LINE:${line}`);
        continue;
      }
      records.push(event);
      try { onEvent?.(event); } catch (error) { stderrChunks.push(`ON_EVENT_ERROR:${error?.stack || error}`); }
    }
    notify();
  });
  function send(value) {
    if (closed) throw new Error(`${label}: stdin closed while sending ${JSON.stringify(value)}`);
    child.stdin.write(JSON.stringify(value) + '\n');
  }
  function respond(event, body) {
    send({ type: 'extension_ui_response', id: event.id, ...body });
    return event.id;
  }
  function waitFor(predicate, description, { timeout = 30000, from = 0 } = {}) {
    return new Promise((resolve, reject) => {
      const check = () => {
        for (let i = cursor; i < records.length; i++) {
          const event = records[i];
          if (predicate(event, i)) {
            cursor = i + 1;
            clearTimeout(timer);
            waiters.delete(waiter);
            resolve(event);
            return false;
          }
        }
        if (closed) {
          clearTimeout(timer);
          waiters.delete(waiter);
          reject(new Error(`${label}: closed while waiting for ${description}\nrecent=${JSON.stringify(records.slice(-20), null, 2)}\nstderr=${stderr()}`));
          return false;
        }
        return true;
      };
      const waiter = { check, reject };
      const timer = setTimeout(() => {
        waiters.delete(waiter);
        reject(new Error(`${label}: timeout waiting for ${description}\nrecent=${JSON.stringify(records.slice(-20), null, 2)}\nstderr=${stderr()}`));
      }, timeout);
      waiters.add(waiter);
      check();
    });
  }
  function waitResponse(id, options = {}) {
    return waitFor(event => event.type === 'response' && event.id === id, `response ${id}`, options);
  }
  /** Wait for a predicate over records at/after an absolute record index. */
  function waitRecordFrom(start, predicate, description, options = {}) {
    const { timeout = 30000 } = options;
    return new Promise((resolve, reject) => {
      const deadline = Date.now() + timeout;
      const tick = () => {
        for (let i = start; i < records.length; i++) {
          if (predicate(records[i], i)) return resolve(records[i]);
        }
        if (closed) return reject(new Error(`${label}: closed while waiting for ${description}\nrecent=${JSON.stringify(records.slice(-20), null, 2)}\nstderr=${stderr()}`));
        if (Date.now() > deadline) return reject(new Error(`${label}: timeout waiting for ${description}\nrecent=${JSON.stringify(records.slice(-20), null, 2)}\nstderr=${stderr()}`));
        setTimeout(tick, 20);
      };
      tick();
    });
  }
  function waitUi(method, options = {}) {
    return waitFor(event => event.type === 'extension_ui_request' && event.method === method, `ui ${method}`, options);
  }
  function waitSettled(options = {}) {
    return waitFor(event => event.type === 'agent_settled', 'agent_settled', options);
  }
  function stderr() {
    return stderrChunks.join('');
  }
  async function stop(timeout = 15000) {
    if (!closed) {
      try { child.stdin.end(); } catch { /* already closed */ }
      try {
        await Promise.race([
          exited,
          new Promise(resolve => setTimeout(resolve, timeout)),
        ]);
      } catch { /* fall through */ }
    }
    if (!closed) {
      try { spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }); } catch { /* best effort */ }
      await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 3000))]);
    }
    return exitCode;
  }
  async function kill() {
    try { spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }); } catch { /* best effort */ }
    await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 3000))]);
  }
  return {
    child,
    records,
    send,
    respond,
    waitFor,
    waitResponse,
    waitRecordFrom,
    waitUi,
    waitSettled,
    waitExit: () => exited,
    stop,
    kill,
    stderr,
    isClosed: () => closed,
    allResponses: () => records.filter(event => event.type === 'response'),
    uiRequests: (method) => records.filter(event => event.type === 'extension_ui_request' && (!method || event.method === method)),
    extensionErrors: () => records.filter(event => event.type === 'extension_error'),
  };
}

/** Wait until predicate over the process records holds, with a hard timeout. */
export async function until(predicate, description, { timeout = 15000, interval = 25 } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, interval));
  }
  throw new Error(`timeout waiting for ${description}`);
}

function visibleWidth(text) {
  let width = 0;
  for (const ch of Array.from(text)) {
    const cp = ch.codePointAt(0) ?? 0;
    const wide =
      (cp >= 0x1100 && cp <= 0x115f) ||
      (cp >= 0x2e80 && cp <= 0xa4cf) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f300 && cp <= 0x1f64f) ||
      (cp >= 0x1f900 && cp <= 0x1f9ff) ||
      (cp >= 0x20000 && cp <= 0x3fffd);
    width += wide ? 2 : 1;
  }
  return width;
}

/** Assert the overview select payload strictly matches the cross-host contract. */
export function assertOverviewPayload(event, { maxLines = 3, maxWidth = 60 } = {}) {
  assert.equal(event.type, 'extension_ui_request');
  assert.equal(event.method, 'select');
  assert.deepEqual(Object.keys(event).sort(), ['id', 'method', 'options', 'title', 'type'], `unexpected select envelope: ${JSON.stringify(Object.keys(event))}`);
  assert.equal(typeof event.id, 'string');
  assert(event.id.length > 0);
  const title = event.title;
  assert.equal(typeof title, 'string');
  const lines = title.split('\n');
  assert(lines.length >= 1 && lines.length <= maxLines, `title lines ${lines.length}`);
  for (const line of lines) {
    // Plain text only: no ANSI/VT/OSC/control bytes.
    assert(!/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/.test(line), `control/escape byte in title line: ${JSON.stringify(line)}`);
    assert(visibleWidth(line) <= maxWidth, `title line exceeds ${maxWidth} columns: ${visibleWidth(line)} ${JSON.stringify(line)}`);
  }
  assert(/^Pi Forge(?: · |$)/.test(lines[0]), `unexpected title prefix: ${JSON.stringify(lines[0])}`);
  const englishOptions = ['Runs', 'Roles', 'Workflows', 'Settings & schedules', 'Health & diagnostics', 'Top widget'];
  const chineseOptions = ['运行管理', '角色', '工作流', '设置与定时任务', '健康检查与诊断', '顶部统计栏'];
  const matchesLanguage = (expected) => JSON.stringify(event.options) === JSON.stringify(expected);
  assert(
    matchesLanguage(englishOptions) || matchesLanguage(chineseOptions),
    `unexpected overview options: ${JSON.stringify(event.options)}`,
  );
  assert.equal(new Set(event.options).size, 6);
  for (const option of event.options) {
    assert.equal(typeof option, 'string');
    assert(option.length > 0 && !/[\r\n\t]/.test(option) && !/[\u001b\u0000-\u001f]/.test(option));
  }
  return { lines };
}
