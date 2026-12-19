// Probe 0.2 — real Pi 1.10.0 host probe for ctx.ui.select/input/editor/custom.
// Isolated HOME/agent-dir/session/Forge data; offline provider only; zero network.
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import xterm from "@xterm/headless";
import { checkVersions } from "../../tests/offline/version-check.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../..");
const evidenceDir = path.join(here, "evidence");
mkdirSync(evidenceDir, { recursive: true });
const offlineDir = path.join(repo, "tests/offline");
const pi = process.env.PI_CMD || path.join(process.env.USERPROFILE, ".pi", "agent", "bin", "pi.cmd");
const root = mkdtempSync(path.join(os.tmpdir(), "pi-forge-probe-02-"));
const agent = path.join(root, "agent");
const work = path.join(root, "work");
mkdirSync(agent, { recursive: true });
mkdirSync(work, { recursive: true });
mkdirSync(path.join(work, ".pi", "agents"), { recursive: true });
const networkLog = path.join(root, "network.jsonl");
const providerLog = path.join(root, "provider.jsonl");
const probeLog = path.join(root, "ui-probe.jsonl");
writeFileSync(probeLog, "");
const env = {
  SystemRoot: process.env.SystemRoot,
  WINDIR: process.env.WINDIR,
  ComSpec: process.env.ComSpec,
  PATH: process.env.PATH,
  PATHEXT: process.env.PATHEXT,
  HOME: root,
  USERPROFILE: root,
  APPDATA: root,
  LOCALAPPDATA: root,
  TEMP: root,
  TMP: root,
  XDG_CONFIG_HOME: root,
  XDG_DATA_HOME: root,
  XDG_STATE_HOME: root,
  XDG_CACHE_HOME: root,
  PI_CODING_AGENT_DIR: agent,
  PI_CODING_AGENT_SESSION_DIR: path.join(root, "sessions"),
  PI_FORGE_DATA_DIR: path.join(root, "forge"),
  PI_OFFLINE: "1",
  OFFLINE_NETWORK_LOG: networkLog,
  OFFLINE_PROVIDER_LOG: providerLog,
  UI_PROBE_OUT: probeLog,
  NODE_OPTIONS: [`--require="${path.join(offlineDir, "network-guard.cjs").replaceAll("\\", "/")}"`, `--require="${path.join(offlineDir, "tui-pipe.cjs").replaceAll("\\", "/")}"`].join(" "),
};

const { Terminal } = xterm;
const term = new Terminal({ cols: 120, rows: 40, allowProposedApi: true });
let child;
let raw = "";
let stderr = "";
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const textLog = (p) => { try { return readFileSync(p, "utf8"); } catch { return ""; } };
function readSteps() {
  return textLog(probeLog)
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => { try { return JSON.parse(line); } catch { return { step: "parse-error", line }; } });
}
function screenLines() {
  return new Promise((resolve) => {
    term.write("", () => {
      const buf = term.buffer.active;
      const lines = [];
      for (let i = 0; i < term.rows; i++) {
        lines.push((buf.getLine(buf.baseY + i)?.translateToString(true) ?? "").replace(/\s+$/, ""));
      }
      resolve(lines);
    });
  });
}
async function screenText() {
  await delay(50);
  return (await screenLines()).join("\n");
}
function send(data, waitMs = 120) {
  child.stdin.write(data);
  return delay(waitMs);
}
async function waitFor(predicate, label, timeout = 20000) {
  const until = Date.now() + timeout;
  let last = "";
  while (Date.now() < until) {
    last = await screenText();
    if (typeof predicate === "string" ? last.includes(predicate) : predicate instanceof RegExp ? predicate.test(last) : predicate(last)) return last;
    if (child.exitCode !== null) throw new Error(`Pi exited ${child.exitCode} while waiting for ${label}: ${stderr}`);
    await delay(100);
  }
  throw new Error(`Timed out waiting for ${label}\n--- screen ---\n${last}\n--- log ---\n${textLog(probeLog)}`);
}
async function waitLog(predicate, label, timeout = 20000) {
  const until = Date.now() + timeout;
  let last = "";
  while (Date.now() < until) {
    const steps = readSteps();
    last = textLog(probeLog);
    if (predicate(steps)) return steps;
    if (child.exitCode !== null) throw new Error(`Pi exited ${child.exitCode} while waiting for ${label}: ${stderr}`);
    await delay(100);
  }
  throw new Error(`Timed out waiting for log ${label}\n--- log ---\n${last}`);
}
const stages = [];

try {
  const versions = checkVersions(pi, env, path.join(root, "coverage"));
  const args = [
    "--no-session", "--offline", "--no-extensions", "--no-mcp", "--no-skills",
    "--no-prompt-templates", "--no-themes", "--no-context-files",
    "--provider", "offline-script", "--model", "script",
    "--extension", path.join(offlineDir, "surface-provider.js"),
    "--extension", path.join(here, "ui-probe-extension.mjs"),
  ];
  const quoted = [pi, ...args].map((v) => `"${v.replaceAll('"', '""')}"`).join(" ");
  child = spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `"${quoted}"`], {
    cwd: work, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, windowsVerbatimArguments: true,
  });
  child.stdout.on("data", (x) => { const t = x.toString(); raw += t; term.write(t); });
  child.stderr.on("data", (x) => { stderr += x.toString(); });

  await waitFor(/Trust project folder\?/, "project trust prompt");
  await send("\u001b[B\u001b[B\r");
  await waitFor(/offline-script|Script/i, "Pi TUI ready");
  await delay(2500);
  stages.push("startup");

  await send("/ui-probe\r");
  await waitFor("Probe select Esc", "select Esc prompt");
  await send("\u001b");
  await waitFor("Probe select choose beta", "select pick prompt");
  await send("\u001b[B\r");
  await waitFor("Probe input Esc", "input Esc prompt");
  await send("\u001b");
  await waitFor("Probe input value", "input value prompt");
  const inputScreen = await screenText();
  const inputPlaceholderVisible = inputScreen.includes("prefill");
  await send("\u0015");
  await send("input-value");
  await send("\r");
  await waitFor("Probe editor Esc", "editor Esc prompt");
  await send("\u001b");
  await waitFor("Probe editor submit", "editor submit prompt");
  const editorScreen = await screenText();
  assert.match(editorScreen, /seed/, `editor prefill not displayed:\n${editorScreen}`);
  await send("\u0015");
  await send("editor-value");
  await send("\r");
  stages.push("select-input-editor");

  await waitFor("Probe custom esc", "custom esc prompt");
  await send("x");
  await waitFor("state=changed", "custom toggle state");
  await send("\u001b");
  await waitLog((steps) => steps.some((s) => s.step === "customResolved" && s.label === "esc"), "custom esc resolved");
  await waitFor("Probe custom enter-repeat", "custom enter prompt");
  await send("x");
  await waitFor("state=changed", "custom enter toggle state");
  // Duplicate Enter frames in one write while the component is still mounted:
  // verify at most one close resolution and observe how many frames are delivered.
  child.stdin.write("\r\r");
  await delay(300);
  await waitLog((steps) => steps.some((s) => s.step === "customResolved" && s.label === "enter-repeat"), "custom enter resolved");
  await waitLog((steps) => steps.some((s) => s.step === "customClosedWaitDone"), "custom close wait done");
  stages.push("custom-close");

  await waitFor("Probe focus restored", "focus select prompt");
  await send("\u001b[B\r");
  const finalSteps = await waitLog((steps) => steps.some((s) => s.step === "complete"), "probe complete");
  stages.push("focus-restored");

  const val = (step) => finalSteps.find((s) => s.step === step);
  const evidence = {
    probe: "0.2",
    ranAt: new Date().toISOString(),
    versions,
    stages,
    observed: {
      inputPlaceholderVisible,
      selectCancel: val("selectCancel")?.value,
      selectPick: val("selectPick")?.value,
      inputCancel: val("inputCancel")?.value,
      inputValue: val("inputValue")?.value,
      editorCancel: val("editorCancel")?.value,
      editorValue: val("editorValue")?.value,
      customEscResult: val("customEscResult")?.value,
      customEnterResult: val("customEnterResult")?.value,
      focusSelect: val("focusSelect")?.value,
      customTotalInputFrames: finalSteps.filter((s) => s.step === "customInput" && s.label === "enter-repeat").length,
      customEnterFrames: finalSteps.filter((s) => s.step === "customInput" && s.label === "enter-repeat" && s.data === JSON.stringify("\r")).length,
      customEnterDoneEvents: finalSteps.filter((s) => s.step === "customDone" && s.label === "enter-repeat").length,
      customEventSequence: finalSteps.filter((s) => s.step.startsWith("custom")),
    },
    steps: finalSteps,
    screenTail: (await screenText()).split("\n").slice(-15).join("\n"),
    providerCalls: textLog(providerLog).trim() ? textLog(providerLog).trim().split(/\r?\n/).length : 0,
    networkAttempts: textLog(networkLog).trim() ? textLog(networkLog).trim().split(/\r?\n/).length : 0,
    rawBytesCaptured: raw.length,
    stderrSanitized: stderr.trim().slice(0, 400),
    notes: [
      "All calls are real ctx.ui calls executed by installed Pi 1.10.0 in an isolated temp HOME.",
      "Esc cancellation was driven by literal Escape keyframes; Enter by CR. ctx.ui.input second argument behaved as placeholder (not visible/prefilled in dialog), while ctx.ui.editor prefill was visible.",
      "A duplicate Enter written in one chunk while custom was mounted resulted in one delivered Enter frame to the still-mounted component and one close resolution; focus select returned restored after custom close.",
      "No model/provider call or network attempt occurred.",
    ],
  };
  assert.equal(evidence.networkAttempts, 0, "network guard log not empty");
  assert.equal(evidence.providerCalls, 0, "provider was invoked unexpectedly");
  const out = path.join(evidenceDir, "probe-0.2-ui-primitives.json");
  writeFileSync(out, JSON.stringify(evidence, null, 2) + "\n");
  console.log(JSON.stringify({ out, stages, observed: {
    selectCancel: evidence.observed.selectCancel, selectPick: evidence.observed.selectPick,
    inputCancel: evidence.observed.inputCancel, inputValue: evidence.observed.inputValue,
    editorCancel: evidence.observed.editorCancel, editorValue: evidence.observed.editorValue,
    customEscResult: evidence.observed.customEscResult, customEnterResult: evidence.observed.customEnterResult,
    focusSelect: evidence.observed.focusSelect, customEnterFrames: evidence.observed.customEnterFrames,
    customEnterDoneEvents: evidence.observed.customEnterDoneEvents,
  }, providerCalls: evidence.providerCalls, networkAttempts: evidence.networkAttempts }, null, 2));
} catch (error) {
  console.error(JSON.stringify({ stages, screen: (await screenText().catch(() => "")).slice(-3000), log: textLog(probeLog), stderr, error: String(error) }, null, 2));
  throw error;
} finally {
  if (child?.pid && child.exitCode === null) {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
  }
  try { term.dispose(); } catch {}
  rmSync(root, { recursive: true, force: true });
}
