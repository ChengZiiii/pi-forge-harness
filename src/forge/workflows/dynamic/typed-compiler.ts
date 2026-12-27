import { createRequire } from "node:module";
import { parseProgram } from "./program.js";

export type SourcePosition = { line: number; column: number };
export type SourceSpan = { start: SourcePosition; end: SourcePosition; instance?: SourcePosition };
export class TypedWorkflowError extends Error {
  readonly location?: SourcePosition;
  readonly definition?: SourcePosition;
  constructor(message: string, location?: SourcePosition, definition?: SourcePosition) {
    super(`${location ? `${location.line}:${location.column}: ` : ""}${message}${definition ? ` (definition ${definition.line}:${definition.column})` : ""}`);
    this.name = "TypedWorkflowError";
    this.location = location;
    this.definition = definition;
  }
}
type Node = any;
type Located = { value: any; node: Node; children?: Record<string, Located>; instance?: Node };
const position = (node?: Node): SourcePosition | undefined => node?.loc ? { line: node.loc.start.line, column: node.loc.start.column + 1 } : undefined;
const span = (item: Located): SourceSpan => ({ start: position(item.node)!, end: { line: item.node.loc.end.line, column: item.node.loc.end.column + 1 }, ...(item.instance && { instance: position(item.instance) }) });
const invalid = (node: Node, message: string): never => { throw new TypedWorkflowError(message, position(node)); };

/** Parse and interpret a closed syntax subset; no source code is executed. */
export function compileTypedWorkflow(source: string, bindings: string) {
  if (typeof source !== "string" || Buffer.byteLength(source) > 65536) throw new TypedWorkflowError("source exceeds 64 KiB");
  const parser = createRequire(import.meta.url)("@babel/parser") as typeof import("@babel/parser");
  let tree: Node;
  try { tree = parser.parse(source, { sourceType: "module", plugins: ["typescript"] }); }
  catch (error: any) { throw new TypedWorkflowError(error.message, error.loc && { line: error.loc.line, column: error.loc.column + 1 }); }
  const constants = new Map<string, Node>();
  let output: Node | undefined;
  for (const statement of tree.program.body) {
    if (statement.type === "ImportDeclaration") {
      if (statement.source.value !== "pi-forge-harness/dist/forge/workflows/dynamic/typed-authoring.js" || statement.specifiers.some((s: Node) => s.type !== "ImportSpecifier" || s.imported.name !== s.local.name)) invalid(statement, "only named authoring declarations may be imported");
    } else if (statement.type === "VariableDeclaration" && statement.kind === "const") {
      for (const decl of statement.declarations) {
        if (decl.id.type !== "Identifier" || !decl.init || constants.has(decl.id.name)) invalid(decl, "expected unique initialized constant");
        constants.set(decl.id.name, decl.init);
      }
    } else if (statement.type === "ExportDefaultDeclaration" && !output) output = statement.declaration;
    else invalid(statement, "unsupported statement");
  }
  if (!output) throw new TypedWorkflowError("missing default workflow");
  let visited = 0;
  const active = new Set<string>();
  function visit(node: Node, depth = 0): Located {
    if (!node || ++visited > 10000 || depth > 64) invalid(node ?? output, "expansion limit exceeded");
    const child = (n: Node) => visit(n, depth + 1);
    const item = (value: any, children?: Record<string, Located>): Located => ({ value, node, children });
    if (["TSAsExpression", "TSSatisfiesExpression", "TSTypeAssertion", "TSNonNullExpression"].includes(node.type)) return child(node.expression);
    if (["StringLiteral", "BooleanLiteral", "NumericLiteral"].includes(node.type)) return item(node.value);
    if (node.type === "NullLiteral") return item(null);
    if (node.type === "UnaryExpression" && node.operator === "-" && node.argument.type === "NumericLiteral") return item(-node.argument.value);
    if (node.type === "Identifier") {
      const value = constants.get(node.name);
      if (!value || active.has(node.name)) invalid(node, `unknown or recursive constant ${node.name}`);
      active.add(node.name); try { return child(value); } finally { active.delete(node.name); }
    }
    if (node.type === "MemberExpression" && !node.computed && node.property.name === "result") {
      const value = child(node.object);
      if (!value.value || typeof value.value.id !== "string" || typeof value.value.op !== "string") invalid(node, "result requires a step");
      return item(value.value.id);
    }
    if (node.type === "ArrayExpression") {
      const values: Located[] = [];
      for (const element of node.elements) {
        if (!element) invalid(node, "array holes unsupported");
        if (element.type === "SpreadElement" && (element.argument.type !== "CallExpression" || element.argument.callee.type !== "Identifier" || element.argument.callee.name !== "instance")) invalid(element, "spread requires an explicit instance");
        const v = child(element.type === "SpreadElement" ? element.argument : element);
        if (element.type === "SpreadElement") {
          if (!Array.isArray(v.value) || !v.children) return invalid(element, "spread requires a fragment instance");
          values.push(...Object.values(v.children));
        } else values.push(v);
        if (values.length > 32) invalid(node, "list exceeds 32");
      }
      return item(values.map(v => v.value), Object.fromEntries(values.map((v, i) => [String(i), v])));
    }
    if (node.type === "ObjectExpression") {
      const fields: Record<string, Located> = Object.create(null);
      for (const property of node.properties) {
        if (property.type !== "ObjectProperty" || property.computed || !["Identifier", "StringLiteral"].includes(property.key.type)) invalid(property, "unsupported property");
        const key = property.key.name ?? property.key.value;
        if (Object.hasOwn(fields, key) || ["__proto__", "constructor", "prototype"].includes(key)) invalid(property, "duplicate or unsafe property");
        fields[key] = child(property.value);
      }
      return item(Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, v.value])), fields);
    }
    if (node.type !== "CallExpression" || node.callee.type !== "Identifier" || node.arguments.some((a: Node) => a.type === "SpreadElement")) invalid(node, "unsupported expression or call");
    const name = node.callee.name;
    const signatures: Record<string, string[]> = { workflow: ["limits", "body", "final"], stage: ["id", "mode", "group", "args"], check: ["id", "ref"], ask: ["id", "ref"], conditional: ["id", "test", "then", "else"], repeat: ["id", "max", "body", "until"], map: ["id", "over", "max", "parallel", "body"], parallel: ["id", "branches"], hole: ["id", "inputs", "returns", "groups", "checks", "maxSteps", "maxFills"], ref: ["name"], fragment: ["body"], instance: ["name", "fragment"], localRead: ["id", "module", "path", "bytes", "lines"], localGlob: ["id", "module", "pattern", "max"], localGrep: ["id", "module", "pattern", "max"], gitStatus: ["id", "module", "max"], gitDiff: ["id", "module", "max"], gitChangedFiles: ["id", "module", "max"], gitLog: ["id", "module", "max"], localCheckResult: ["id", "ref", "equalsExit"], localSelect: ["id", "over", "field", "compare", "value"], localSort: ["id", "over", "field", "order"], localUnique: ["id", "over", "field"], localStats: ["id", "over", "field", "aggregate"] };
    const keys = signatures[name];
    if (!Object.hasOwn(signatures, name) || node.arguments.length !== keys.length) invalid(node, `unsupported constructor or argument count: ${name}`);
    const args = node.arguments.map(child) as Located[];
    if (name === "ref") { if (typeof args[0].value !== "string") invalid(node, "reference must be text"); return item(args[0].value); }
    if (name === "fragment") { if (!Array.isArray(args[0].value)) invalid(node, "fragment requires a body"); return { ...args[0], node }; }
    if (name === "instance") {
      const prefix = args[0].value, body = args[1];
      if (typeof prefix !== "string" || !/^[A-Za-z_][\w-]*$/.test(prefix) || !Array.isArray(body.value)) invalid(node, "invalid fragment instance");
      const ids = new Set<string>();
      function collect(v: any) { if (Array.isArray(v)) v.forEach(collect); else if (v && typeof v === "object") { if (typeof v.id === "string" && typeof v.op === "string") ids.add(v.id); Object.values(v).forEach(collect); } }
      collect(body.value);
      function rename(part: Located, key = "", parent = "", parentOp?: string): Located {
        const children = part.children && Object.fromEntries(Object.entries(part.children).map(([k, v]) => [k, rename(v, k, key, part.value.op)]));
        let value = part.value;
        if (children) value = Array.isArray(value) ? Object.values(children).map(v => v.value) : { ...value, ...Object.fromEntries(Object.entries(children).map(([k, v]) => [k, v.value])) };
        else if (typeof value === "string" && (key === "id" || key === "test" || key === "until" || key === "over" || (key === "ref" && parentOp === "local.checkResult") || parent === "args" || parent === "inputs")) {
          const [first, ...rest] = value.split("."); if (ids.has(first)) value = [prefix + "_" + first, ...rest].join(".");
        }
        return { ...part, value, children, instance: node };
      }
      return rename(body);
    }
    const fields: Record<string, Located> = Object.fromEntries(keys.map((k, i) => [k, args[i]]));
    const values = Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, v.value]));
    const localOps: Record<string, string> = { localRead: "local.read", localGlob: "local.glob", localGrep: "local.grep", gitStatus: "git.status", gitDiff: "git.diff", gitChangedFiles: "git.changedFiles", gitLog: "git.log", localCheckResult: "local.checkResult", localSelect: "local.select", localSort: "local.sort", localUnique: "local.unique", localStats: "local.stats" };
    const value = name === "workflow" ? { v: 1, ...values } : { id: values.id, op: name === "conditional" ? "if" : localOps[name] ?? name, ...Object.fromEntries(Object.entries(values).filter(([k]) => k !== "id")) };
    return item(value, fields);
  }
  // Check even unused declarations so unsupported calls cannot hide in them.
  for (const [name, node] of constants) {
    active.add(name);
    try { visit(node); } finally { active.delete(name); }
  }
  const result = visit(output);
  const locations: Record<string, SourceSpan> = {};
  function map(part: Located, path: string) {
    if (part.node?.loc) locations[path] = span(part);
    for (const [key, value] of Object.entries(part.children ?? {})) map(value, Array.isArray(part.value) ? `${path}[${key}]` : `${path}.${key}`);
  }
  map(result, "$");
  const raw = JSON.stringify(result.value);
  try { return { program: raw, preview: parseProgram(raw, bindings), locations }; }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    let path = message.split(":", 1)[0].replace(/^program /, "");
    while (path && !locations[path]) {
      const parent = path.replace(/(?:\.[^.\[\]]+|\[\d+\])$/, "");
      if (parent === path) break;
      path = parent;
    }
    const loc = locations[path] ?? locations["$"];
    throw new TypedWorkflowError(message, loc?.instance ?? loc?.start, loc?.instance ? loc.start : undefined);
  }
}
