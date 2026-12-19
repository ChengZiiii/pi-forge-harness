import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const arch = path.dirname(fileURLToPath(import.meta.url));
const tmp = process.env.TEMP || os.tmpdir();
const removed = [];
const skipped = [];
const errors = [];

function insideTemp(target) {
  const resolved = path.resolve(target);
  const base = path.resolve(tmp) + path.sep;
  return resolved.startsWith(base) && path.basename(resolved).startsWith("pi-forge-role-config-");
}

function walkArchive(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkArchive(full, out);
    else out.push(path.relative(arch, full).split(path.sep).join("/"));
  }
  return out;
}

for (const name of fs.readdirSync(tmp).sort()) {
  if (!name.startsWith("pi-forge-role-config-")) continue;
  const target = path.join(tmp, name);
  if (!insideTemp(target)) {
    skipped.push({ name, reason: "outside temp or prefix mismatch" });
    continue;
  }
  let stat;
  try {
    stat = fs.lstatSync(target);
  } catch (error) {
    errors.push({ name, stage: "lstat", error: String(error) });
    continue;
  }
  if (!stat.isDirectory()) {
    skipped.push({ name, reason: "not a directory" });
    continue;
  }
  try {
    fs.rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
    removed.push({ name, existsAfter: fs.existsSync(target) });
  } catch (error) {
    errors.push({ name, stage: "remove", error: String(error) });
  }
}

const remaining = fs.readdirSync(tmp).filter((name) => name.startsWith("pi-forge-role-config-"));
const archiveFiles = walkArchive(arch);
const credentialLikeFiles = archiveFiles.filter((f) => /(^|\/)(auth|models)\.json$/i.test(f) || /(^|\/)(credentials?|secrets?)\.(json|txt)$/i.test(f));
const out = {
  cleanedAt: new Date().toISOString(),
  tempBaseLabel: "%TEMP%",
  removed,
  skipped,
  errors,
  remaining,
  credentialsCopiedBackupRemoved: errors.length === 0 && remaining.length === 0 && removed.every((r) => !r.existsAfter),
  archiveCredentialFilesPresent: credentialLikeFiles,
  archiveFileCount: archiveFiles.length,
  note: "Only our pi-forge-role-config-* temp fixture directories were deleted; real ~/.pi was never modified. No credential contents were logged or archived.",
};
fs.writeFileSync(path.join(arch, "evidence", "cleanup.json"), JSON.stringify(out, null, 2) + "\n");
console.log(JSON.stringify(out, null, 2));
if (remaining.length || errors.length || credentialLikeFiles.length) process.exit(1);
