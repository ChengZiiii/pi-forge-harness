import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "..");
const read = (file: string) => readFileSync(resolve(root, file), "utf8");
const pkg = JSON.parse(read("package.json"));
const lock = JSON.parse(read("package-lock.json"));

describe("Forge distribution contract", () => {
  it("is the current local harness package, not a configured public release pipeline", () => {
    expect(pkg.name).toBe("pi-forge-harness");
    expect(pkg.publishConfig?.access).not.toBe("public");
    expect(pkg.scripts.prepublishOnly).toBeUndefined();
    expect(existsSync(resolve(root, ".github/workflows/release.yml"))).toBe(false);
  });
  describe("npm pack", () => {
    let result: import("node:child_process").SpawnSyncReturns<string>;
    // This checks package contents, not npm speed. Leave the hook time for cleanup.
    const packTimeoutMs = 120_000;
    beforeAll(() => {
      // Direct Vitest on Windows has no npm_execpath. Invoke the bundled CLI
      // directly rather than paying for cmd.exe and npm.cmd's prefix discovery.
      const bundled = resolve(process.execPath, "..", "node_modules/npm/bin/npm-cli.js");
      const npm = process.env.npm_execpath || (existsSync(bundled) ? bundled : undefined);
      const home = mkdtempSync(resolve(tmpdir(), "forge-pack-"));
      const { PATH, SystemRoot, ComSpec, PATHEXT, WINDIR } = process.env;
      const env = { PATH, SystemRoot, ComSpec, PATHEXT, WINDIR, HOME: home, USERPROFILE: home,
        APPDATA: home, LOCALAPPDATA: home, TEMP: home, TMP: home, npm_config_cache: home,
        npm_config_userconfig: resolve(home, "user.npmrc"), npm_config_globalconfig: resolve(home, "global.npmrc"),
        npm_config_offline: "true", npm_config_update_notifier: "false" };
      try {
        result = npm
        ? spawnSync(process.execPath, [npm, "pack", "--dry-run", "--ignore-scripts", "--json"], { cwd: root, env, timeout: packTimeoutMs, encoding: "utf8" })
        : spawnSync(process.platform === "win32" ? "npm.cmd" : "npm", ["pack", "--dry-run", "--ignore-scripts", "--json"], { cwd: root, env, timeout: packTimeoutMs, encoding: "utf8", shell: process.platform === "win32" });
      } finally {
        rmSync(home, { recursive: true, force: true, maxRetries: 3 });
      }
    }, packTimeoutMs + 30_000);
    it("packs the declared extension, skill and legal files without development sources", () => {
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      const report = JSON.parse(result.stdout);
      expect(report).toHaveLength(1);
      expect(report[0].name).toBe(pkg.name);
      expect(report[0].version).toBe(pkg.version);
      const files: string[] = report[0].files.map((file: { path: string }) => file.path);
      for (const required of ["package.json", "dist/index.js", "dist/index.d.ts", "skills/computer-use/SKILL.md", "skills/dynamic-workflow/SKILL.md", "skills/forge-plan/SKILL.md", "skills/forge-crew/SKILL.md", "skills/forge-swarm/SKILL.md", "LICENSE", "THIRD_PARTY_NOTICES", "README.md"]) expect(files).toContain(required);
      expect(files.filter((file) => /^(src|test|tests|openspec)\//.test(file))).toEqual([]);
    });
  });
  it("pins package and lock metadata and the supported Node minimum", () => {
    expect(pkg.version).toBe("0.13.0");
    expect(pkg.engines.node).toBe(">=22.22.3");
    expect(lock.name).toBe(pkg.name);
    expect(lock.version).toBe(pkg.version);
    expect(lock.packages[""].name).toBe(pkg.name);
    expect(lock.packages[""].version).toBe(pkg.version);
    expect(lock.packages[""].engines).toEqual(pkg.engines);
  });
  it("packages only the intended distribution, skill, license and notice paths", () => {
    expect(pkg.files).toEqual(["dist/", "skills/", "README.md", "LICENSE", "THIRD_PARTY_NOTICES"]);
    expect(pkg.main).toBe("./dist/index.js");
    expect(pkg.types).toBe("./dist/index.d.ts");
    expect(pkg.pi.extensions).toEqual(["./dist/index.js"]);
    expect(pkg.pi.skills).toEqual(["./skills"]);
    for (const path of [pkg.main, pkg.types, "skills/computer-use/SKILL.md", "skills/dynamic-workflow/SKILL.md", "skills/forge-plan/SKILL.md", "skills/forge-crew/SKILL.md", "skills/forge-swarm/SKILL.md", "LICENSE", "THIRD_PARTY_NOTICES", "README.md"]) {
      expect(existsSync(resolve(root, path)), path).toBe(true);
      expect(read(path).trim().length, path).toBeGreaterThan(0);
    }
  });
  it("retains the MIT license and upstream attribution", () => {
    expect(pkg.license).toBe("MIT");
    expect(read("LICENSE")).toContain("MIT License");
    expect(read("LICENSE")).toContain("Copyright (c) 2026 GroepOnline");
    expect(read("THIRD_PARTY_NOTICES")).toContain("@groeponline/pi-agent-orchestrator 0.19.1");
    expect(read("THIRD_PARTY_NOTICES")).toContain("modified for Pi Forge");
  });
  it("pins Pi peer and development SDK versions consistently", () => {
    for (const name of ["@earendil-works/pi-ai", "@earendil-works/pi-coding-agent", "@earendil-works/pi-agent-core"]) {
      expect(pkg.peerDependencies[name]).toBe("1.10.0");
      expect(pkg.devDependencies[name]).toBe("1.10.0");
      expect(pkg.peerDependenciesMeta[name].optional).toBe(true);
    }
  });
});
