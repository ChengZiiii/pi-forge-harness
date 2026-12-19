import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const arch = path.dirname(fileURLToPath(import.meta.url));
const evidenceDir = path.join(arch, "evidence");
const iso = path.join(process.env.TEMP || "", "pi-forge-role-config-real-t11");
const work = path.join(iso, "work");
const rolePath = path.join(work, ".pi", "agents", "t11-thinking-role.md");
const settingsPath = path.join(work, ".pi", "settings.json");
const ledgerPath = path.join(iso, "forge", "ledger.sqlite");
const sessionsDir = path.join(iso, "agent", "sessions");

const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok: Boolean(ok), ...(detail !== undefined ? { detail } : {}) });
}
function sha256(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}
function snapshot(file) {
  if (!fs.existsSync(file)) return { exists: false };
  const bytes = fs.readFileSync(file);
  return { exists: true, bytes: bytes.length, sha256: sha256(bytes) };
}
function walkFiles(dir, base = dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, base, out);
    else out.push(path.relative(base, full).split(path.sep).join("/"));
  }
  return out;
}

const before = JSON.parse(fs.readFileSync(path.join(evidenceDir, "t11-t18-before-hashes.json"), "utf8")).t11;
const afterThink = JSON.parse(fs.readFileSync(path.join(evidenceDir, "t11-after-think-save.json"), "utf8"));

// --- First save: thinking only (high -> low), fixed model preserved. ---
const firstRaw = afterThink.raw;
const firstLines = firstRaw.split(/\r?\n/);
check("first-save-thinking-low", firstLines.includes("thinking: low"), firstRaw);
check("first-save-model-preserved", firstLines.includes("model: magpie/group/flash"), firstRaw);
check("first-save-description-preserved", firstLines.includes("description: Group Flash thinking configuration proof role"));
check("first-save-tools-preserved", firstLines.includes("tools: read, grep"));
check("first-save-extensions-preserved", firstLines.includes("extensions: false"));
check("first-save-body-preserved", firstRaw.endsWith("Original T11 body must be preserved.\n"));
check("first-save-exactly-one-thinking-key", firstLines.filter((l) => l.startsWith("thinking:")).length === 1);
check("first-save-exactly-one-model-key", firstLines.filter((l) => l.startsWith("model:")).length === 1);

// --- Second save: model cleared to inherit, thinking kept as low. ---
const roleNow = snapshot(rolePath);
const raw = fs.existsSync(rolePath) ? fs.readFileSync(rolePath, "utf8") : "";
const lines = raw.split(/\r?\n/);
check("final-role-exists", roleNow.exists);
check("final-model-key-cleared", !lines.some((l) => l.startsWith("model:")) && !/\r?\nmodel:/.test(raw), raw);
check("final-thinking-low-retained", lines.includes("thinking: low"), raw);
check("final-description-preserved", lines.includes("description: Group Flash thinking configuration proof role"));
check("final-tools-preserved", lines.includes("tools: read, grep"));
check("final-extensions-preserved", lines.includes("extensions: false"));
check("final-body-preserved", raw.endsWith("Original T11 body must be preserved.\n"));
check("final-exactly-one-thinking-key", lines.filter((l) => l.startsWith("thinking:")).length === 1);
check("final-settings-unchanged", JSON.stringify(snapshot(settingsPath)) === JSON.stringify(before.files["work/.pi/settings.json"]), snapshot(settingsPath));
check("final-only-role-and-settings-under-work", JSON.stringify(walkFiles(work).sort()) === JSON.stringify([".pi/agents/t11-thinking-role.md", ".pi/settings.json"]), walkFiles(work).sort());
check("final-role-changed-from-before", roleNow.sha256 !== before.files["work/.pi/agents/t11-thinking-role.md"].sha256);

// --- Zero model/provider dispatch evidence for config-only T11. ---
let ledgerCounts = {};
let runRows = [];
let ledgerError;
try {
  const db = new DatabaseSync(ledgerPath, { readOnly: true });
  const tables = db
    .prepare("select name from sqlite_master where type='table' order by name")
    .all()
    .map((r) => r.name);
  for (const table of tables) {
    ledgerCounts[table] = db.prepare(`select count(*) as n from "${table}"`).get().n;
  }
  const runs = db.prepare("select run_id, project, generation, owner from runs").all();
  runRows = runs.map((r) => ({
    run_id: r.run_id,
    project: String(r.project ?? "").replace(iso.replace(/\\/g, "/"), "%TEMP%/pi-forge-role-config-real-t11"),
    generation: r.generation,
    has_owner: Boolean(r.owner),
  }));
  db.close();
} catch (error) {
  ledgerError = String(error);
}
check("ledger-readable", !ledgerError, ledgerError);
check("ledger-zero-request-intents", ledgerCounts.request_intents === 0, ledgerCounts.request_intents);
check("ledger-zero-attempts", ledgerCounts.attempts === 0, ledgerCounts.attempts);
check("ledger-zero-messages", ledgerCounts.messages === 0, ledgerCounts.messages);
check("ledger-zero-tasks", ledgerCounts.tasks === 0, ledgerCounts.tasks);
check("ledger-zero-workflows", ledgerCounts.workflows === 0, ledgerCounts.workflows);
check("ledger-zero-receipts", ledgerCounts.receipts === 0, ledgerCounts.receipts);
check("ledger-only-host-run-row", ledgerCounts.runs === 1 && runRows.length === 1 && runRows[0].project.endsWith("/work"), runRows);
const sessionFiles = walkFiles(sessionsDir);
check("no-main-session-request-log", sessionFiles.length === 0, sessionFiles);

const out = {
  task: "T11",
  verificationMethod: "real Windows Terminal TUI run with isolated HOME/agent/forge roots, real Group Flash model catalog, then post-run disk/SQLite verification",
  root: "%TEMP%/pi-forge-role-config-real-t11",
  verifiedAt: new Date().toISOString(),
  model: "magpie/group/flash",
  observed: {
    supportedThinking: ["low", "high", "max"],
    unsupportedThinking: ["off", "minimal", "medium", "xhigh"],
    rejectedOffWarning: "Warning: [thinking] Thinking level \"off\" is not supported by magpie/group/flash; supported: low, high, max.",
    firstSaveReceipt: { version: "a11e502baeb8", reload: "succeeded", effectiveSource: "project", modelStatus: "available" },
    secondSaveReceipt: { version: "2f8ce862a24e", reload: "succeeded", effectiveSource: "project", modelStatus: "inherit" },
    previewThinkingOnly: {
      changedFields: "thinking",
      modelStatus: "available magpie/group/flash — ok",
      thinkingStatus: "supported low [supported: low, high, max]",
    },
    previewInheritUnverified: {
      title: "UNVERIFIED (u to confirm)",
      changedFields: "model",
      modelStatus: "inherit (inherit) — Inherits the parent session model at dispatch.",
      thinkingStatus: "unverified low",
      warningCount: 1,
      warning: "Thinking \"low\" is set without a fixed model; support depends on the inherited model at dispatch.",
      explicitConfirmationKey: "u",
    },
  },
  firstSaveSnapshot: {
    path: "%TEMP%/pi-forge-role-config-real-t11/work/.pi/agents/t11-thinking-role.md",
    bytes: afterThink.bytes,
    sha256: afterThink.sha256,
  },
  finalSnapshot: {
    path: "%TEMP%/pi-forge-role-config-real-t11/work/.pi/agents/t11-thinking-role.md",
    bytes: roleNow.bytes,
    sha256: roleNow.sha256,
    raw,
  },
  beforeSnapshot: before.files["work/.pi/agents/t11-thinking-role.md"],
  zeroModelDispatch: {
    ledgerCounts,
    runRows,
    mainSessionFiles: sessionFiles,
    note: "The single runs row is the host scope registration (project=.../work); request_intents, attempts, messages, tasks, workflows and receipts are all 0. No Pi session request log was written.",
  },
  checks,
  passed: checks.every((c) => c.ok),
  failedChecks: checks.filter((c) => !c.ok),
};
fs.writeFileSync(path.join(evidenceDir, "t11-verification.json"), JSON.stringify(out, null, 2) + "\n");
console.log(JSON.stringify({ passed: out.passed, failedChecks: out.failedChecks, finalSha256: roleNow.sha256, ledgerCounts }, null, 2));
if (!out.passed) process.exit(1);
