// Probe 0.1 — baseline, worktree, installed package, authorization and
// P0/P1/P2 -> task/scenario mapping. Read-only except evidence output.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../..");
const evidenceDir = path.join(here, "evidence");
mkdirSync(evidenceDir, { recursive: true });

function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    cwd: repo,
    encoding: "utf8",
    windowsHide: true,
    ...opts,
  });
  return {
    cmd: [cmd, ...args].join(" "),
    status: res.status,
    stdout: (res.stdout ?? "").trim(),
    stderr: (res.stderr ?? "").trim(),
  };
}

const branch = run("git", ["rev-parse", "--abbrev-ref", "HEAD"]);
const commit = run("git", ["rev-parse", "HEAD"]);
const status = run("git", ["status", "--short"]);
const pkg = JSON.parse(readFileSync(path.join(repo, "package.json"), "utf8"));
const installedPkgPath = path.join(
  process.env.USERPROFILE ?? "",
  ".pi",
  "agent",
  "npm",
  "node_modules",
  "pi-forge-harness",
  "package.json",
);
const installed = existsSync(installedPkgPath)
  ? JSON.parse(readFileSync(installedPkgPath, "utf8"))
  : undefined;
const piCmd = path.join(process.env.USERPROFILE ?? "", ".pi", "agent", "bin", "pi.cmd");
const piVersion = existsSync(piCmd)
  ? run(process.env.ComSpec || "cmd.exe", [
      "/d",
      "/s",
      "/c",
      `""${piCmd}" --version"`,
    ], { windowsVerbatimArguments: true })
  : { status: -1, stdout: "", stderr: "pi.cmd not found" };

const changeDir = path.join(repo, "openspec/changes/refine-pi-forge-role-config-tui");
const artifactFiles = [
  "proposal.md",
  "design.md",
  "tasks.md",
  "specs/pi-execution/spec.md",
];
const artifacts = Object.fromEntries(
  artifactFiles.map((rel) => {
    const full = path.join(changeDir, rel);
    const buf = readFileSync(full);
    return [
      rel,
      { exists: true, bytes: buf.length, sha256: createHash("sha256").update(buf).digest("hex") },
    ];
  }),
);

const mapping = [
  { item: "P0-1", owner: "A1, A3", scenarios: ["T02", "T03"], requirement: "copy identity and targeted writes; trusted host context" },
  { item: "P0-2", owner: "A2, A3", scenarios: ["T04", "T05"], requirement: "structured YAML parse/serialize and safe enable/disable" },
  { item: "P1-1", owner: "B1, B2", scenarios: ["T11", "T14"], requirement: "draft editing, Esc/back, dirty-exit default" },
  { item: "P1-2", owner: "B2", scenarios: ["T15"], requirement: "round-trip Markdown editing in same draft" },
  { item: "P1-3", owner: "A4", scenarios: ["T09", "T10", "T18"], requirement: "tool permissions default/none/Eject/read-only" },
  { item: "P1-4", owner: "A5", scenarios: ["T11", "T12", "T18"], requirement: "model/thinking capability without fuzzy replacement" },
  { item: "P1-5", owner: "A2, A5, B2", scenarios: ["T05", "T06"], requirement: "diagnostics and validation placement" },
  { item: "P1-6", owner: "B4", scenarios: ["T15", "T17"], requirement: "preview Summary/Diff/Full and binding" },
  { item: "P1-7", owner: "A3, B4", scenarios: ["T07", "T08"], requirement: "conflict recovery and version safety" },
  { item: "P1-8", owner: "A1, A6", scenarios: ["T03", "T13"], requirement: "receipt / reload / effective-source reporting" },
  { item: "P1-9", owner: "B5", scenarios: ["T16", "T17"], requirement: "pool search/refresh/stable selection and narrow layout" },
  { item: "P2", owner: "B2, B3, B5, B6", scenarios: ["T01", "T14", "T16", "T19"], requirement: "scope of this change: shared configurator, multiselect, pool, unified entry" },
];

const evidence = {
  probe: "0.1",
  ranAt: new Date().toISOString(),
  repo,
  branch: { value: branch.stdout, exit: branch.status },
  commit: { value: commit.stdout, exit: commit.status },
  worktree: {
    exit: status.status,
    dirtyCount: status.stdout ? status.stdout.split(/\r?\n/).filter(Boolean).length : 0,
    entries: status.stdout ? status.stdout.split(/\r?\n/).filter(Boolean) : [],
  },
  package: {
    name: pkg.name,
    version: pkg.version,
    dependencies: pkg.dependencies ?? {},
    devDependenciesCount: Object.keys(pkg.devDependencies ?? {}).length,
  },
  installedPackage: installed
    ? {
        source: installedPkgPath.replaceAll("\\", "/"),
        name: installed.name,
        version: installed.version,
        readOnlyCheck: true,
      }
    : { source: installedPkgPath.replaceAll("\\", "/"), missing: true },
  piCli: {
    path: piCmd.replaceAll("\\", "/"),
    version: piVersion.stdout,
    exit: piVersion.status,
  },
  authorization: {
    activeGoal:
      "按约定完成两项spec change，按顺序推进进度，自主使用Computer use实现真机交互和TUI验收，目标为两项change全部完成",
    changeOrder: ["add-subagent-bidirectional-messaging", "refine-pi-forge-role-config-tui"],
    secondChangeScope: "批次 A + B only; batch 3 unified config center excluded; no archive/publish/install/commit/push unless separately authorized",
    approvalBasis:
      "tasks.md header records this change precedes archive only after separate user approval; implementation proceeds under active goal/approved OpenSpec change. No publish/archive/push in this probe.",
  },
  artifacts,
  mapping,
  designDecisions: ["D1-D13 reviewed in design.md; batch 3 out of scope; no persistent draft/remote service/cross-file transaction"],
  notes: [
    "Baseline branch/commit and installed package version captured from local host.",
    "Worktree has pre-existing implementation/test changes for this change and earlier approved changes; no reset performed.",
  ],
};

const out = path.join(evidenceDir, "probe-0.1-baseline.json");
writeFileSync(out, JSON.stringify(evidence, null, 2) + "\n");
console.log(JSON.stringify({
  out,
  branch: evidence.branch,
  commit: evidence.commit,
  worktreeDirtyCount: evidence.worktree.dirtyCount,
  package: `${evidence.package.name}@${evidence.package.version}`,
  installed: evidence.installedPackage,
  pi: evidence.piCli,
  mappingCount: mapping.length,
}, null, 2));
