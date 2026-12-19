import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const arch = path.dirname(fileURLToPath(import.meta.url));
const before = JSON.parse(fs.readFileSync(path.join(arch, "evidence", "t03-before-hashes.json"), "utf8"));
const tempRoot = before.tempRoot;

function sanitize(text) {
  return text.split(tempRoot).join("%TEMP%").split(tempRoot.replaceAll("\\", "/")).join("%TEMP%").replaceAll("\\", "/");
}

function sha256(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function snapshotFile(root, rel) {
  const full = path.join(root, rel);
  if (!fs.existsSync(full)) return { exists: false };
  const bytes = fs.readFileSync(full);
  return { exists: true, bytes: bytes.length, sha256: sha256(bytes) };
}

function listNames(root, relDir) {
  const full = path.join(root, relDir);
  if (!fs.existsSync(full)) return [];
  return fs.readdirSync(full, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name).sort();
}

function readTrust(root) {
  const full = path.join(root, "agent", "trust.json");
  if (!fs.existsSync(full)) return { exists: false, entries: {} };
  const obj = JSON.parse(fs.readFileSync(full, "utf8"));
  const entries = {};
  for (const [key, value] of Object.entries(obj)) entries[sanitize(key)] = value;
  return { exists: true, entries };
}

function scanLogs(root) {
  const dir = path.join(root, "evidence");
  const results = {};
  for (const name of ["network.jsonl", "provider.jsonl"]) {
    const full = path.join(dir, name);
    if (!fs.existsSync(full)) {
      results[name] = { exists: false, bytes: 0, lines: 0 };
    } else {
      const text = fs.readFileSync(full, "utf8");
      results[name] = {
        exists: true,
        bytes: Buffer.byteLength(text),
        lines: text.split(/\r?\n/).filter((line) => line.trim().length > 0).length,
      };
    }
  }
  return results;
}

const agentDirs = {
  untrusted: ["work/.pi/agents", "agent/agents"],
  trusted: ["work/.pi/agents", "agent/agents"],
  hostcwd: ["host/.pi/agents", "proc/.pi/agents", "agent/agents"],
};

const after = {};
const checks = [];
let failed = false;
function check(name, ok, detail) {
  checks.push({ name, ok: Boolean(ok), detail });
  if (!ok) failed = true;
}

for (const key of ["untrusted", "trusted", "hostcwd"]) {
  const root = before.roots[key];
  const beforeFiles = before[key];
  const files = {};
  for (const rel of Object.keys(beforeFiles)) files[rel] = snapshotFile(root, rel);

  const changedAll = Object.keys(beforeFiles).filter((rel) => {
    const a = beforeFiles[rel];
    const b = files[rel];
    return a.exists !== b.exists || a.sha256 !== b.sha256 || a.bytes !== b.bytes;
  });

  const dirs = {};
  const extraAgentFiles = {};
  const missingAgentFiles = {};
  for (const dir of agentDirs[key]) {
    const expected = Object.keys(beforeFiles)
      .filter((rel) => rel.startsWith(`${dir}/`) && !rel.slice(dir.length + 1).includes("/"))
      .map((rel) => rel.slice(dir.length + 1))
      .sort();
    const actual = listNames(root, dir);
    dirs[sanitize(dir)] = actual;
    extraAgentFiles[sanitize(dir)] = actual.filter((name) => !expected.includes(name));
    missingAgentFiles[sanitize(dir)] = expected.filter((name) => !actual.includes(name));
  }

  const trust = readTrust(root);
  const logs = scanLogs(root);

  after[key] = {
    files,
    changedFiles: changedAll,
    agentDirs: dirs,
    extraAgentFiles,
    missingAgentFiles,
    trust,
    logs,
  };
}

const u = after.untrusted;
const uRoleChanges = u.changedFiles.filter((rel) => rel !== "agent/trust.json");
check("untrusted: only global target role file changed", JSON.stringify(uRoleChanges) === JSON.stringify(["agent/agents/global-edit-target.md"]), uRoleChanges);
check("untrusted: project role files unchanged", ["work/.pi/agents/project-only.md", "work/.pi/agents/shared-role.md"].every((rel) => !u.changedFiles.includes(rel)), u.changedFiles);
check("untrusted: other global role files unchanged", ["agent/agents/global-role.md", "agent/agents/shared-role.md"].every((rel) => !u.changedFiles.includes(rel)), u.changedFiles);
check("untrusted: no project agent files added or removed", Object.values(u.extraAgentFiles).every((arr) => arr.length === 0) && Object.values(u.missingAgentFiles).every((arr) => arr.length === 0), { extra: u.extraAgentFiles, missing: u.missingAgentFiles });
check("untrusted: trust decision saved false for project work dir", Object.values(u.trust.entries).length === 1 && Object.values(u.trust.entries)[0] === false, u.trust);
check("untrusted: zero network/provider log entries", Object.values(u.logs).every((l) => l.lines === 0), u.logs);
const untrustedEdited = fs.readFileSync(path.join(before.roots.untrusted, "agent/agents/global-edit-target.md"), "utf8");
check("untrusted: edited global description persisted", untrustedEdited.includes("description: edited global description under untrusted project") && untrustedEdited.includes("Original body for global edit target.") && !untrustedEdited.includes("\r\n"), untrustedEdited.replaceAll("\r\n", "<CRLF>"));

const t = after.trusted;
const tRoleChanges = t.changedFiles.filter((rel) => rel !== "agent/trust.json");
check("trusted: only project alpha role file changed", JSON.stringify(tRoleChanges) === JSON.stringify(["work/.pi/agents/alpha-project-role.md"]), tRoleChanges);
check("trusted: project twin and global roles unchanged", ["work/.pi/agents/twin-role.md", "agent/agents/global-role.md", "agent/agents/twin-role.md", "agent/agents/global-edit-sentinel.md"].every((rel) => !t.changedFiles.includes(rel)), t.changedFiles);
check("trusted: no agent files added or removed", Object.values(t.extraAgentFiles).every((arr) => arr.length === 0) && Object.values(t.missingAgentFiles).every((arr) => arr.length === 0), { extra: t.extraAgentFiles, missing: t.missingAgentFiles });
check("trusted: trust decision saved true for project work dir", Object.values(t.trust.entries).length === 1 && Object.values(t.trust.entries)[0] === true, t.trust);
check("trusted: zero network/provider log entries", Object.values(t.logs).every((l) => l.lines === 0), t.logs);
const trustedEdited = fs.readFileSync(path.join(before.roots.trusted, "work/.pi/agents/alpha-project-role.md"), "utf8");
check("trusted: edited project description persisted", trustedEdited.includes("description: edited project description after trusted decision") && trustedEdited.includes("Original project role body."), trustedEdited.replaceAll("\r\n", "<CRLF>"));

const h = after.hostcwd;
const hRoleChanges = h.changedFiles.filter((rel) => rel !== "sessions/2026-12-18T00-00-00-000Z_t03host.jsonl");
check("hostcwd: only host session project role file changed", JSON.stringify(hRoleChanges) === JSON.stringify(["host/.pi/agents/host-edit-target.md"]), hRoleChanges);
check("hostcwd: host-only, proc decoy and global role unchanged", ["host/.pi/agents/host-only.md", "proc/.pi/agents/process-cwd-decoy-role.md", "agent/agents/global-role.md"].every((rel) => !h.changedFiles.includes(rel)), h.changedFiles);
check("hostcwd: no host/proc/global agent files added or removed", Object.values(h.extraAgentFiles).every((arr) => arr.length === 0) && Object.values(h.missingAgentFiles).every((arr) => arr.length === 0), { extra: h.extraAgentFiles, missing: h.missingAgentFiles });
check("hostcwd: zero network/provider log entries", Object.values(h.logs).every((l) => l.lines === 0), h.logs);
const workerSession = fs.readFileSync(path.join(before.roots.hostcwd, "sessions/2026-12-18T00-00-00-000Z_t03host.jsonl"), "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line));
check("hostcwd: session header keeps host cwd", workerSession[0]?.type === "session" && sanitize(workerSession[0].cwd).endsWith("/pi-forge-role-config-trust-hostcwd/host"), sanitize(workerSession[0]?.cwd ?? ""));
const sessionEventTypes = workerSession.slice(1).map((e) => e.type);
check("hostcwd: session appended only startup model/thinking events", sessionEventTypes.every((type) => type === "model_change" || type === "thinking_level_change"), sessionEventTypes);
const hostEdited = fs.readFileSync(path.join(before.roots.hostcwd, "host/.pi/agents/host-edit-target.md"), "utf8");
check("hostcwd: edited host-project description persisted", hostEdited.includes("description: edited host session project role description") && hostEdited.includes("Original host edit target body."), hostEdited.replaceAll("\r\n", "<CRLF>"));

const output = {
  generatedAt: new Date().toISOString(),
  source: "evidence/t03-before-hashes.json",
  sanitizeNote: `${tempRoot} replaced with %TEMP%; backslashes normalized to / in paths`,
  after,
  checks,
  passed: !failed,
  d6: {
    task: "T03",
    missingLeg: "live mid-edit project trust revocation inside one real Pi TUI modal session",
    reason: "Stable Pi CLI 1.10.0 exposes no live trust mutation while the role editor holds the modal UI. Startup trust prompt runs before TUI (main.js:644-697); /trust only saves a decision for next start and does not mutate live settingsManager.projectTrusted (interactive-mode.js:2810,4669-4685); /reload preserves trust (agent-session.js:3159-3200, settings-manager.js:351-390, resource-loader.js:383-390).",
    coverage: [
      "test/role-target.test.ts:72 rejects untrusted project content and excludes it from listing",
      "test/role-store.test.ts:176-186 trust-changed and untrusted-project write guards",
      "test/role-operations.test.ts:195 stale preview after host context change; project trust move cannot save",
      "test/role-operations.test.ts:573-623 untrusted guards for delete/reset/enable/disable/builtin",
      "test/role-config-ui.test.ts:376-401 new-role flow offers only Global when untrusted",
      "test/role-config-ui.test.ts:669-703 confirmation invalidated when trust/cwd changes after preview",
    ],
    rerun: "Launch isolated HOME with startup prompt selecting Do not trust (or CLI --no-approve / trust.json false), repeat untrusted scenario; to exercise stale confirmation, enter preview, exit modal, save trust=false for project in isolated trust.json, restart and confirm old preview path is rejected/reread required.",
  },
};

const outPath = path.join(arch, "evidence", "t03-verification.json");
fs.writeFileSync(outPath, JSON.stringify(output, null, 2) + "\n");
console.log(JSON.stringify({ outPath, passed: output.passed, failedChecks: checks.filter((c) => !c.ok) }, null, 2));
if (failed) process.exit(1);
