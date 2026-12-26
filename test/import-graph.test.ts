import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { parse } from "@babel/parser";
import { describe, expect, it } from "vitest";

// Parse local runtime and type edges with the lockfile-pinned local Babel parser.
// The complete graph deliberately includes type-only edges, as did the baseline audit.
const root = resolve(import.meta.dirname, "../src");
function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? sourceFiles(path) : /\.tsx?$/.test(entry.name) && !entry.name.endsWith(".d.ts") ? [path] : [];
  });
}
function buildGraph(sources: Map<string, string>): Map<string, string[]> {
  const graph = new Map<string, string[]>();
  for (const [file, text] of sources) {
    const source = parse(text, { sourceType: "unambiguous", plugins: file.endsWith(".tsx") ? ["typescript", "jsx"] : ["typescript"] });
    const deps = new Set<string>();
    function add(specifier: string) {
      if (!specifier.startsWith(".")) return;
      const base = resolve(dirname(file), specifier);
      const stem = /\.[cm]?js$/.test(base) ? base.replace(/\.[cm]?js$/, "") : base;
      const candidates = [base, `${stem}.ts`, `${stem}.tsx`, join(base, "index.ts"), join(base, "index.tsx")];
      const found = candidates.find((candidate) => sources.has(candidate));
      if (!found) throw new Error(`Unresolved local import ${specifier} in ${file}`);
      deps.add(found);
    }
    function visit(node: any) {
      if (!node || typeof node !== "object") return;
      if (["ImportDeclaration", "ExportNamedDeclaration", "ExportAllDeclaration"].includes(node.type) && node.source?.type === "StringLiteral") add(node.source.value);
      if (node.type === "TSImportEqualsDeclaration" && node.moduleReference?.expression?.type === "StringLiteral") add(node.moduleReference.expression.value);
      if (node.type === "TSImportType" && node.argument?.type === "StringLiteral") add(node.argument.value);
      if (node.type === "CallExpression" && (node.callee?.type === "Import" || (node.callee?.type === "Identifier" && node.callee.name === "require")) && node.arguments?.[0]?.type === "StringLiteral") add(node.arguments[0].value);
      if (node.type === "ImportExpression" && node.source?.type === "StringLiteral") add(node.source.value);
      for (const value of Object.values(node)) if (Array.isArray(value)) value.forEach(visit); else if (value && typeof value === "object") visit(value);
    }
    visit(source.program);
    graph.set(file, [...deps]);
  }
  return graph;
}
function cyclesOf(graph: Map<string, string[]>): string[][] {
  const active = new Set<string>();
  const visited = new Set<string>();
  const stack: string[] = [];
  const cycles: string[][] = [];
  function visit(file: string) {
    if (active.has(file)) { cycles.push([...stack.slice(stack.indexOf(file)), file]); return; }
    if (visited.has(file)) return;
    active.add(file); stack.push(file);
    for (const dep of graph.get(file) ?? []) visit(dep);
    stack.pop(); active.delete(file); visited.add(file);
  }
  for (const file of graph.keys()) visit(file);
  return cycles;
}
const files = sourceFiles(root);
const sources = new Map(files.map((file) => [file, readFileSync(file, "utf8")]));
const graph = buildGraph(sources);
const path = (name: string) => join(root, name);

describe("src/ import graph (offline AST parser)", () => {
  it("detects cycles and rejects missing local dependencies in synthetic graphs", () => {
    const a = path("fixture-a.ts"), b = path("fixture-b.ts");
    expect(cyclesOf(buildGraph(new Map([[a, 'export { b } from "./fixture-b.js"'], [b, 'import "./fixture-a.js"']])))).toEqual([[a, b, a]]);
    expect(() => buildGraph(new Map([[a, 'import "./missing.js"']]))).toThrow(/Unresolved local import/);
  });
  it("has no circular imports", () => {
    expect(cyclesOf(graph).map((cycle) => cycle.map((p) => relative(root, p).split(sep).join("/")))).toEqual([]);
  });
  it("keeps launch services behind one-way workflow contracts", () => {
    const rel = (name: string) => path(name);
    expect(graph.get(rel("forge/workflows/launch-service.ts"))).not.toContain(rel("forge/workflows/index.ts"));
    expect(graph.get(rel("forge/workflows/workflow-ledger-store.ts"))).not.toContain(rel("forge/workflows/launch-service.ts"));
    expect(graph.get(rel("forge/workflows/workflow-ledger-store.ts"))).toContain(rel("forge/workflows/workflow-launch-types.ts"));
    expect(graph.get(rel("forge/workflows/index.ts"))).toContain(rel("forge/workflows/launch-service.ts"));
  });
  it("preserves the one-way agent-types to context-mode-bridge edge", () => {
    expect(graph.get(path("context-mode-bridge.ts"))).not.toContain(path("agent-types.ts"));
    expect(graph.get(path("agent-types.ts"))).toContain(path("context-mode-bridge.ts"));
  });
  it("keeps ctx-tool-names.ts completely import-free", () => {
    const source = parse(sources.get(path("ctx-tool-names.ts"))!, { sourceType: "module", plugins: ["typescript"] });
    expect(source.program.body.filter((n) => n.type === "ImportDeclaration" || n.type === "TSImportEqualsDeclaration" || ((n.type === "ExportNamedDeclaration" || n.type === "ExportAllDeclaration") && n.source))).toEqual([]);
    expect(graph.get(path("ctx-tool-names.ts"))).toEqual([]);
  });
});
