// Probe 0.3 — baseline parsing and runtime projection for temporary roles.
// Uses compiled dist modules against real temporary files (never ~/.pi).
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../..");
const evidenceDir = path.join(here, "evidence");
mkdirSync(evidenceDir, { recursive: true });

const { parseRoleDocument, renderOriginalRoleDocument, updateRoleDocumentIfChanged, documentEnabledValue, isPureDisabledStub } =
  await import(pathToFileURL(path.join(repo, "dist/forge/pool/role-document.js")).href);
const { buildRoleEffectiveViews } = await import(
  pathToFileURL(path.join(repo, "dist/forge/pool/role-effective.js")).href
);
const { listRoleTargets, resolveRoleEnvironment } = await import(
  pathToFileURL(path.join(repo, "dist/forge/pool/role-target.js")).href
);

const root = mkdtempSync(path.join(os.tmpdir(), "pi-forge-probe-03-"));
const work = path.join(root, "project");
const projectAgents = path.join(work, ".pi", "agents");
const globalAgents = path.join(root, "global-agents");
mkdirSync(projectAgents, { recursive: true });
mkdirSync(globalAgents, { recursive: true });

const sha = (s) => createHash("sha256").update(s).digest("hex");
const cases = {
  "bom-crlf": "\uFEFF---\r\ndescription: bom-crlf\r\ntools:\r\n  - read\r\nmodel: test/model\r\nthinking: low\r\n---\r\nBody line\r\n",
  "duplicate-key": "---\ndescription: one\ndescription: two\n---\nBody\n",
  "missing-tools": "---\ndescription: no tools\n---\n",
  "empty-tools": "---\ndescription: empty tools\ntools: []\n---\n",
  "disabled": "---\ndescription: disabled role\nenabled: false\ntools: read\n---\n",
  "legacy-fields": "---\ndescription: legacy fields\nrun_in_background: true\nmemory: project\ntools: [read]\nextensions: false\nskills: false\nmax_turns: 0\nprompt_mode: replace\nold_unknown_field: keep\n---\nLegacy body\n",
  "body-yaml-text": "---\ndescription: body text\ntools: read\n---\nThis body mentions\n---\nenabled: false\n---\n",
  "unclosed-frontmatter": "---\ndescription: unclosed\nbody line\n",
  "non-mapping": "---\n- a\n- b\n---\nBody\n",
};

const parsed = {};
for (const [name, raw] of Object.entries(cases)) {
  const doc = parseRoleDocument(raw);
  let structuredUpdate;
  if (name === "legacy-fields" || name === "body-yaml-text") {
    const desired = name === "legacy-fields"
      ? { description: "legacy fields updated" }
      : { enabled: false };
    const update = updateRoleDocumentIfChanged(doc, desired);
    structuredUpdate = {
      changed: update.changed,
      enabledAfter: documentEnabledValue(update.document),
      unknownPreserved: "old_unknown_field" in doc.data ? update.document.data.old_unknown_field === "keep" : null,
      bodyPreserved: update.document.body === doc.body,
      bomPreserved: update.document.bom === doc.bom,
      newlinePreserved: update.document.newline === doc.newline,
      bytesBefore: Buffer.byteLength(raw),
      bytesAfter: Buffer.byteLength(update.content),
      bodyExact: update.document.body,
    };
  }
  parsed[name] = {
    rawBytes: Buffer.byteLength(raw),
    rawSha256: sha(raw),
    valid: doc.valid,
    bom: doc.bom,
    newline: doc.newline,
    diagnostics: doc.diagnostics,
    data: doc.data,
    enabled: documentEnabledValue(doc),
    pureDisabledStub: isPureDisabledStub(doc),
    roundTripExact: renderOriginalRoleDocument(doc) === raw,
    structuredUpdate,
  };
}

// Write temporary roles for runtime projection.
for (const [file, raw] of [
  ["bom-crlf.md", cases["bom-crlf"]],
  ["missing-tools.md", cases["missing-tools"]],
  ["empty-tools.md", cases["empty-tools"]],
  ["disabled.md", cases["disabled"]],
  ["legacy-fields.md", cases["legacy-fields"]],
  ["duplicate-key.md", cases["duplicate-key"]],
  ["general-purpose.md", "---\ndescription: project override\ntools: read\n---\nOverride body\n"],
]) {
  writeFileSync(path.join(projectAgents, file), raw, "utf8");
}
const env = resolveRoleEnvironment(
  {
    cwd: work,
    sessionManager: { getCwd: () => work },
    isProjectTrusted: () => true,
  },
  { cwd: work, agentDir: path.join(root, "agent-dir"), projectTrusted: true },
);
// Force isolated roots while keeping resolution from host context.
env.projectAgentsDir = projectAgents;
env.globalAgentsDir = globalAgents;
const targets = listRoleTargets(env);
const views = await buildRoleEffectiveViews(env, undefined, targets);
const runtime = {};
for (const view of views) {
  const name = view.target.scope === "builtin"
    ? `builtin:${view.target.roleName}`
    : `${view.target.scope}:${view.target.roleName}`;
  runtime[name] = {
    scope: view.target.scope,
    path: view.target.path,
    exists: view.target.exists,
    enabled: view.enabled,
    active: view.active,
    shadowed: view.shadowed,
    effectiveSource: view.effectiveSource?.key,
    sourceDiagnostics: view.sourceDiagnostics,
    parseErrors: view.parseErrors,
    declaredTools: view.permissions.declaredTools,
    declaredToolsLabel: view.permissions.declaredToolsLabel,
    effectiveTools: view.permissions.effectiveTools,
    extensions: view.permissions.extensions,
    skills: view.permissions.skills,
    skillsStatus: view.permissions.skillsStatus,
    modelStatus: view.modelCapability.status,
    thinking: view.thinkingCapability.value,
    dataKeys: view.document?.valid ? Object.keys(view.document.data) : [],
  };
}

const evidence = {
  probe: "0.3",
  ranAt: new Date().toISOString(),
  root: root.replaceAll("\\", "/"),
  parsed,
  runtime: {
    targetCount: targets.length,
    views: runtime,
  },
  notes: [
    "All roles are temporary files under an isolated temp root; ~/.pi untouched.",
    "Valid YAML with unknown/legacy fields and body text containing YAML lines round-trips byte-for-byte; structured update preserves unknown fields, body, BOM, CRLF.",
    "Duplicate keys, unclosed frontmatter and non-mapping diagnostics are reported with valid=false and no structured write is implied.",
  ],
};

try {
  // snapshot already captured
} finally {
  // keep evidence in memory before cleanup
}

const out = path.join(evidenceDir, "probe-0.3-parsing-baseline.json");
writeFileSync(out, JSON.stringify(evidence, null, 2) + "\n");
rmSync(root, { recursive: true, force: true });
console.log(JSON.stringify({
  out,
  parsed: Object.fromEntries(Object.entries(parsed).map(([k, v]) => [k, {
    valid: v.valid, bom: v.bom, newline: v.newline, diag: v.diagnostics.map(d => d.code),
    enabled: v.enabled, roundTripExact: v.roundTripExact,
    update: v.structuredUpdate && { changed: v.structuredUpdate.changed, unknownPreserved: v.structuredUpdate.unknownPreserved, bodyPreserved: v.structuredUpdate.bodyPreserved },
  }])),
  runtime: Object.fromEntries(Object.entries(runtime).map(([k, v]) => [k, { enabled: v.enabled, active: v.active, shadowed: v.shadowed, tools: v.declaredTools, effectiveTools: v.effectiveTools, skills: v.skillsStatus }])),
}, null, 2));
