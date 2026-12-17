/** Forge's local development path builds the package entry; it has no upstream dev launcher. */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "..");
const readJson = (file: string) => JSON.parse(readFileSync(resolve(root, file), "utf8"));

describe("Forge local build and Pi extension entry", () => {
  const pkg = readJson("package.json");
  const tsconfig = readJson("tsconfig.json");

  it("uses the same TypeScript compiler for one-shot and watch builds", () => {
    expect(pkg.scripts.build).toBe("node --max-old-space-size=4096 ./node_modules/typescript/bin/tsc");
    expect(pkg.scripts.dev).toBe("node --max-old-space-size=4096 ./node_modules/typescript/bin/tsc --watch --preserveWatchOutput");
    expect(tsconfig.compilerOptions.rootDir).toBe("src");
    expect(tsconfig.compilerOptions.outDir).toBe("dist");
    expect(tsconfig.compilerOptions.declaration).toBe(true);
    expect(tsconfig.include).toContain("src/**/*.ts");
  });

  it("points Pi and package entrypoints to the built output", () => {
    expect(existsSync(resolve(root, "src/index.ts"))).toBe(true);
    expect(pkg.pi.extensions).toEqual(["./dist/index.js"]);
    expect(pkg.main).toBe("./dist/index.js");
    expect(pkg.types).toBe("./dist/index.d.ts");
  });

  it("does not advertise missing upstream registration or launcher commands", () => {
    for (const name of ["dev:status", "dev:link", "dev:unlink", "dev:run"]) expect(pkg.scripts[name]).toBeUndefined();
    expect(existsSync(resolve(root, "scripts/dev.mjs"))).toBe(false);
  });
});
