// VS Code integrated-terminal driver for the real-Pi TUI acceptance leg.
//
// Launches an isolated VS Code profile (own --user-data-dir / --extensions-dir),
// opens the integrated terminal with the real keyboard shortcut, types with
// Chromium Input events (same path as a physical keyboard through xterm.js),
// reads the rendered terminal rows from .xterm-rows, and takes real renderer
// screenshots through Page.captureScreenshot. No OS-level input injection.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const delay = ms => new Promise(r => setTimeout(r, ms));

export const CODE_EXE = 'C:/Users/Soren/AppData/Local/Programs/Microsoft VS Code/Code.exe';

const US_PUNCT = {
  ' ': ['Space', 32], '`': ['Backquote', 192], '~': ['Backquote', 192, 1],
  '-': ['Minus', 189], '_': ['Minus', 189, 1], '=': ['Equal', 187], '+': ['Equal', 187, 1],
  '[': ['BracketLeft', 219], '{': ['BracketLeft', 219, 1], ']': ['BracketRight', 221], '}': ['BracketRight', 221, 1],
  '\\': ['Backslash', 220], '|': ['Backslash', 220, 1], ';': ['Semicolon', 186], ':': ['Semicolon', 186, 1],
  "'": ['Quote', 222], '"': ['Quote', 222, 1], ',': ['Comma', 188], '<': ['Comma', 188, 1],
  '.': ['Period', 190], '>': ['Period', 190, 1], '/': ['Slash', 191], '?': ['Slash', 191, 1],
  '!': ['Digit1', 49, 1], '@': ['Digit2', 50, 1], '#': ['Digit3', 51, 1], '$': ['Digit4', 52, 1],
  '%': ['Digit5', 53, 1], '^': ['Digit6', 54, 1], '&': ['Digit7', 55, 1], '*': ['Digit8', 56, 1],
  '(': ['Digit9', 57, 1], ')': ['Digit0', 48, 1],
};

const SPECIAL = {
  Enter: { key: 'Enter', code: 'Enter', vk: 13 },
  Escape: { key: 'Escape', code: 'Escape', vk: 27 },
  Tab: { key: 'Tab', code: 'Tab', vk: 9 },
  Backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  Delete: { key: 'Delete', code: 'Delete', vk: 46 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  Home: { key: 'Home', code: 'Home', vk: 36 },
  End: { key: 'End', code: 'End', vk: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', vk: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', vk: 34 },
};

function charKey(ch) {
  if (ch in SPECIAL) return { ...SPECIAL[ch], text: undefined };
  if (ch in US_PUNCT) {
    const [code, vk, shift] = US_PUNCT[ch];
    return { key: ch, code, vk, shift: !!shift, text: ch };
  }
  if (/[0-9]/.test(ch)) return { key: ch, code: `Digit${ch}`, vk: ch.charCodeAt(0), text: ch };
  if (/[a-zA-Z]/.test(ch)) {
    const upper = ch.toUpperCase();
    return { key: ch, code: `Key${upper}`, vk: upper.charCodeAt(0), shift: ch !== ch.toLowerCase(), text: ch };
  }
  throw new Error(`unsupported character for key dispatch: ${JSON.stringify(ch)}`);
}

export class VSCodeTerminal {
  constructor({ tmpDir, folder, port = 9531, log = () => {} }) {
    this.tmpDir = tmpDir;
    this.folder = folder;
    this.port = port;
    this.log = log;
    this.userData = path.join(tmpDir, 'userdata');
    this.extDir = path.join(tmpDir, 'extensions');
    this.child = null;
    this.ws = null;
    this.seq = 0;
    this.pending = new Map();
  }

  async launch() {
    mkdirSync(path.join(this.userData, 'User'), { recursive: true });
    mkdirSync(this.extDir, { recursive: true });
    mkdirSync(this.folder, { recursive: true });
    writeFileSync(path.join(this.userData, 'User', 'settings.json'), JSON.stringify({
      'terminal.integrated.gpuAcceleration': 'off',
      'terminal.integrated.screenReaderMode': true,
      'terminal.integrated.fontSize': 12,
      'terminal.integrated.scrollback': 200,
      'terminal.integrated.defaultProfile.windows': 'PowerShell',
      'security.workspace.trust.enabled': false,
      'workbench.startupEditor': 'none',
      'window.restoreWindows': 'none',
      'telemetry.telemetryLevel': 'off',
      'update.mode': 'none',
      'workbench.enableExperiments': false,
    }, null, 2));
    this.child = spawn(CODE_EXE, [
      `--user-data-dir=${this.userData}`, `--extensions-dir=${this.extDir}`,
      `--remote-debugging-port=${this.port}`, '--new-window', '--disable-workspace-trust',
      '--disable-gpu', this.folder,
    ], { stdio: 'ignore', detached: true });
    this.child.unref();
    const deadline = Date.now() + 45000;
    let page = null;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${this.port}/json/list`);
        const targets = await res.json();
        page = targets.find(t => t.type === 'page' && t.url.includes('workbench'));
        if (page) break;
      } catch { /* not up yet */ }
      await delay(250);
    }
    if (!page) throw new Error('VS Code remote debugging page did not appear');
    this.ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { this.ws.onopen = resolve; this.ws.onerror = reject; });
    this.ws.onmessage = ev => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(`CDP ${msg.error.message}`));
        else p.resolve(msg.result);
      }
    };
    // Wait for workbench DOM and dismiss first-run dialogs.
    for (let i = 0; i < 160; i++) {
      const ready = await this.evalJs(`!!document.querySelector('.monaco-workbench')`).catch(() => false);
      if (ready) break;
      await delay(250);
    }
    await delay(2500);
    await this.dismissOnboarding();
    // Open the integrated terminal with the real Ctrl+` shortcut.
    await this.keyChord('`', 'Backquote', 192, 2);
    await this.waitForDom(`!!document.querySelector('.xterm-rows')`, 'integrated terminal open', 15000);
    await delay(800);
    // Maximize the panel for readable screenshots and stable full-screen TUI.
    // Command-palette execution occasionally races the first draw; verify the
    // row count and retry so the Pi TUI always gets the full-height viewport.
    const rowCount = () => this.evalJs(`document.querySelectorAll('.xterm-rows > div').length`).catch(() => 0);
    await this.commandPalette('Toggle Maximized Panel');
    await delay(700);
    for (let attempt = 0; attempt < 3 && (await rowCount()) < 30; attempt++) {
      this.log(`terminal rows=${await rowCount()}, retrying maximize (${attempt + 1})`);
      await this.commandPalette('Toggle Maximized Panel');
      await delay(700);
    }
    const focus = await this.evalJs(`!!document.activeElement?.classList?.contains('xterm-helper-textarea')`);
    if (!focus) await this.evalJs(`document.querySelector('.xterm-helper-textarea')?.focus()`);
    this.log(`VS Code terminal ready (port ${this.port}, rows=${await rowCount()})`);
  }

  async dismissOnboarding() {
    for (let i = 0; i < 10; i++) {
      const action = await this.evalJs(`(() => {
        const visible = e => !!(e && (e.offsetWidth || e.offsetHeight));
        const btn = [...document.querySelectorAll('button,a')].find(b => visible(b) &&
          /^(Get Started|Done|Skip|Continue|Continue without Signing In)$/i.test((b.textContent || '').trim()));
        if (btn) { btn.click(); return 'clicked:' + btn.textContent.trim(); }
        const close = [...document.querySelectorAll('.onboarding-a-close-btn, .codicon-close, [aria-label="Close"], [aria-label="close"]')].find(visible);
        if (close) { close.click(); return 'closed'; }
        return 'none';
      })()`);
      if (action === 'none') break;
      this.log(`onboarding: ${action}`);
      await delay(700);
    }
  }

  async commandPalette(query) {
    await this.keyChord('P', 'KeyP', 80, 2 | 8);
    const open = await this.waitForDom(`!!document.querySelector('.quick-input-widget') && getComputedStyle(document.querySelector('.quick-input-widget')).display !== 'none'`, 'command palette open', 5000).catch(() => false);
    if (!open) return false;
    await delay(250);
    await this.type(query);
    await delay(600);
    // Execute the highlighted match.
    await this.key('Enter');
    return true;
  }

  async evalJs(expression) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(`evaluate failed: ${JSON.stringify(r.exceptionDetails)}`);
    return r.result.value;
  }

  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async waitForDom(expression, label, timeout = 15000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (await this.evalJs(expression).catch(() => false)) return true;
      await delay(150);
    }
    throw new Error(`timed out waiting for DOM: ${label}`);
  }

  async keyChord(key, code, vk, modifiers = 0) {
    const base = { key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers };
    await this.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
    await delay(60);
  }

  async key(name, { modifiers = 0 } = {}) {
    if (name in SPECIAL) {
      const s = SPECIAL[name];
      const base = { key: s.key, code: s.code, windowsVirtualKeyCode: s.vk, nativeVirtualKeyCode: s.vk, modifiers };
      await this.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
      await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
      await delay(55);
      return;
    }
    if (name === 'Space') {
      await this.sendChar(' ');
      return;
    }
    throw new Error(`unknown special key: ${name}`);
  }

  async sendChar(ch) {
    const k = charKey(ch);
    const mods = (k.shift ? 8 : 0);
    const base = {
      key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk, modifiers: mods,
    };
    if (k.text !== undefined) {
      await this.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base, text: k.text, unmodifiedText: k.text });
    } else {
      await this.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
    }
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
    await delay(22);
  }

  async type(text) {
    for (const ch of text) await this.sendChar(ch);
  }

  async ctrl(letter) {
    const upper = letter.toUpperCase();
    await this.keyChord(letter, `Key${upper}`, upper.charCodeAt(0), 2);
  }

  // Read the terminal viewport text rendered by xterm.js.
  async screenText() {
    return await this.evalJs(`document.querySelector('.xterm-rows')?.innerText ?? ''`);
  }

  async screenLines() {
    return (await this.screenText()).split('\n').map(l => l.replace(/\s+$/, ''));
  }

  async waitFor(predicate, label, timeout = 30000, poll = 120) {
    const deadline = Date.now() + timeout;
    let last = '';
    while (Date.now() < deadline) {
      last = await this.screenText().catch(() => '');
      const ok = typeof predicate === 'function' ? predicate(last, last.split('\n')) : typeof predicate === 'string' ? last.includes(predicate) : predicate.test(last);
      if (ok) return last;
      await delay(poll);
    }
    throw new Error(`timed out waiting for ${label}\n--- screen ---\n${last}`);
  }

  async pickOption(matcher, label, { max = 40, timeout = 30000 } = {}) {
    const deadline = Date.now() + timeout;
    const matches = line => typeof matcher === 'string' ? line.includes(matcher) : matcher.test(line);
    for (let i = 0; i <= max; i++) {
      const lines = await this.screenLines();
      const cursor = lines.find(line => /^\s*[→>›]\s/.test(line) && matches(line));
      if (cursor) {
        await this.key('Enter');
        return cursor;
      }
      if (Date.now() > deadline) break;
      await this.key('ArrowDown');
    }
    throw new Error(`could not select option matching ${String(matcher)} (${label})\n${(await this.screenLines()).join('\n')}`);
  }

  async screenshot(file) {
    const r = await this.send('Page.captureScreenshot', { format: 'png' });
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, Buffer.from(r.data, 'base64'));
    return file;
  }

  async close() {
    try { this.ws?.close(); } catch { /* ignore */ }
    if (this.child?.pid) {
      spawnSync('taskkill', ['/PID', String(this.child.pid), '/T', '/F'], { stdio: 'ignore' });
      this.child = null;
    }
    if (this.tmpDir && existsSync(this.tmpDir)) {
      try { rmSync(this.tmpDir, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  }
}
