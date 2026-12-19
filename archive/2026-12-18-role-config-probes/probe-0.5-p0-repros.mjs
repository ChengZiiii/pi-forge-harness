// Probe 0.5 — two P0 minimal failing reproductions against the baseline
// dc791dd string/regex algorithm, contrasted with the structured RoleStore path.
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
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
const { parseRoleDocument, updateRoleDocumentIfChanged, documentEnabledValue } =
  await import(dist("forge/pool/role-document.js"));
const { resolveRoleEnvironment, resolveRoleTarget } = await import(
  dist("forge/pool/role-target.js")
);
const { readRoleFile, updateRoleFile } = await import(
  dist("forge/pool/role-store.js")
);

const sha = (s) => createHash("sha256").update(s).digest("hex");
const root = mkdtempSync(path.join(os.tmpdir(), "pi-forge-probe-05-"));
const work = path.join(root, "project");
const agentsRoot = path.join(work, ".pi", "agents");
const globalRoot = path.join(root, "global-agents");
const agentDir = path.join(root, "agent-dir");
mkdirSync(agentsRoot, { recursive: true });
mkdirSync(globalRoot, { recursive: true });

const baseEnv = {
  cwd: work,
  agentDir,
  projectTrusted: true,
  projectAgentsDir: agentsRoot,
  globalAgentsDir: globalRoot,
};

// Faithful baseline dc791dd algorithms (project-first lookup + regex edits).
function baselineFindAgentFile(env, name) {
  if (name.includes("..") || name.includes("/") || name.includes("\\")) return undefined;
  const projectPath = path.join(env.projectAgentsDir, `${name}.md`);
  if (existsSync(projectPath)) return { path: projectPath, location: "project" };
  const personalPath = path.join(env.globalAgentsDir, `${name}.md`);
  if (existsSync(personalPath)) return { path: personalPath, location: "personal" };
  return undefined;
}
function baselineDisable(env, name) {
  const file = baselineFindAgentFile(env, name);
  if (!file) return { action: "none" };
  const content = readFileSync(file.path, "utf8");
  if (content.includes("\nenabled: false\n")) {
    return { action: "already-disabled-no-write", path: file.path, location: file.location };
  }
  const updated = content.replace(/^---\n/, "---\nenabled: false\n");
  writeFileSync(file.path, updated, "utf8");
  return { action: "write-disable", path: file.path, location: file.location };
}
function baselineEnable(env, name) {
  const file = baselineFindAgentFile(env, name);
  if (!file) return { action: "none" };
  const content = readFileSync(file.path, "utf8");
  const updated = content.replace(/^(---\n)enabled: false\n/, "$1");
  if (updated.trim() === "---\n---" || updated.trim() === "---\n---\n") {
    unlinkSync(file.path);
    return { action: "unlink-stub", path: file.path, location: file.location };
  }
  writeFileSync(file.path, updated, "utf8");
  return { action: "write-enable", path: file.path, location: file.location };
}

function snapshot(name) {
  const files = {
    project: path.join(agentsRoot, `${name}.md`),
    global: path.join(globalRoot, `${name}.md`),
  };
  return Object.fromEntries(
    Object.entries(files).map(([scope, file]) => {
      const raw = existsSync(file) ? readFileSync(file, "utf8") : undefined;
      return [scope, {
        path: file.replaceAll("\\", "/"),
        exists: raw !== undefined,
        enabled: raw === undefined ? null : documentEnabledValue(parseRoleDocument(raw)),
        sha256: raw === undefined ? null : sha(raw),
        raw: raw ?? null,
      }];
    }),
  );
}
function withoutRaw(snap) {
  return Object.fromEntries(Object.entries(snap).map(([k, v]) => [k, {
    path: v.path, exists: v.exists, enabled: v.enabled, sha256: v.sha256,
  }]));
}

// Current structured operation on the explicitly selected scope copy.
async function structuredSetEnabled(env, name, scope, enabled) {
  const target = resolveRoleTarget(env, name, scope);
  const read = await readRoleFile(env, target);
  const doc = parseRoleDocument(read.raw);
  const update = updateRoleDocumentIfChanged(doc, { enabled });
  if (!update.changed) {
    return { status: "noop", path: target.path, version: read.version, before: sha(read.raw), after: sha(read.raw) };
  }
  const result = await updateRoleFile({ env, target, expectedVersion: read.version, expectedRaw: read.raw, content: update.content });
  const afterRaw = readFileSync(target.path, "utf8");
  return {
    status: result.status,
    path: result.path,
    version: result.version,
    before: sha(read.raw),
    after: sha(afterRaw),
    enabledAfter: documentEnabledValue(parseRoleDocument(afterRaw)),
  };
}

const evidence = {
  probe: "0.5",
  ranAt: new Date().toISOString(),
  root: root.replaceAll("\\", "/"),
  scenarios: {},
};

// ---------- P0-1: dual-copy wrong target ----------
{
  const name = "dual-copy";
  const projectRaw = "---\ndescription: project copy\nenabled: true\ntools: read\n---\nProject body\n";
  const globalRaw = "---\ndescription: global copy\nenabled: false\ntools: read\n---\nGlobal body\n";
  writeFileSync(path.join(agentsRoot, `${name}.md`), projectRaw, "utf8");
  writeFileSync(path.join(globalRoot, `${name}.md`), globalRaw, "utf8");
  const before = snapshot(name);
  const baselineResult = baselineDisable({ ...baseEnv }, name);
  const after = snapshot(name);
  const regression = {
    before: withoutRaw(before),
    baselineResult,
    after: withoutRaw(after),
    failureObserved:
      after.project.sha256 !== before.project.sha256 &&
      after.global.sha256 === before.global.sha256,
    explanation:
      "Caller selected the Global copy (enabled:false) to disable; baseline findAgentFile picked the Project copy and wrote enabled:false into it, modifying the wrong copy while the selected Global copy stayed unchanged.",
  };
  // Restore to initial state then run current structured path on the same selected Global target.
  writeFileSync(path.join(agentsRoot, `${name}.md`), projectRaw, "utf8");
  writeFileSync(path.join(globalRoot, `${name}.md`), globalRaw, "utf8");
  const currentResult = await structuredSetEnabled(baseEnv, name, "global", false);
  const afterCurrent = snapshot(name);
  evidence.scenarios["P0-1-dual-copy"] = {
    baseline: regression,
    current: {
      selectedScope: "global",
      result: currentResult,
      before: withoutRaw(before),
      after: withoutRaw(afterCurrent),
      pass: afterCurrent.project.sha256 === before.project.sha256 &&
        afterCurrent.global.sha256 === before.global.sha256 &&
        currentResult.status === "noop" &&
        afterCurrent.global.enabled === false,
    },
  };
}

// Also baseline enable on Global with opposite copies (no-op wrong target).
{
  const name = "dual-enable";
  const projectRaw = "---\ndescription: project copy\nenabled: true\ntools: read\n---\nProject body\n";
  const globalRaw = "---\ndescription: global copy\nenabled: false\ntools: read\n---\nGlobal body\n";
  writeFileSync(path.join(agentsRoot, `${name}.md`), projectRaw, "utf8");
  writeFileSync(path.join(globalRoot, `${name}.md`), globalRaw, "utf8");
  const before = snapshot(name);
  const baselineResult = baselineEnable(baseEnv, name);
  const after = snapshot(name);
  const currentResult = await structuredSetEnabled(baseEnv, name, "global", true);
  const afterCurrent = snapshot(name);
  evidence.scenarios["P0-1-dual-enable-global"] = {
    baseline: {
      before: withoutRaw(before), baselineResult, after: withoutRaw(after),
      failureObserved: after.global.enabled === false,
      explanation: "Selected Global copy (enabled:false) to enable; baseline targeted Project copy and left Global disabled.",
    },
    current: {
      result: currentResult,
      after: withoutRaw(afterCurrent),
      pass: afterCurrent.global.enabled === true && afterCurrent.project.sha256 === before.project.sha256,
    },
  };
}

// ---------- P0-2: CRLF / non-first-line / body-text regex failures ----------
async function regexCase({ id, name, raw, baselineFn, desiredEnabled, expectBaselineFailure }) {
  writeFileSync(path.join(agentsRoot, `${name}.md`), raw, "utf8");
  const beforeSnap = snapshot(name);
  const baselineResult = baselineFn(baseEnv, name);
  const afterBaseline = snapshot(name);
  // Restore and perform structured update on the Project target.
  writeFileSync(path.join(agentsRoot, `${name}.md`), raw, "utf8");
  const target = resolveRoleTarget(baseEnv, name, "project");
  const read = await readRoleFile(baseEnv, target);
  const doc = parseRoleDocument(read.raw);
  const update = updateRoleDocumentIfChanged(doc, { enabled: desiredEnabled });
  let currentResult;
  if (update.changed) {
    const res = await updateRoleFile({ env: baseEnv, target, expectedVersion: read.version, expectedRaw: read.raw, content: update.content });
    const afterRaw = readFileSync(target.path, "utf8");
    const afterDoc = parseRoleDocument(afterRaw);
    currentResult = {
      status: res.status,
      before: sha(read.raw),
      after: sha(afterRaw),
      enabledAfter: documentEnabledValue(afterDoc),
      bodyPreserved: afterDoc.body === doc.body,
      bomPreserved: afterDoc.bom === doc.bom,
      newlinePreserved: afterDoc.newline === doc.newline,
    };
  } else {
    currentResult = { status: "noop", enabledAfter: documentEnabledValue(doc) };
  }
  const afterCurrent = snapshot(name);
  evidence.scenarios[id] = {
    rawPreview: raw.replaceAll("\r", "\\r").replaceAll("\uFEFF", "\\uFEFF"),
    baseline: {
      before: withoutRaw(beforeSnap),
      baselineResult,
      after: withoutRaw(afterBaseline),
      failureObserved:
        expectBaselineFailure(afterBaseline, beforeSnap),
    },
    current: {
      result: currentResult,
      after: withoutRaw(afterCurrent),
      pass: afterCurrent.project.enabled === desiredEnabled && currentResult.status === "written",
      bodyPreserved: currentResult.bodyPreserved,
      newlinePreserved: currentResult.newlinePreserved,
      bomPreserved: currentResult.bomPreserved,
    },
  };
}

await regexCase({
  id: "P0-2-crlf-disable",
  name: "crlf-disable",
  raw: "---\r\ndescription: crlf role\r\nenabled: true\r\ntools: read\r\n---\r\nCRLF body\r\n",
  baselineFn: baselineDisable,
  desiredEnabled: false,
  expectBaselineFailure: (after) => after.project.enabled === true,
});

await regexCase({
  id: "P0-2-non-first-line-enable",
  name: "nonfirst-enable",
  raw: "---\ndescription: non first\nenabled: false\ntools: read\n---\nBody\n",
  baselineFn: baselineEnable,
  desiredEnabled: true,
  expectBaselineFailure: (after) => after.project.enabled === false,
});

await regexCase({
  id: "P0-2-body-text-disable",
  name: "body-text",
  raw: "---\ndescription: body text role\ntools: read\n---\nThe prompt mentions:\nenabled: false\nas an example line.\n",
  baselineFn: baselineDisable,
  desiredEnabled: false,
  expectBaselineFailure: (after) => after.project.enabled === true,
});

for (const sc of Object.values(evidence.scenarios)) {
  if (sc.baseline) sc.baseline.failureObserved = Boolean(sc.baseline.failureObserved);
}

const out = path.join(evidenceDir, "probe-0.5-p0-repros.json");
writeFileSync(out, JSON.stringify(evidence, null, 2) + "\n");
console.log(JSON.stringify({
  out,
  scenarios: Object.fromEntries(Object.entries(evidence.scenarios).map(([k, v]) => [k, {
    baselineFailure: v.baseline.failureObserved,
    currentPass: v.current.pass ?? v.current.result?.status,
    currentAfter: v.current.after.project?.sha256?.slice(0, 12) ?? null,
  }])),
}, null, 2));
rmSync(root, { recursive: true, force: true });
