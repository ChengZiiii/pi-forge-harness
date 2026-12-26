export type Fields<T> = Record<string, T>;
export type ValueType = "bool" | "int" | "string" | "module" | { record: Fields<ValueType> } | { list: ValueType; max: number };
export type Task = {
  role: string; description: string; acceptance: string[]; attempts: number; dependencies: string[];
  wave?: number; resources: string[]; moduleArg?: string; output: ValueType;
};
export type Group = { mode: "solo" | "crew" | "swarm"; inputs: Fields<ValueType>; tasks: Fields<Task>; result: string };
export type Bindings = {
  roles: string[]; modules: Fields<string[]>; inputs: Fields<{ type: ValueType; value: unknown }>;
  groups: Fields<Group>; questions: Fields<{ prompt: string; answer: ValueType }>;
  artifacts: Fields<string>; checks: Fields<{ entry: string; args: string[]; cwd: string; timeout: number; artifacts: string[] }>;
};
export type LocalStep = { id: string } & (
  | { op: "local.read"; module: string; path: string; bytes: number; lines: number }
  | { op: "local.glob" | "local.grep"; module: string; pattern: string; max: number }
  | { op: "git.status" | "git.diff" | "git.changedFiles" | "git.log"; module: string; max: number }
  | { op: "local.checkResult"; ref: string; equalsExit?: number }
  | { op: "local.select"; over: string; field: string; compare: "eq" | "lt" | "le" | "gt" | "ge"; value: string | number | boolean }
  | { op: "local.sort"; over: string; field: string; order: "asc" | "desc" }
  | { op: "local.unique"; over: string; field: string }
  | { op: "local.stats"; over: string; field: string; aggregate: "count" | "sum" | "min" | "max" }
);
export type Channel = { type: ValueType; capacity: number; maxItems: number };
export type Emit = { id: string; op: "emit"; channel: string; value: string; each?: boolean };
export type Consume = {
  id: string; op: "consume"; channel: string; parallel: number; max: number; into?: string;
  group?: string; routes?: { field: string; cases: Fields<string>; default: string };
};

export type Step = LocalStep | Emit | Consume | { id: string } & (
  | { op: "stage"; mode: Group["mode"]; group: string; args: Fields<string> }
  | { op: "if"; test: string; then: Step[]; else: Step[] }
  | { op: "repeat"; max: number; body: Step[]; until: string }
  | { op: "map"; over: string; max: number; parallel: number; body: Step[] }
  | { op: "parallel"; branches: Fields<Step[]> }
  | { op: "check" | "ask"; ref: string }
  | { op: "hole"; inputs: Fields<string>; returns: ValueType; groups: string[]; checks: string[]; maxSteps: number; maxFills: number }
);
export type Program = { v: 1; channels?: Fields<Channel>; limits: { steps: number; parallel: number; attempts: number; seconds: number; fills?: number }; body: Step[]; final: string[] };

export function need(condition: unknown, path: string, reason = "invalid value"): asserts condition {
  if (!condition) throw new Error(`${path}: ${reason}`);
}
export function freeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) freeze(child);
  }
  return value;
}

// Parse syntax with JSON.parse, then walk the original tokens alongside the decoded
// tree: a reviver alone cannot see duplicate keys (including escaped aliases).
export function decode<T>(raw: string, path: string): T {
  need(typeof raw === "string" && Buffer.byteLength(raw) <= 65536, path, "expected JSON within 64 KiB");
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new Error(`${path}: invalid JSON`); }
  const tokens = raw.match(/"(?:[^"\\]|\\.)*"|[{}[\]]|[^\s,:{}[\]"]+/g)!;
  let i = 0;
  function walk(p: string, depth: number) {
    need(depth <= 64, p, "too deeply nested");
    const token = tokens[i++];
    if (token === "{") {
      const seen = new Set<string>();
      while (tokens[i] !== "}") {
        const key = JSON.parse(tokens[i++]) as string;
        need(!seen.has(key) && !["constructor", "prototype", "__proto__"].includes(key), `${p}.${key}`, "duplicate or unsafe key");
        seen.add(key);
        walk(`${p}.${key}`, depth + 1);
      }
      i++;
    } else if (token === "[") {
      let n = 0;
      while (tokens[i] !== "]") {
        need(n < 32, p, "list exceeds 32");
        walk(`${p}[${n++}]`, depth + 1);
      }
      i++;
    } else if (/^[-0-9]/.test(token)) need(Number.isSafeInteger(Number(token)), p, "expected safe integer");
  }
  walk(path, 0);
  return value as T;
}
export function object(v: unknown, p: string): asserts v is Fields<unknown> {
  need(v && typeof v === "object" && !Array.isArray(v), p, "expected record");
}
export function shape(v: unknown, p: string, required: string[], optional: string[] = []) {
  object(v, p);
  for (const k of Object.keys(v)) need(required.includes(k) || optional.includes(k), `${p}.${k}`, "unknown field");
  for (const k of required) need(Object.hasOwn(v, k), `${p}.${k}`, "missing field");
}
export function text(v: unknown, p: string): asserts v is string {
  need(typeof v === "string" && v.trim(), p, "expected text");
}
export function id(v: unknown, p: string): asserts v is string {
  text(v, p);
  need(/^[A-Za-z_][\w-]*$/.test(v) && !Object.hasOwn(Object.prototype, v) && v !== "prototype", p, "invalid identifier");
}
export function count(n: number, p: string, max = Number.MAX_SAFE_INTEGER) {
  need(Number.isSafeInteger(n) && n > 0 && n <= max, p, `expected 1..${max}`);
}
export function entries<T>(v: Fields<T>, p: string) {
  object(v, p);
  for (const k of Object.keys(v)) id(k, `${p}.${k}`);
  return Object.entries(v);
}
export function names(v: string[], p: string, validate: (s: string, p: string) => void = id) {
  need(Array.isArray(v), p);
  v.forEach((s, i) => validate(s, `${p}[${i}]`));
}
export function get<T>(table: Fields<T>, key: string, p: string): T {
  id(key, p);
  need(Object.hasOwn(table, key), p, `unknown reference ${key}`);
  return table[key];
}
export function validateType(t: ValueType, p: string, depth = 1) {
  need(depth <= 8, p, "type depth");
  if (typeof t === "string") return need(["bool", "string", "int", "module"].includes(t), p);
  object(t, p);
  if ("record" in t) {
    shape(t, p, ["record"]);
    for (const [k, child] of entries(t.record, `${p}.record`)) validateType(child, `${p}.record.${k}`, depth + 1);
  } else {
    shape(t, p, ["list", "max"]);
    count(t.max, `${p}.max`, 32);
    validateType(t.list, `${p}.list`, depth + 1);
  }
}
export function validateValue(v: unknown, t: ValueType, b: Bindings, p: string) {
  if (t === "module") { id(v, p); get(b.modules, v, p); }
  else if (t === "bool") need(typeof v === "boolean", p);
  else if (t === "int") need(Number.isSafeInteger(v), p);
  else if (t === "string") need(typeof v === "string", p);
  else if ("list" in t) {
    need(Array.isArray(v) && v.length <= t.max, p);
    v.forEach((item, i) => validateValue(item, t.list, b, `${p}[${i}]`));
  } else {
    object(v, p);
    shape(v, p, Object.keys(t.record));
    for (const [k, child] of Object.entries(t.record)) validateValue(v[k], child, b, `${p}.${k}`);
  }
}
export function parseResult(raw: string, type: ValueType, bindings: Bindings, path = "$result") {
  const value = decode<unknown>(raw, path);
  validateValue(value, type, bindings, path);
  return freeze(value);
}

export type Owner = { project: string; session: string; ownerEpoch: number };
