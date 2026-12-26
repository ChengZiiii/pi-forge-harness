import { relative } from "./bindings.js";
import { count, get, need, shape, text, validateValue, type Bindings, type Fields, type LocalStep, type Step, type ValueType } from "./data.js";

export function isLocal(step: Step): step is LocalStep {
  return step.op.startsWith("local.") || step.op.startsWith("git.");
}
export function localType(s: LocalStep, p: string, b: Bindings, previous: Step | undefined,
  ref: (name: string, path: string) => ValueType, trial: boolean): ValueType {
  const fields = (...keys: string[]) => shape(s, p, ["id", "op", ...keys]);
  if (s.op === "local.checkResult") {
    shape(s, p, ["id", "op", "ref"], ["equalsExit"]);
    if (trial) need(get(b.inputs, s.ref, `${p}.ref`).type === "int" && Number(b.inputs[s.ref].value) >= 0, `${p}.ref`, "expected sample exit");
    else need(previous?.op === "check" && previous.id === s.ref, `${p}.ref`, "expected preceding check id");
    if (s.equalsExit !== undefined) need(Number.isSafeInteger(s.equalsExit) && s.equalsExit >= 0, `${p}.equalsExit`);
    return { record: { ok: "bool", exit: "int", ...(s.equalsExit !== undefined && { matched: "bool" as const }) } };
  }
  if ("module" in s && ["local.read", "local.glob", "local.grep", "git.status", "git.diff", "git.changedFiles", "git.log"].includes(s.op)) {
    const paths = get(b.modules, s.module, `${p}.module`);
    if (s.op === "local.read") {
      fields("module", "path", "bytes", "lines");
      relative(s.path, `${p}.path`);
      need(paths.some(path => s.path === path || s.path.startsWith(path + "/")), `${p}.path`, "outside module");
      count(s.bytes, `${p}.bytes`, 8192);
      count(s.lines, `${p}.lines`, 128);
      return { record: { text: "string", truncated: "bool" } };
    }
    if (s.op === "local.glob" || s.op === "local.grep") {
      fields("module", "pattern", "max");
      text(s.pattern, `${p}.pattern`);
      need(s.pattern.length <= 128 && !/[\r\n\0]/.test(s.pattern), `${p}.pattern`);
    } else fields("module", "max");
    count(s.max, `${p}.max`, 32);
    const list: ValueType = s.op === "local.grep" ? { record: { path: "string", line: "int", snippet: "string" } } : "string";
    return { record: { items: { list, max: s.max }, truncated: "bool" } };
  }
  switch (s.op) {
    case "local.sort": fields("over", "field", "order"); need(["asc", "desc"].includes(s.order), `${p}.order`); break;
    case "local.select": fields("over", "field", "compare", "value"); break;
    case "local.unique": fields("over", "field"); break;
    case "local.stats": fields("over", "field", "aggregate"); break;
    default: throw new Error(`${p}.op: unknown instruction`);
  }
  const source = ref(s.over, `${p}.over`);
  need(typeof source === "object" && "list" in source && source.max <= 32, `${p}.over`);
  let key = source.list;
  need(typeof s.field === "string", `${p}.field`);
  if (s.field) for (const part of s.field.split(".")) {
    need(typeof key === "object" && "record" in key, `${p}.field`);
    key = get(key.record, part, `${p}.field`);
  }
  need(typeof key === "string", `${p}.field`);
  if (s.op === "local.sort") need(key !== "bool", `${p}.field`);
  if (s.op === "local.select") {
    need(s.compare === "eq" || (key === "int" && ["lt", "le", "gt", "ge"].includes(s.compare)), `${p}.compare`);
    validateValue(s.value, key, b, `${p}.value`);
  }
  if (s.op !== "local.stats") return source;
  need(["count", "min", "max", "sum"].includes(s.aggregate), `${p}.aggregate`);
  need(key === "int" || (key === "string" && s.aggregate !== "sum"), `${p}.field`);
  return s.aggregate === "count" ? "int" : key;
}

export function transform(s: LocalStep, args: Fields<unknown>) {
  if (s.op === "local.checkResult") {
    const exit = args.exit;
    need(typeof exit === "number" && Number.isSafeInteger(exit) && exit >= 0, s.id, "missing exit");
    return { ok: exit === 0, exit, ...(s.equalsExit !== undefined && { matched: exit === s.equalsExit }) };
  }
  need("over" in s && Array.isArray(args.rows), s.id);
  const keys = s.field ? s.field.split(".") : [];
  const rows = args.rows.map((item: unknown, index) => ({ item, index,
    key: keys.reduce<unknown>((a, k) => (a as Fields<unknown>)[k], item) as number | string | boolean }));
  if (s.op === "local.stats") {
    if (s.aggregate === "count") return rows.length;
    if (s.aggregate === "sum") return Number(rows.reduce((a, r) => a + BigInt(r.key), 0n));
    need(rows.length, s.id, "empty aggregate");
    return rows.reduce((a, r) => (s.aggregate === "min" ? r.key < a.key : r.key > a.key) ? r : a).key;
  }
  if (s.op === "local.sort") {
    const direction = s.order === "asc" ? 1 : -1;
    rows.sort((a, b) => a.key === b.key ? a.index - b.index : a.key < b.key ? -direction : direction);
  }
  const seen = new Set<unknown>();
  return rows.filter(({ key }) => {
    if (s.op === "local.unique") return !seen.has(key) && seen.add(key);
    if (s.op !== "local.select") return true;
    switch (s.compare) {
      case "eq": return key === s.value;
      case "lt": return key < s.value;
      case "le": return key <= s.value;
      case "gt": return key > s.value;
      case "ge": return key >= s.value;
    }
  }).map(r => r.item);
}
