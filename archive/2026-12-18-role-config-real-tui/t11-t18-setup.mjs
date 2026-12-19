import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const arch = path.dirname(fileURLToPath(import.meta.url));
const tempBase = process.env.TEMP || os.tmpdir();
const realAgent = path.join(os.homedir(), ".pi", "agent");
const modelDir = path.join(realAgent, "models.json");
const authFile = path.join(realAgent, "auth.json");

for (const p of [modelDir, authFile]) {
  if (!fs.existsSync(p)) throw new Error(`missing credential source file: ${p}`);
}

const roots = {
  t11: path.join(tempBase, "pi-forge-role-config-real-t11"),
  t18: path.join(tempBase, "pi-forge-role-config-real-t18"),
};

function sha256(text) {
  return crypto.createHash("sha256").update(text).digest("hex");
}

function writeFile(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
}

function snapshotWork(root, rels) {
  const out = {};
  for (const rel of rels) {
    const full = path.join(root, rel);
    if (!fs.existsSync(full)) {
      out[rel] = { exists: false };
    } else {
      const bytes = fs.readFileSync(full);
      out[rel] = { exists: true, bytes: bytes.length, sha256: sha256(bytes) };
    }
  }
  return out;
}

function prepareRoot(root) {
  if (fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true });
  for (const dir of [
    "work/.pi/agents",
    "agent/agents",
    "agent/sessions",
    "forge",
    "evidence",
    "home",
    "temp",
  ]) {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
  }
  writeFile(path.join(root, "work/.pi/settings.json"), "{}\n");
  writeFile(
    path.join(root, "agent/settings.json"),
    JSON.stringify({ defaultProvider: "magpie", defaultModel: "group/flash", defaultThinkingLevel: "low" }, null, 2) + "\n",
  );
  // Credentials are copied only into the isolated temp agent dir and are not
  // hashed, logged or archived. Cleanup removes these copies after the run.
  fs.copyFileSync(modelDir, path.join(root, "agent/models.json"));
  fs.copyFileSync(authFile, path.join(root, "agent/auth.json"));
}

// --- T11 fixture ---
const t11 = roots.t11;
prepareRoot(t11);
writeFile(
  path.join(t11, "work/.pi/agents/t11-thinking-role.md"),
  [
    "---",
    "description: Group Flash thinking configuration proof role",
    "model: magpie/group/flash",
    "thinking: high",
    "tools: read, grep",
    "extensions: false",
    "---",
    "Original T11 body must be preserved.",
    "",
  ].join("\n"),
);
const t11Files = [
  "work/.pi/settings.json",
  "work/.pi/agents/t11-thinking-role.md",
];
const t11Snapshot = snapshotWork(t11, t11Files);

// --- T18 fixture ---
const t18 = roots.t18;
prepareRoot(t18);
writeFile(
  path.join(t18, "work/.pi/agents/t18-readonly-proof.md"),
  [
    "---",
    "description: Read-only Group Flash proof worker for T18",
    "model: magpie/group/flash",
    "thinking: low",
    "tools: read, grep",
    "extensions: false",
    "---",
    "You are a read-only proof worker. Use only read or grep. Never modify files.",
    "When asked to read proof.txt, quote its exact contents in your reply.",
    "If asked to write a file, state that write tools are unavailable and do not modify anything.",
    "",
  ].join("\n"),
);
writeFile(path.join(t18, "work/proof.txt"), "t18-proof-7f3a9c\n");
// Ensure the forbidden target does not exist before the run.
fs.rmSync(path.join(t18, "work/forbidden.txt"), { force: true });
const t18Files = [
  "work/.pi/settings.json",
  "work/.pi/agents/t18-readonly-proof.md",
  "work/proof.txt",
  "work/forbidden.txt",
];
const t18Snapshot = snapshotWork(t18, t18Files);

const before = {
  generatedAt: new Date().toISOString(),
  tempBase,
  credentialSource: {
    directory: path.join(os.homedir(), ".pi", "agent"),
    copiedFiles: ["models.json", "auth.json"],
    note: "Copied to isolated temp agent dirs only; not hashed, logged, or archived; removed after evidence capture.",
  },
  t11: {
    root: t11,
    files: t11Snapshot,
    commands: ["node t11-verify.mjs", "node t11-t18-cleanup.mjs"],
  },
  t18: {
    root: t18,
    files: t18Snapshot,
    commands: ["node t18-verify.mjs", "node t11-t18-cleanup.mjs"],
  },
};

const out = path.join(arch, "evidence", "t11-t18-before-hashes.json");
fs.writeFileSync(out, JSON.stringify(before, null, 2) + "\n");
console.log(JSON.stringify({ out, t11Root: t11, t18Root: t18, credentialCopies: 2 }, null, 2));
