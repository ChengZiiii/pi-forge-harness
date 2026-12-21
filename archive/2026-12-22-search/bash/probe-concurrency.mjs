// Windows Bash concurrency probe (task 2.6).
//
// Compares Pi native Bash (`createBashToolDefinition`) with Forge Bash
// (`boundedBash`) at concurrency 1/2/4. Every invocation prints a unique
// startup marker; the probe records exit code, combined output (Pi's Bash tool
// merges stdout/stderr, so unexpected text is recorded as observed stderr),
// wall time, throughput and startup errors. It never retries a failed launch.
//
// Run (baseline Forge 0.5.0 archived package):
//   node archive/2026-12-22-search/bash/probe-concurrency.mjs \
//     --label baseline --runs 20 --concurrency 1,2,4
//
// Run (working-tree source, no build; Node 24 transform-types):
//   node --experimental-transform-types \
//     archive/2026-12-22-search/bash/probe-concurrency.mjs \
//     --forge-source src --label post-default --runs 20 --concurrency 1,2,4
//
// Optional: --env-serial off|startup|host sets PI_FORGE_WINDOWS_BASH_SERIAL for
// the Forge invocations (does not affect Pi native). --sleep-ms N keeps each
// shell alive for N ms to measure host-lifetime serialization.

import module from "node:module";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..", "..");
const archivedBaseline = path.join(
  repoRoot,
  "archive",
  "2026-12-21-permissions",
  "workflow-check",
  "b-official-0.5.0",
  "unpacked",
  "package",
  "dist",
  "forge",
  "shell",
  "tool.js",
);

function parseArgs(argv) {
  const options = {
    engines: "native,forge",
    concurrency: "1,2,4",
    runs: 20,
    timeout: 15,
    sleepMs: 0,
    label: "baseline",
    forgeSource: "baseline",
    envSerial: undefined,
    out: undefined,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    const value = argv[i + 1] !== undefined && !argv[i + 1].startsWith("--") ? argv[++i] : true;
    switch (key) {
      case "engines": options.engines = String(value); break;
      case "concurrency": options.concurrency = String(value); break;
      case "runs": options.runs = Number(value); break;
      case "timeout": options.timeout = Number(value); break;
      case "sleep-ms": options.sleepMs = Number(value); break;
      case "label": options.label = String(value); break;
      case "forge-source": options.forgeSource = String(value); break;
      case "env-serial": options.envSerial = String(value); break;
      case "out": options.out = String(value); break;
      default: throw new Error(`Unknown option --${key}`);
    }
  }
  if (!Number.isInteger(options.runs) || options.runs < 1) throw new Error("--runs must be a positive integer");
  if (!Number.isFinite(options.sleepMs) || options.sleepMs < 0) throw new Error("--sleep-ms must be >= 0");
  return options;
}

function sha256File(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function commandVersion(command, args) {
  try {
    const result = spawnSync(command, args, { encoding: "utf8", windowsHide: true, timeout: 8000 });
    const text = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
    return { command, args, status: result.status, text: text.split(/\r?\n/).filter(Boolean).slice(0, 4).join(" | ") };
  } catch (error) {
    return { command, args, error: error instanceof Error ? error.message : String(error) };
  }
}

function readPackageVersion(pkgPath) {
  try { return JSON.parse(readFileSync(pkgPath, "utf8")).version; } catch { return null; }
}

function registerSrcHooks() {
  if (globalThis.__piForgeBashProbeHooks) return;
  globalThis.__piForgeBashProbeHooks = true;
  const srcRoot = pathToFileURL(path.join(repoRoot, "src")).href;
  module.registerHooks({
    resolve(specifier, context, next) {
      if (
        (specifier.startsWith("./") || specifier.startsWith("../"))
        && specifier.endsWith(".js")
        && context.parentURL?.startsWith(srcRoot)
      ) {
        const parent = fileURLToPath(context.parentURL);
        const ts = path.resolve(path.dirname(parent), `${specifier.slice(0, -3)}.ts`);
        if (existsSync(ts)) return { url: pathToFileURL(ts).href, format: "module-typescript", shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
}

async function loadEngineFactory(forgeSource) {
  const sdk = await import("@earendil-works/pi-coding-agent");
  if (!sdk.createBashToolDefinition) throw new Error("Pi createBashToolDefinition unavailable");
  if (forgeSource === "baseline") {
    if (!existsSync(archivedBaseline)) throw new Error(`Archived 0.5.0 baseline not found: ${archivedBaseline}`);
    const mod = await import(pathToFileURL(archivedBaseline).href);
    if (typeof mod.boundedBash !== "function") throw new Error("boundedBash missing from baseline");
    return {
      native: cwd => sdk.createBashToolDefinition(cwd),
      forge: cwd => mod.boundedBash(cwd),
      forgeOrigin: { kind: "archived-0.5.0-dist", path: archivedBaseline, sha256: sha256File(archivedBaseline) },
    };
  }
  if (forgeSource === "src") {
    registerSrcHooks();
    const mod = await import(pathToFileURL(path.join(repoRoot, "src", "forge", "shell", "tool.ts")).href);
    if (typeof mod.boundedBash !== "function") throw new Error("boundedBash missing from src");
    const shellFiles = ["execution.ts", "process.ts", "win-job.ts", "win-serial.ts", "tool.ts"]
      .map(name => path.join(repoRoot, "src", "forge", "shell", name))
      .filter(file => existsSync(file))
      .map(file => ({ file: path.relative(repoRoot, file), sha256: sha256File(file) }));
    return {
      native: cwd => sdk.createBashToolDefinition(cwd),
      forge: cwd => mod.boundedBash(cwd),
      forgeOrigin: { kind: "src", root: path.join(repoRoot, "src", "forge", "shell"), files: shellFiles },
    };
  }
  throw new Error(`Unknown --forge-source: ${forgeSource}`);
}

function environmentInfo(options, forgeOrigin) {
  const bashVersion = commandVersion("bash", ["--version"]);
  return {
    generatedAt: new Date().toISOString(),
    node: process.version,
    platform: process.platform,
    osRelease: os.release(),
    arch: process.arch,
    hostname: os.hostname(),
    cpuModel: os.cpus()?.[0]?.model ?? null,
    cpuCount: os.cpus()?.length ?? null,
    totalMemBytes: os.totalmem(),
    git: commandVersion("git", ["--version"]),
    gitShellPath: commandVersion("git", ["var", "GIT_SHELL_PATH"]),
    bash: bashVersion,
    msys: {
      uname: (() => {
        try {
          const r = spawnSync("bash", ["-c", "uname -a"], { encoding: "utf8", windowsHide: true, timeout: 8000 });
          return `${r.stdout ?? ""}${r.stderr ?? ""}`.trim();
        } catch (error) { return error instanceof Error ? error.message : String(error); }
      })(),
      grep: commandVersion("grep", ["--version"]),
    },
    piCodingAgentVersion: readPackageVersion(path.join(repoRoot, "node_modules", "@earendil-works", "pi-coding-agent", "package.json")),
    forgeOrigin,
    envSerial: process.env.PI_FORGE_WINDOWS_BASH_SERIAL ?? null,
    requestedEnvSerial: options.envSerial ?? null,
    options,
  };
}

function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[rank - 1];
}

function summarize(values) {
  if (values.length === 0) return { count: 0, min: null, median: null, mean: null, p95: null, max: null };
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    count: sorted.length,
    min: Number(sorted[0].toFixed(3)),
    median: Number(median.toFixed(3)),
    mean: Number((sum / sorted.length).toFixed(3)),
    p95: Number(percentile(sorted, 95).toFixed(3)),
    max: Number(sorted.at(-1).toFixed(3)),
  };
}

function resultOutput(result) {
  const structured = result?.structuredContent;
  if (structured && typeof structured.output === "string") {
    return {
      output: structured.output,
      exitCode: typeof structured.exit_code === "number" ? structured.exit_code : null,
      shell: structured.status !== undefined ? {
        status: structured.status,
        reason: structured.reason,
        backend: structured.backend,
        unknown: structured.unknown,
        degraded: structured.degraded,
        serial: structured.serial,
        queueWaitMs: structured.queueWaitMs,
        launchFailure: structured.launchFailure,
      } : undefined,
    };
  }
  const content = Array.isArray(result?.content)
    ? result.content.map(item => (item && typeof item.text === "string" ? item.text : "")).join("")
    : "";
  return { output: content, exitCode: null };
}

function captureError(error) {
  const err = error instanceof Error ? error : new Error(String(error));
  const anyErr = err;
  return {
    name: err.name,
    message: err.message.slice(0, 600),
    code: typeof anyErr.code === "string" ? anyErr.code : undefined,
    syscall: typeof anyErr.syscall === "string" ? anyErr.syscall : undefined,
    errno: typeof anyErr.errno === "number" ? anyErr.errno : undefined,
    outcome: anyErr.outcome && typeof anyErr.outcome === "object" ? {
      exitCode: anyErr.outcome.exitCode ?? null,
      reason: anyErr.outcome.reason,
      unknown: anyErr.outcome.unknown,
      degraded: anyErr.outcome.degraded,
      serial: anyErr.outcome.serial,
      launchFailure: anyErr.outcome.launchFailure,
    } : undefined,
  };
}

async function runOne(engine, tool, ctx, marker, options, callId) {
  const started = performance.now();
  const command = options.sleepMs > 0
    ? `sleep ${(options.sleepMs / 1000).toFixed(3)}; printf '%s' '${marker}'`
    : `printf '%s' '${marker}'`;
  try {
    const result = await tool.execute(callId, { command, timeout: options.timeout }, undefined, undefined, ctx);
    const elapsedMs = performance.now() - started;
    const parsed = resultOutput(result);
    const output = parsed.output ?? "";
    const occurrences = output.split(marker).length - 1;
    const unexpectedText = output.replaceAll(marker, "");
    return {
      marker,
      callId,
      ok: !result?.isError && parsed.exitCode === 0,
      elapsedMs: Number(elapsedMs.toFixed(3)),
      exitCode: parsed.exitCode,
      output: output.slice(0, 800),
      combinedOutput: output.slice(0, 800),
      stderrObserved: unexpectedText.length > 0 ? unexpectedText.slice(0, 400) : "",
      markerOccurrences: occurrences,
      markerMatchedOnce: occurrences === 1,
      shell: parsed.shell,
      error: result?.isError ? { name: "ToolError", message: output.slice(0, 600) } : undefined,
    };
  } catch (error) {
    return {
      marker,
      callId,
      ok: false,
      elapsedMs: Number((performance.now() - started).toFixed(3)),
      exitCode: null,
      output: "",
      combinedOutput: "",
      stderrObserved: "",
      markerOccurrences: 0,
      markerMatchedOnce: false,
      error: captureError(error),
    };
  }
}

async function runGroup(engine, tool, ctx, concurrency, runIndex, options) {
  const started = performance.now();
  const calls = Array.from({ length: concurrency }, (_, slot) => {
    const marker = `BASHSTART-${engine}-c${concurrency}-r${String(runIndex).padStart(2, "0")}-s${slot}-${randomUUID().slice(0, 8)}`;
    return runOne(engine, tool, ctx, marker, options, `probe-${engine}-c${concurrency}-r${runIndex}-s${slot}`);
  });
  const results = await Promise.all(calls);
  const wallMs = performance.now() - started;
  return {
    engine,
    concurrency,
    run: runIndex,
    wallMs: Number(wallMs.toFixed(3)),
    throughputPerSec: Number((concurrency / (wallMs / 1000)).toFixed(4)),
    calls: results,
  };
}

function summarizeGroup(engine, concurrency, runs) {
  const calls = runs.flatMap(run => run.calls);
  const exitCodes = {};
  for (const call of calls) {
    const key = call.exitCode === null || call.exitCode === undefined ? "null" : String(call.exitCode);
    exitCodes[key] = (exitCodes[key] ?? 0) + 1;
  }
  const errorMessages = calls.filter(call => call.error).map(call => call.error.message);
  return {
    engine,
    concurrency,
    runs: runs.length,
    calls: calls.length,
    okCalls: calls.filter(call => call.ok).length,
    failedCalls: calls.filter(call => !call.ok).length,
    exitCodes,
    errorCount: errorMessages.length,
    errorSamples: [...new Set(errorMessages)].slice(0, 8),
    stderrObservedCount: calls.filter(call => call.stderrObserved).length,
    uniqueStartMarkers: calls.filter(call => call.markerMatchedOnce).length,
    markerMismatches: calls.filter(call => !call.markerMatchedOnce).map(call => ({
      marker: call.marker, output: call.output, error: call.error,
    })).slice(0, 8),
    wallMs: summarize(runs.map(run => run.wallMs)),
    throughputPerSec: summarize(runs.map(run => run.throughputPerSec)),
    callElapsedMs: summarize(calls.map(call => call.elapsedMs)),
  };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const engines = options.engines.split(",").map(s => s.trim()).filter(Boolean);
  const levels = options.concurrency.split(",").map(s => Number(s.trim())).filter(n => Number.isInteger(n) && n > 0);
  if (levels.length === 0) throw new Error("--concurrency must list positive integers");

  if (options.envSerial !== undefined) {
    if (options.envSerial === "off" || options.envSerial === "") delete process.env.PI_FORGE_WINDOWS_BASH_SERIAL;
    else process.env.PI_FORGE_WINDOWS_BASH_SERIAL = options.envSerial;
  }

  const factories = await loadEngineFactory(options.forgeSource);
  const cwd = mkdtempSync(path.join(os.tmpdir(), "pi-forge-bash-concurrency-"));
  const ctx = {
    cwd,
    hasUI: false,
    sessionManager: { getSessionId: () => "bash-concurrency-probe", getSessionFile: () => undefined },
  };
  const toolByEngine = {
    native: factories.native(cwd),
    forge: factories.forge(cwd),
  };

  const result = {
    schema: "pi-forge-bash-concurrency-probe@1",
    label: options.label,
    environment: environmentInfo(options, factories.forgeOrigin),
    groups: [],
    runs: [],
  };

  try {
    for (const engine of engines) {
      if (!toolByEngine[engine]) throw new Error(`Unknown engine: ${engine}`);
      for (const concurrency of levels) {
        // Warm-up one command per group; not counted in the 20 measured runs.
        const warmup = await runGroup(engine, toolByEngine[engine], ctx, concurrency, 999, { ...options, sleepMs: 0 });
        result.runs.push({ ...warmup, warmup: true });
        const runs = [];
        for (let run = 0; run < options.runs; run++) {
          const entry = await runGroup(engine, toolByEngine[engine], ctx, concurrency, run, options);
          runs.push(entry);
          result.runs.push(entry);
        }
        const summary = summarizeGroup(engine, concurrency, runs);
        result.groups.push(summary);
        console.log(
          `${engine} c=${concurrency}: runs=${summary.runs} calls=${summary.calls} ok=${summary.okCalls} fail=${summary.failedCalls}`
          + ` exit=${JSON.stringify(summary.exitCodes)} markers=${summary.uniqueStartMarkers}/${summary.calls}`
          + ` wallMedian=${summary.wallMs.median}ms throughputMedian=${summary.throughputPerSec.median}/s`
          + ` stderrNonEmpty=${summary.stderrObservedCount}`,
        );
      }
    }
  } finally {
    try { rmSync(cwd, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  const outFile = options.out
    ? path.resolve(options.out)
    : path.join(here, `concurrency-${options.label}-${options.forgeSource}${options.envSerial ? `-${options.envSerial}` : ""}.json`);
  mkdirSync(path.dirname(outFile), { recursive: true });
  writeFileSync(outFile, `${JSON.stringify(result, null, 2)}\n`);
  console.log(`wrote ${outFile}`);
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
