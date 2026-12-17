'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const assert = require('node:assert/strict');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-capture-'));
try {
  for (const [script, args] of [['adapter-run.cjs', []], ['adapter-plan.mjs', []], ['adapter-dispatch.mjs', []], ['adapter-run.cjs', ['worker', path.join(root, 'worker.json')]]]) {
    const result = spawnSync(process.execPath, [path.join(__dirname, script), ...args], { env: { ...process.env, ADAPTER_CAPTURE_ROOT: root }, encoding: 'utf8', timeout: 100000, windowsHide: true });
    process.stdout.write(result.stdout); process.stderr.write(result.stderr);
    assert.equal(result.status, 0, `${script} failed (signal ${result.signal})`);
  }
} finally { fs.rmSync(root, { recursive: true, force: true }); }
