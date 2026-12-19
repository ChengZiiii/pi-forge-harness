// Probe 0.4 — Windows temp-directory race/boundary probe for RoleStore.
// Exercises real NTFS temp paths: same-name create, in-process serialization,
// external update races, occupied file, junction, case alias, update/delete race.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../..");
const evidenceDir = path.join(here, "evidence");
mkdirSync(evidenceDir, { recursive: true });
const dist = (p) => pathToFileURL(path.join(repo, "dist", p)).href;
const { resolveRoleEnvironment, resolveRoleTarget, roleTargetKey, targetsReferToSameFile } =
  await import(dist("forge/pool/role-target.js"));
const {
  createRoleFile,
  updateRoleFile,
  deleteRoleFile,
  readRoleFile,
  waitForRoleStoreIdle,
} = await import(dist("forge/pool/role-store.js"));

const sha = (s) => createHash("sha256").update(s).digest("hex");
const root = mkdtempSync(path.join(os.tmpdir(), "pi-forge-probe-04-"));
const work = path.join(root, "project");
const agentsRoot = path.join(work, ".pi", "agents");
const globalRoot = path.join(root, "global-agents");
const agentDir = path.join(root, "agent-dir");
mkdirSync(agentsRoot, { recursive: true });
mkdirSync(globalRoot, { recursive: true });

function makeEnv(overrides = {}) {
  const env = resolveRoleEnvironment(
    { cwd: work, sessionManager: { getCwd: () => work }, isProjectTrusted: () => true },
    { cwd: work, agentDir, projectTrusted: true },
  );
  env.projectAgentsDir = overrides.projectAgentsDir ?? agentsRoot;
  env.globalAgentsDir = overrides.globalAgentsDir ?? globalRoot;
  return env;
}
const env = makeEnv();
const content = (label) => `---\ndescription: ${label}\ntools: read\n---\n${label} body\n`;
function listTemps(dir = agentsRoot) {
  return existsSync(dir) ? readdirSync(dir).filter((n) => n.endsWith(".tmp")) : [];
}
async function capture(task) {
  try {
    const value = await task();
    return { ok: true, value };
  } catch (error) {
    return {
      ok: false,
      error: {
        name: error?.name,
        code: error?.code,
        message: error?.message,
        currentVersion: error?.currentVersion,
      },
    };
  }
}
async function readState(dir, name) {
  const file = path.join(dir, `${name}.md`);
  if (!existsSync(file)) return { exists: false, temps: listTemps(dir) };
  const raw = readFileSync(file, "utf8");
  return { exists: true, sha256: sha(raw), raw, temps: listTemps(dir) };
}

const results = {};
const boundaryNotes = [];

// 1. Concurrent same-name create: exactly one winner, one exists error.
{
  const name = "race-create";
  const target = resolveRoleTarget(env, name, "project");
  const [a, b] = await Promise.all([
    capture(() => createRoleFile({ env, target, content: content("create A") })),
    capture(() => createRoleFile({ env, target, content: content("create B") })),
  ]);
  const state = await readState(agentsRoot, name);
  results["same-name-concurrent-create"] = {
    first: a, second: b,
    state,
    oneWinnerOneExists:
      [a, b].filter((r) => r.ok && r.value.status === "written").length === 1 &&
      [a, b].filter((r) => !r.ok && r.error.code === "exists").length === 1,
    tempLeftovers: state.temps.length,
  };
}

// 2. Two concurrent updates from the same baseline version: serialized by lock.
{
  const name = "race-update";
  const target = resolveRoleTarget(env, name, "project");
  const created = await createRoleFile({ env, target, content: content("update base") });
  const [a, b] = await Promise.all([
    capture(() => updateRoleFile({ env, target, expectedVersion: created.version, content: content("update A") })),
    capture(() => updateRoleFile({ env, target, expectedVersion: created.version, content: content("update B") })),
  ]);
  const state = await readState(agentsRoot, name);
  results["in-process-concurrent-update"] = {
    first: a, second: b, state,
    oneWinnerOneConflict:
      [a, b].filter((r) => r.ok && r.value.status === "written").length === 1 &&
      [a, b].filter((r) => !r.ok && r.error.code === "version-conflict").length === 1,
    tempLeftovers: state.temps.length,
  };
}

// 3. External change before update (version check protects external bytes).
{
  const name = "external-change";
  const target = resolveRoleTarget(env, name, "project");
  const created = await createRoleFile({ env, target, content: content("external base") });
  const externalRaw = content("external writer");
  writeFileSync(target.path, externalRaw, "utf8");
  const update = await capture(() =>
    updateRoleFile({ env, target, expectedVersion: created.version, content: content("stale draft") }),
  );
  const state = await readState(agentsRoot, name);
  results["external-change-before-update"] = {
    update, state,
    externalPreserved: state.raw === externalRaw,
    conflict: !update.ok && update.error.code === "version-conflict",
  };
}

// 4. External atomic replacement before delete: stale version blocks delete.
{
  const name = "external-replace-delete";
  const target = resolveRoleTarget(env, name, "project");
  const created = await createRoleFile({ env, target, content: content("delete base") });
  const replacement = path.join(agentsRoot, `.${name}.external.tmp`);
  writeFileSync(replacement, content("external replacement"), "utf8");
  renameSync(replacement, target.path);
  const del = await capture(() => deleteRoleFile({ env, target, expectedVersion: created.version }));
  const state = await readState(agentsRoot, name);
  results["external-replace-before-delete"] = {
    deleteResult: del, state,
    replacementPreserved: state.exists && state.raw === content("external replacement"),
    conflict: !del.ok && del.error.code === "version-conflict",
  };
}

// 5. Occupied file by another process using FileShare.None.
{
  const name = "occupied-file";
  const target = resolveRoleTarget(env, name, "project");
  const original = content("occupied base");
  const created = await createRoleFile({ env, target, content: original });
  const ready = path.join(root, "lock-ready.txt");
  const psScript = `
$fs = [System.IO.File]::Open('${target.path.replaceAll("'", "''")}', [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
Set-Content -LiteralPath '${ready.replaceAll("'", "''")}' -Value 'ready'
Start-Sleep -Seconds 30
$fs.Close()
`;
  const locker = spawn(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", psScript],
    { windowsHide: true, stdio: "ignore" },
  );
  const until = Date.now() + 10000;
  while (!existsSync(ready) && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
  const locked = existsSync(ready);
  const update = locked
    ? await capture(() =>
        updateRoleFile({ env, target, expectedVersion: created.version, content: content("occupied draft") }),
      )
    : { skipped: true, reason: "locker did not become ready" };
  const tempAfterAttempt = listTemps(agentsRoot);
  let rawReadError;
  let rawDuringLock;
  try {
    rawDuringLock = existsSync(target.path) ? readFileSync(target.path, "utf8") : undefined;
  } catch (error) {
    rawReadError = { code: error?.code, message: error?.message };
  }
  // Release the exclusive handle and verify recovery.
  if (locker.pid) {
    spawnSync("taskkill", ["/pid", String(locker.pid), "/T", "/F"], { windowsHide: true });
  }
  await new Promise((r) => setTimeout(r, 250));
  const rawAfterRelease = existsSync(target.path) ? readFileSync(target.path, "utf8") : undefined;
  const recovery = locked
    ? await capture(() =>
        updateRoleFile({ env, target, expectedVersion: created.version, content: content("occupied recovered") }),
      )
    : { skipped: true };
  const after = await readState(agentsRoot, name);
  results["occupied-file"] = {
    locked,
    update,
    rawReadError,
    originalIntactAfterRelease: rawAfterRelease === original,
    tempAfterAttempt,
    recovery,
    finalState: after,
    tempLeftovers: after.temps.length,
  };
  if (!locked) boundaryNotes.push("Occupied-file probe could not establish the exclusive locker; result is marked skipped.");
  else boundaryNotes.push("FileShare.None occupied-file attempt observed; see update.error and intact original; recovery after lock release documented.");
}

// 6. Junction reparse point rejection (root junction and existing target through junction).
{
  const junctionBase = path.join(root, "junction-case");
  const realAgents = path.join(root, "junction-real-agents");
  const projectDir = path.join(junctionBase, ".pi");
  mkdirSync(realAgents, { recursive: true });
  mkdirSync(projectDir, { recursive: true });
  const linkRoot = path.join(projectDir, "agents");
  const mk = spawnSync(
    "powershell.exe",
    [
      "-NoProfile", "-NonInteractive", "-Command",
      `New-Item -ItemType Junction -Path '${linkRoot.replaceAll("'", "''")}' -Target '${realAgents.replaceAll("'", "''")}' | Out-Null`,
    ],
    { encoding: "utf8", windowsHide: true },
  );
  const junctionCreated = existsSync(linkRoot) && lstatSync(linkRoot).isSymbolicLink();
  const junctionEnv = makeEnv({ projectAgentsDir: linkRoot });
  const createTarget = resolveRoleTarget(junctionEnv, "junction-role", "project");
  const createTry = junctionCreated
    ? await capture(() => createRoleFile({ env: junctionEnv, target: createTarget, content: content("junction") }))
    : { skipped: true };
  // Pre-existing file inside the real target; resolve through junction and try update.
  const realFile = path.join(realAgents, "junction-existing.md");
  writeFileSync(realFile, content("junction existing base"), "utf8");
  const existingTarget = resolveRoleTarget(junctionEnv, "junction-existing", "project");
  const updateTry = junctionCreated
    ? await capture(async () => {
        const read = await readRoleFile(junctionEnv, existingTarget);
        return updateRoleFile({
          env: junctionEnv, target: existingTarget,
          expectedVersion: read.version, content: content("junction update"),
        });
      })
    : { skipped: true };
  results["junction-rejection"] = {
    mkExit: mk.status,
    junctionCreated,
    lstatIsSymbolicLink: existsSync(linkRoot) ? lstatSync(linkRoot).isSymbolicLink() : null,
    createTargetIssue: createTarget.issue,
    createAttempt: createTry,
    existingTargetIssue: existingTarget.issue,
    updateAttempt: updateTry,
    realFileUnchanged: existsSync(realFile) ? readFileSync(realFile, "utf8") === content("junction existing base") : false,
    externalDirEntries: existsSync(realAgents) ? readdirSync(realAgents) : [],
  };
}

// 7. Case alias on Windows: same canonical target key, create alias blocked, update via alias works.
{
  const name = "CaseRole";
  const aliasName = "caserole";
  const target = resolveRoleTarget(env, name, "project");
  const alias = resolveRoleTarget(env, aliasName, "project");
  const created = await createRoleFile({ env, target, content: content("case base") });
  const duplicateCreate = await capture(() =>
    createRoleFile({ env, target: alias, content: content("case duplicate") }),
  );
  const aliasRead = await readRoleFile(env, alias);
  const aliasUpdate = await capture(() =>
    updateRoleFile({
      env, target: alias, expectedVersion: aliasRead.version, content: content("case updated"),
    }),
  );
  const state = await readState(agentsRoot, name);
  const entries = readdirSync(agentsRoot).filter((n) => n.toLowerCase() === "caserole.md");
  results["case-alias"] = {
    targetKey: target.key,
    aliasKey: alias.key,
    keyEqual: target.key === alias.key,
    sameFileHelper: targetsReferToSameFile(target, alias),
    targetRealPath: target.realPath,
    aliasRealPath: alias.realPath,
    duplicateCreate,
    aliasUpdate,
    state,
    matchingEntries: entries,
    tempLeftovers: state.temps.length,
  };
}

// 8. Concurrent update vs delete from same baseline.
{
  const name = "race-update-delete";
  const target = resolveRoleTarget(env, name, "project");
  const created = await createRoleFile({ env, target, content: content("update-delete base") });
  const [u, d] = await Promise.all([
    capture(() => updateRoleFile({ env, target, expectedVersion: created.version, content: content("update wins?") })),
    capture(() => deleteRoleFile({ env, target, expectedVersion: created.version })),
  ]);
  const state = await readState(agentsRoot, name);
  results["concurrent-update-delete"] = {
    update: u, delete: d, state,
    exactlyOneSuccess: [u, d].filter((r) => r.ok).length === 1,
    tempLeftovers: state.temps.length,
  };
}

await waitForRoleStoreIdle();
const evidence = {
  probe: "0.4",
  ranAt: new Date().toISOString(),
  root: root.replaceAll("\\", "/"),
  platform: process.platform,
  release: os.release(),
  results,
  boundaries: {
    guaranteed:
      [
        "In-process operations for the same normalized target key serialize through withRoleStoreLock.",
        "Create uses exclusive open('wx') after existence recheck; never overwrites an existing copy.",
        "Update rechecks environment, target identity, roots/reparse points, raw-byte version before and immediately before same-directory temp rename; verify-after-write detects mismatches.",
        "External changes/replacements detected through raw SHA-256 version baseline produce version-conflict and preserve external bytes.",
        "Windows junction/reparse points at root are rejected through lstat/realpath checks; case aliases normalize to the same key/full path.",
        "Failure paths clean unique .tmp files and re-verify or report failure without truncating original file.",
      ],
    notGuaranteed:
      [
        "No OS-level cross-process lock or kernel compare-and-swap transaction; a non-cooperating process could race between the last version recheck and rename/unlink (small TOCTOU window), and cross-process writers must rely on version-conflict detection plus retry.",
        "No durability guarantee across power loss beyond FileHandle.sync on temp content (read-back verification is application-level; directory metadata sync is not separately forced).",
        "No guarantee for network filesystems/cloud-sync placeholder behavior or permission/ACL denial classification beyond surfacing a RoleStoreError carrying the underlying filesystem error message.",
        "Symlink creation may require Windows privileges; junction behavior tested as the available reparse-point case. A reparse-point swap between final lstat and open/rename is not prevented by Node APIs.",
      ],
  },
  notes: [
    ...boundaryNotes,
    "All operations ran on isolated temporary directories; no ~/.pi access.",
  ],
};

const out = path.join(evidenceDir, "probe-0.4-windows-races.json");
writeFileSync(out, JSON.stringify(evidence, null, 2) + "\n");
console.log(JSON.stringify({
  out,
  checks: {
    sameNameConcurrentCreate: results["same-name-concurrent-create"].oneWinnerOneExists,
    inProcessConcurrentUpdate: results["in-process-concurrent-update"].oneWinnerOneConflict,
    externalChangeConflict: results["external-change-before-update"].conflict,
    externalReplaceDeleteConflict: results["external-replace-before-delete"].conflict,
    occupiedFile: {
      locked: results["occupied-file"].locked,
      updateOk: results["occupied-file"].update.ok ?? null,
      updateCode: results["occupied-file"].update.error?.code ?? results["occupied-file"].update.error?.code ?? null,
      originalIntact: results["occupied-file"].originalIntactAfterRelease,
      recoveryOk: results["occupied-file"].recovery.ok ?? null,
    },
    junctionCreated: results["junction-rejection"].junctionCreated,
    junctionCreateRejected: results["junction-rejection"].createAttempt.ok === false,
    junctionCreateCode: results["junction-rejection"].createAttempt.error?.code,
    junctionUpdateRejected: results["junction-rejection"].updateAttempt.ok === false,
    junctionUpdateCode: results["junction-rejection"].updateAttempt.error?.code,
    caseKeyEqual: results["case-alias"].keyEqual,
    caseDuplicateBlocked: results["case-alias"].duplicateCreate.ok === false,
    caseUpdateOk: results["case-alias"].aliasUpdate.ok === true,
    concurrentUpdateDeleteExactlyOne: results["concurrent-update-delete"].exactlyOneSuccess,
    tempLeftoversTotal: Object.values(results).reduce((n, r) => n + (r.tempLeftovers ?? 0), 0),
  },
}, null, 2));
rmSync(root, { recursive: true, force: true });
