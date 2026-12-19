// One-off T03 fixture driver: creates isolated temp projects for untrusted,
// trusted, and host-cwd-vs-process-cwd role-config acceptance. No real ~/.pi.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

const tempRoot = process.env.TEMP || tmpdir();
const here = resolve("archive/2026-12-18-role-config-real-tui");
const evidenceDir = join(here, "evidence");
mkdirSync(evidenceDir, { recursive: true });

const roots = {
  untrusted: join(tempRoot, "pi-forge-role-config-trust-untrusted"),
  trusted: join(tempRoot, "pi-forge-role-config-trust-trusted"),
  hostcwd: join(tempRoot, "pi-forge-role-config-trust-hostcwd"),
};

function reset(dir) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
}
function write(abs, content) {
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, content, "utf8");
}
function role(description, body) {
  return `---\ndescription: ${description}\ntools: read\n---\n${body}\n`;
}
function settings() {
  return "{}\n";
}
function snapshot(label, files) {
  const out = {};
  for (const file of files) {
    const abs = join(roots[label], file);
    out[file] = existsSync(abs)
      ? { exists: true, bytes: readFileSync(abs).byteLength, sha256: createHash("sha256").update(readFileSync(abs)).digest("hex") }
      : { exists: false };
  }
  return out;
}

// Scenario A: untrusted project through the real startup trust prompt.
{
  const iso = roots.untrusted;
  reset(iso);
  const work = join(iso, "work");
  write(join(work, ".pi", "settings.json"), settings());
  write(join(work, ".pi", "agents", "project-only.md"),
    role("Project-only role that must stay hidden while untrusted", "Project-only body must not be read."));
  write(join(work, ".pi", "agents", "shared-role.md"),
    role("Project copy of shared role must stay hidden", "Project shared body must not be read."));
  write(join(iso, "agent", "agents", "global-edit-target.md"),
    role("Global role target for untrusted-project edit proof", "Original body for global edit target."));
  write(join(iso, "agent", "agents", "global-role.md"),
    role("Global role visible while project is untrusted", "Global role body."));
  write(join(iso, "agent", "agents", "shared-role.md"),
    role("Global copy of shared role visible under untrusted project", "Global shared body."));
}

// Scenario B: trusted project through the real startup trust prompt.
{
  const iso = roots.trusted;
  reset(iso);
  const work = join(iso, "work");
  write(join(work, ".pi", "settings.json"), settings());
  write(join(work, ".pi", "agents", "alpha-project-role.md"),
    role("Project role editable after trust decision", "Original project role body."));
  write(join(work, ".pi", "agents", "twin-role.md"),
    role("Project twin role copy", "Project twin body."));
  write(join(iso, "agent", "agents", "global-role.md"),
    role("Global role alongside trusted project", "Global role body."));
  write(join(iso, "agent", "agents", "twin-role.md"),
    role("Global twin role copy", "Global twin body."));
  write(join(iso, "agent", "agents", "global-edit-sentinel.md"),
    role("Global sentinel that must not change when project role is edited", "Global sentinel body."));
}

// Scenario C: host/session cwd differs from process cwd.
{
  const iso = roots.hostcwd;
  reset(iso);
  const host = join(iso, "host");
  const proc = join(iso, "proc");
  write(join(host, ".pi", "settings.json"), settings());
  write(join(host, ".pi", "agents", "host-only.md"),
    role("Host session cwd role that must be shown and writable", "Original host-only body."));
  write(join(host, ".pi", "agents", "host-edit-target.md"),
    role("Host edit target for host-cwd write proof", "Original host edit target body."));
  write(join(iso, "agent", "agents", "global-role.md"),
    role("Global role for host-cwd scenario", "Global role body."));
  write(join(proc, ".pi", "settings.json"), settings());
  write(join(proc, ".pi", "agents", "process-cwd-decoy-role.md"),
    role("Process cwd decoy role that must never be listed or read", "Process decoy body must never be read."));
  // Minimal persisted session header whose stored cwd is the host project,
  // while Pi is launched with process cwd = proc.
  const sessionDir = join(iso, "sessions");
  mkdirSync(sessionDir, { recursive: true });
  const sessionPath = join(sessionDir, "2026-12-18T00-00-00-000Z_t03host.jsonl");
  const header = {
    type: "session",
    version: 3,
    id: "t03-host-cwd",
    timestamp: "2026-12-18T00:00:00.000Z",
    cwd: host,
  };
  writeFileSync(sessionPath, `${JSON.stringify(header)}\n`, "utf8");
}

const before = {
  generatedAt: new Date().toISOString(),
  tempRoot,
  roots,
  untrusted: snapshot("untrusted", [
    "work/.pi/settings.json",
    "work/.pi/agents/project-only.md",
    "work/.pi/agents/shared-role.md",
    "agent/agents/global-edit-target.md",
    "agent/agents/global-role.md",
    "agent/agents/shared-role.md",
    "agent/trust.json",
  ]),
  trusted: snapshot("trusted", [
    "work/.pi/settings.json",
    "work/.pi/agents/alpha-project-role.md",
    "work/.pi/agents/twin-role.md",
    "agent/agents/global-role.md",
    "agent/agents/twin-role.md",
    "agent/agents/global-edit-sentinel.md",
    "agent/trust.json",
  ]),
  hostcwd: snapshot("hostcwd", [
    "host/.pi/settings.json",
    "host/.pi/agents/host-only.md",
    "host/.pi/agents/host-edit-target.md",
    "proc/.pi/settings.json",
    "proc/.pi/agents/process-cwd-decoy-role.md",
    "agent/agents/global-role.md",
    "agent/trust.json",
    "sessions/2026-12-18T00-00-00-000Z_t03host.jsonl",
  ]),
};
writeFileSync(join(evidenceDir, "t03-before-hashes.json"), JSON.stringify(before, null, 2) + "\n", "utf8");
console.log(JSON.stringify({ ok: true, evidence: join(evidenceDir, "t03-before-hashes.json"), roots }, null, 2));
