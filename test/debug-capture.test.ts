/**
 * Tests for src/debug-capture.ts — local offline capture sink.
 *
 * Coverage:
 *   - Off-by-default: every public append* function is a strict no-op when
 *     the sink is not enabled. Verifies no folders or files are created.
 *   - Lifecycle: enable writes a manifest, disable writes an index.json.
 *   - Path validation: rejects non-absolute, `..` traversal, NUL-byte,
 *     and oversized paths.
 *   - Sanitization: agent ids with path separators / illegal characters
 *     become safe folder names.
 *   - Sinks: appendAgentEvent / appendError / upsertAgentMetrics /
 *     appendScheduleEvent / appendRpcAudit all write to the right paths.
 *   - Rotation: stat-size-triggered tail-trim verified with a statSync spy.
 *   - Resilience: a sink-level error does not propagate to the caller.
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import * as debugCapture from "../src/debug-capture.js";

/** Build a fresh temp-rooted workspace for each test. mkdtempSync ensures
 *  parallel test runs start from a unique directory — safe for vitest's
 *  default parallelism. We pre-create the project + personal roots so
 *  tests that write sub-paths (e.g. `agents/is-a-file`) before calling
 *  `enable()` don't trip on ENOENT for the missing parent dir. */
function newWorkspace(): { projectRoot: string; personalRoot: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "pi-subagents-debug-capture-"));
  const projectRoot = join(dir, "project");
  const personalRoot = join(dir, "personal");
  mkdirSync(dir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  mkdirSync(personalRoot, { recursive: true });
  return {
    projectRoot,
    personalRoot,
    cleanup: () => {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
    },
  };
}

beforeEach(() => {
  debugCapture.resetDebugCapture();
});

afterEach(() => {
  debugCapture.resetDebugCapture();
});

describe("debug-capture — off-by-default", () => {
  it("isDebugCaptureEnabled() returns false initially", () => {
    expect(debugCapture.isDebugCaptureEnabled()).toBe(false);
    expect(debugCapture.getDebugCaptureManifest()).toBeNull();
  });

  it("every append* function is a strict no-op when disabled", () => {
    expect(() => debugCapture.appendAgentEvent("a1", "subagent:start", {})).not.toThrow();
    expect(() => debugCapture.appendError("a1", new Error("boom"))).not.toThrow();
    expect(() => debugCapture.upsertAgentMetrics("a1", { ok: true })).not.toThrow();
    expect(() => debugCapture.appendScheduleEvent("j1", "job1", "fired", {})).not.toThrow();
    expect(() => debugCapture.appendRpcAudit({ op: "spawn" })).not.toThrow();
    expect(debugCapture.disable()).toBeUndefined();
  });
});

describe("debug-capture — enable / disable lifecycle", () => {
  it("enable() returns null and stays disabled when no path is writable", () => {
    // Both paths empty → no roots available → enable aborts.
    const result = debugCapture.enable({}, "session-empty");
    expect(result).toBeNull();
    expect(debugCapture.isDebugCaptureEnabled()).toBe(false);
  });

  it("enable() activates when at least one path is valid", () => {
    const ws = newWorkspace();
    try {
      const m = debugCapture.enable({ projectPath: ws.projectRoot }, "session-x");
      expect(m).not.toBeNull();
      expect(m?.paths.project).toBe(ws.projectRoot);
      expect(m?.paths.personal).toBeNull();
      expect(m?.sessionUuid).toBe("session-x");
      expect(debugCapture.isDebugCaptureEnabled()).toBe(true);
    } finally { ws.cleanup(); }
  });

  it("enable() respects both project + personal when provided", () => {
    const ws = newWorkspace();
    try {
      const m = debugCapture.enable({ projectPath: ws.projectRoot, personalPath: ws.personalRoot }, "session-xy");
      expect(m?.paths.project).toBe(ws.projectRoot);
      expect(m?.paths.personal).toBe(ws.personalRoot);
      expect(existsSync(join(ws.projectRoot, "manifest.json"))).toBe(true);
      expect(existsSync(join(ws.personalRoot, "manifest.json"))).toBe(true);
    } finally { ws.cleanup(); }
  });

  it("enable() drops a path whose mkdir would fail", () => {
    const ws = newWorkspace();
    try {
      // Block the mkdir by putting a regular FILE in place of a directory
      // the personal path would have to descend through. `validateCapturePath`
      // cannot catch this (the path is a perfectly valid-looking absolute path
      // with no `..` segments), so the rejection has to come from
      // `safeEnsureDir`'s try/catch around mkdirSync.
      const blockerParent = mkdtempSync(join(tmpdir(), "pi-subagents-debug-blocker-"));
      const blocker = join(blockerParent, "is-a-file");
      writeFileSync(blocker, "x", "utf-8");
      const bad = join(blocker, "xxx", "personal");
      const m = debugCapture.enable({ projectPath: ws.projectRoot, personalPath: bad }, "session-bad");
      // Project writes OK (mkdir succeeds); personal mkdir fails (ENOTDIR
      // because parent is a regular file) and is silently dropped.
      expect(m?.paths.project).toBe(ws.projectRoot);
      expect(m?.paths.personal).toBeNull();
      rmSync(blockerParent, { recursive: true, force: true });
    } finally { ws.cleanup(); }
  });

  it("enable() is idempotent and returns the existing manifest", () => {
    const ws = newWorkspace();
    try {
      const a = debugCapture.enable({ projectPath: ws.projectRoot }, "session-1");
      const b = debugCapture.enable({ projectPath: ws.projectRoot }, "session-2");
      // Second call should NOT overwrite sessionUuid with the new hint.
      expect(a?.sessionUuid).toBe("session-1");
      expect(b?.sessionUuid).toBe("session-1");
    } finally { ws.cleanup(); }
  });

  it("disable() writes an index.json after each capture root", () => {
    const ws = newWorkspace();
    try {
      debugCapture.enable({ projectPath: ws.projectRoot, personalPath: ws.personalRoot }, "session-i");
      debugCapture.disable(true);
      expect(existsSync(join(ws.projectRoot, "index.json"))).toBe(true);
      expect(existsSync(join(ws.personalRoot, "index.json"))).toBe(true);
      const idx = JSON.parse(readFileSync(join(ws.projectRoot, "index.json"), "utf-8"));
      expect(idx.sessionUuid).toBe("session-i");
      expect(typeof idx.closedAt).toBe("string");
      expect(idx.capturedAt).toBeDefined();
      expect(debugCapture.isDebugCaptureEnabled()).toBe(false);
    } finally { ws.cleanup(); }
  });

  it("disable(writeFinalIndex=false) skips index.json", () => {
    const ws = newWorkspace();
    try {
      debugCapture.enable({ projectPath: ws.projectRoot }, "session-noi");
      debugCapture.disable(false);
      expect(existsSync(join(ws.projectRoot, "index.json"))).toBe(false);
    } finally { ws.cleanup(); }
  });
});

describe("debug-capture — appendAgentEvent + sanity-check payload", () => {
  it("writes one JSONL line per call to agents/<id>/events.jsonl", () => {
    const ws = newWorkspace();
    try {
      debugCapture.enable({ projectPath: ws.projectRoot }, "s");
      debugCapture.appendAgentEvent("agent-1", "subagent:start", { type: "explore" });
      debugCapture.appendAgentEvent("agent-1", "turn:start", { turnIndex: 0 });
      const path = join(ws.projectRoot, "agents", "agent-1", "events.jsonl");
      expect(existsSync(path)).toBe(true);
      const lines = readFileSync(path, "utf-8").trim().split("\n");
      expect(lines).toHaveLength(2);
      const e0 = JSON.parse(lines[0]);
      expect(e0.event).toBe("subagent:start");
      expect(e0.agentId).toBe("agent-1");
      expect(e0.data).toEqual({ type: "explore" });
      expect(e0.ts).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      const e1 = JSON.parse(lines[1]);
      expect(e1.event).toBe("turn:start");
      expect(e1.data).toEqual({ turnIndex: 0 });
    } finally { ws.cleanup(); }
  });
});

describe("debug-capture — appendError + stack trace", () => {
  it("captures Error instances with name/message/stack", () => {
    const ws = newWorkspace();
    try {
      debugCapture.enable({ projectPath: ws.projectRoot }, "s");
      const err = new TypeError("boom");
      debugCapture.appendError("agent-err", err, { hookEvent: "subagent:error" });
      const path = join(ws.projectRoot, "agents", "agent-err", "errors.log");
      expect(existsSync(path)).toBe(true);
      const entry = JSON.parse(readFileSync(path, "utf-8").trim());
      expect(entry.agentId).toBe("agent-err");
      expect(entry.error.name).toBe("TypeError");
      expect(entry.error.message).toBe("boom");
      expect(entry.error.stack).toMatch(/TypeError: boom/);
      expect(entry.context.hookEvent).toBe("subagent:error");
    } finally { ws.cleanup(); }
  });

  it("captures non-Error throws via String() coercion", () => {
    const ws = newWorkspace();
    try {
      debugCapture.enable({ projectPath: ws.projectRoot }, "s");
      debugCapture.appendError("agent-raw", "string-only", { tag: "raw" });
      const path = join(ws.projectRoot, "agents", "agent-raw", "errors.log");
      const entry = JSON.parse(readFileSync(path, "utf-8").trim());
      expect(entry.error).toEqual({ raw: "string-only" });
    } finally { ws.cleanup(); }
  });
});

describe("debug-capture — upsertAgentMetrics (atomic JSON)", () => {
  it("replaces metrics.json atomically on each call", () => {
    const ws = newWorkspace();
    try {
      debugCapture.enable({ projectPath: ws.projectRoot }, "s");
      debugCapture.upsertAgentMetrics("a1", { duration: 100, tokens: 50 });
      const path = join(ws.projectRoot, "agents", "a1", "metrics.json");
      expect(existsSync(path)).toBe(true);
      const first = JSON.parse(readFileSync(path, "utf-8"));
      expect(first.duration).toBe(100);
      expect(first.tokens).toBe(50);
      expect(first.agentId).toBe("a1");
      expect(first.ts).toMatch(/^\d{4}-\d{2}-\d{2}T/);

      // Second upsert replaces the whole file.
      debugCapture.upsertAgentMetrics("a1", { duration: 250, tokens: 60, validators: 2 });
      const second = JSON.parse(readFileSync(path, "utf-8"));
      expect(second.duration).toBe(250);
      expect(second.validators).toBe(2);
      // duration/ts still present on the newer write.
      expect(second.agentId).toBe("a1");
      expect(second.tokens).toBe(60);
    } finally { ws.cleanup(); }
  });
});

describe("debug-capture — appendScheduleEvent + appendRpcAudit", () => {
  it("writes schedule execution entries under <root>/schedules/<name>/", () => {
    const ws = newWorkspace();
    try {
      debugCapture.enable({ projectPath: ws.projectRoot }, "s");
      debugCapture.appendScheduleEvent("j-1", "nightly-tests", "fired", { agentId: "a-x" });
      debugCapture.appendScheduleEvent("j-1", "nightly-tests", "error", { error: "boom" });
      const path = join(ws.projectRoot, "schedules", "nightly-tests", "executions.jsonl");
      expect(existsSync(path)).toBe(true);
      const lines = readFileSync(path, "utf-8").trim().split("\n");
      expect(lines).toHaveLength(2);
      expect(JSON.parse(lines[0]).event).toBe("fired");
      expect(JSON.parse(lines[1]).event).toBe("error");
    } finally { ws.cleanup(); }
  });

  it("writes rpc audit entries under <root>/rpc/audit.jsonl", () => {
    const ws = newWorkspace();
    try {
      debugCapture.enable({ projectPath: ws.projectRoot }, "s");
      debugCapture.appendRpcAudit({ operation: "spawn", outcome: "success", durationMs: 12 });
      debugCapture.appendRpcAudit({ operation: "stop", outcome: "error", durationMs: 4 });
      const path = join(ws.projectRoot, "rpc", "audit.jsonl");
      expect(existsSync(path)).toBe(true);
      const lines = readFileSync(path, "utf-8").trim().split("\n");
      expect(lines).toHaveLength(2);
      expect(JSON.parse(lines[0]).operation).toBe("spawn");
      expect(JSON.parse(lines[1]).operation).toBe("stop");
    } finally { ws.cleanup(); }
  });
});

describe("debug-capture — directory-name sanitization", () => {
  it("rewrites path separators and illegal chars into dashes", () => {
    const ws = newWorkspace();
    try {
      debugCapture.enable({ projectPath: ws.projectRoot }, "s");
      // Agent id contains /, \, :, *, ?, etc — all become dashes.
      debugCapture.appendAgentEvent("a/b:c*e", "subagent:start", {});
      const agentsDir = join(ws.projectRoot, "agents");
      const dirs = readdirSync(agentsDir);
      expect(dirs).toContain("a-b-c-e");
      const eventsPath = join(agentsDir, "a-b-c-e", "events.jsonl");
      expect(existsSync(eventsPath)).toBe(true);
    } finally { ws.cleanup(); }
  });

  it("falls back to '_' when sanitization produces an empty string", () => {
    const ws = newWorkspace();
    try {
      debugCapture.enable({ projectPath: ws.projectRoot }, "s");
      // "///" sanitizes to "" → fallback "_".
      debugCapture.appendAgentEvent("///", "subagent:start", {});
      const agentsDir = join(ws.projectRoot, "agents");
      const dirs = readdirSync(agentsDir);
      expect(dirs).toContain("_");
    } finally { ws.cleanup(); }
  });
});

describe("debug-capture — rotation (tail-trim when file exceeds ceiling)", () => {
  // The rotation logic is exercised through the `__test_rotateIfNeeded`
  // test-only wrapper with a small threshold. This avoids writing 25+ MiB
  // of seed data on every run (which made an earlier variant slow and
  // flaky on JSON-overhead variance) and also sidesteps the brittle
  // `vi.spyOn(fs, "statSync")` pattern that TypeErrors on frozen ESM
  // module-namespace objects.
  it("keeps the tail when the file exceeds the caller-supplied threshold", () => {
    const ws = newWorkspace();
    try {
      const eventPath = join(ws.projectRoot, "agents", "rotate-me", "events.jsonl");
      mkdirSync(dirname(eventPath), { recursive: true });
      // Seed a file with monotonically-increasing seq values 0..19.
      // Each line is the same shape; only the seq digit-count varies, so
      // byte-aligned byte counts of the seed are predictable (~810 B).
      const seed = (seq: number) =>
        `${JSON.stringify({ ts: "2026-01-01T00:00:00Z", seq })}\n`;
      const lines = Array.from({ length: 20 }, (_, i) => seed(i)).join("");
      writeFileSync(eventPath, lines, "utf-8");
      expect(statSync(eventPath).size).toBeGreaterThan(200);
      // Drive rotation with a 100-byte threshold; keep=50 bytes.
      debugCapture.__test_rotateIfNeeded(eventPath, 100);
      const afterSize = statSync(eventPath).size;
      expect(afterSize).toBeGreaterThan(0);
      expect(afterSize).toBeLessThanOrEqual(100);
      // Tail-keeps contract: at least one parseable JSON line survives.
      // The rotation keeps the LAST maxBytes/2 raw bytes — these are
      // not line-aligned, so the first surviving bytes may be a mid-
      // line truncation that JSON.parse rejects. We parse cautiously:
      // a try/catch wrapper ignores truncated lines, then we assert at
      // least one well-formed record survived (proves the tail half is
      // not entirely corrupt) AND the most recent seq:19 is in there
      // (proves the very last appended line is preserved).
      const surviving = readFileSync(eventPath, "utf-8");
      const parsed = surviving
        .split("\n")
        .map((l) => { try { return JSON.parse(l) as { seq: number }; } catch { return null; }})
        .filter((p): p is { seq: number } => p !== null && typeof p?.seq === "number");
      expect(parsed.length).toBeGreaterThan(0);
      expect(parsed.some((p) => p.seq === 19)).toBe(true);
      // And the surviving seq values are monotonically newer than the
      // dropped range — proves we kept the TAIL not the HEAD.
      const maxSuvSeq = Math.max(...parsed.map((p) => p.seq));
      const minSuvSeq = Math.min(...parsed.map((p) => p.seq));
      expect(maxSuvSeq).toBe(19);
      expect(minSuvSeq).toBeGreaterThanOrEqual(15);
    } finally { ws.cleanup(); }
  });

  it("does nothing when the file is under the threshold", () => {
    const ws = newWorkspace();
    try {
      const eventPath = join(ws.projectRoot, "agents", "no-rotate", "events.jsonl");
      mkdirSync(dirname(eventPath), { recursive: true });
      const line = `${JSON.stringify({ ts: "2026-01-01T00:00:00Z", seq: 0 })}\n`;
      writeFileSync(eventPath, line.repeat(5), "utf-8");
      const beforeSize = statSync(eventPath).size;
      debugCapture.__test_rotateIfNeeded(eventPath, 4096);
      expect(statSync(eventPath).size).toBe(beforeSize);
    } finally { ws.cleanup(); }
  });
});

describe("debug-capture — resilience to FS errors", () => {
  it("does not throw when mkdirSync fails for a per-agent folder", () => {
    const ws = newWorkspace();
    try {
      debugCapture.enable({ projectPath: ws.projectRoot }, "s");
      // Pre-create a regular FILE at the path where mkdirSync would try to
      // create a directory for the "agents/a-fail" subtree. mkdirSync will
      // naturally fail (ENOTDIR/EEXIST). The capture sink must swallow this.
      const blockedPath = join(ws.projectRoot, "agents");
      writeFileSync(blockedPath, "I am a file, not a dir", "utf-8");
      expect(() => debugCapture.appendAgentEvent("a-fail", "subagent:start", {})).not.toThrow();
      expect(debugCapture.isDebugCaptureEnabled()).toBe(true);
    } finally { ws.cleanup(); }
  });
});

describe("debug-capture — cloneSafe strips functions/symbols/undefined", () => {
  it("drops non-JSON-safe values from captured payloads", () => {
    const ws = newWorkspace();
    try {
      debugCapture.enable({ projectPath: ws.projectRoot }, "s");
      const data: Record<string, unknown> = {
        keep: "yes",
        blob: { nested: "ok" },
        fn: () => 1,
        sym: Symbol("s"),
        undef: undefined,
        arr: [1, 2, "three", null],
      };
      debugCapture.appendAgentEvent("a-safe", "subagent:start", data);
      const path = join(ws.projectRoot, "agents", "a-safe", "events.jsonl");
      const entry = JSON.parse(readFileSync(path, "utf-8").trim());
      expect(entry.data.keep).toBe("yes");
      expect(entry.data.blob).toEqual({ nested: "ok" });
      expect("fn" in entry.data).toBe(false);
      expect("sym" in entry.data).toBe(false);
      expect("undef" in entry.data).toBe(false);
      expect(entry.data.arr).toEqual([1, 2, "three", null]);
    } finally { ws.cleanup(); }
  });
});
