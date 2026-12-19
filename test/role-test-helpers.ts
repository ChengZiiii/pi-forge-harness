import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ModelEntry, ModelRegistry } from "../src/model-resolver.js";
import type { RoleEnvironment } from "../src/forge/pool/role-target.js";

export interface ModelLikeTest extends ModelEntry {
  reasoning?: boolean;
  thinkingLevelMap?: Record<string, string | null>;
}

export interface RoleTestEnv {
  root: string;
  projectDir: string;
  agentDir: string;
  env: RoleEnvironment;
  cleanup(): void;
}

export function makeRoleTestEnv(prefix = "pi-forge-role-test-"): RoleTestEnv {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const projectDir = join(root, "project");
  const agentDir = join(root, "agent");
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  const env: RoleEnvironment = {
    cwd: projectDir,
    agentDir,
    projectTrusted: true,
    projectAgentsDir: join(projectDir, ".pi", "agents"),
    globalAgentsDir: join(agentDir, "agents"),
  };
  return {
    root,
    projectDir,
    agentDir,
    env,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

export function writeRole(env: RoleEnvironment, scope: "project" | "global", name: string, content: string): string {
  const dir = scope === "project" ? env.projectAgentsDir : env.globalAgentsDir;
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${name}.md`);
  writeFileSync(path, content, "utf8");
  return path;
}

export function rolePath(env: RoleEnvironment, scope: "project" | "global", name: string): string {
  return join(scope === "project" ? env.projectAgentsDir : env.globalAgentsDir, `${name}.md`);
}

export function readRole(path: string): string {
  return readFileSync(path, "utf8");
}

export function writeRaw(path: string, content: string | Uint8Array): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

export function sha256(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

export function makeRegistry(models: ModelLikeTest[], opts: { available?: ModelLikeTest[]; throwGetAvailable?: boolean; throwAll?: boolean } = {}): ModelRegistry<ModelLikeTest> {
  const available = opts.available ?? models;
  const registry: ModelRegistry<ModelLikeTest> = {
    find(provider: string, modelId: string) {
      return models.find((m) => m.provider === provider && m.id === modelId);
    },
    getAll() {
      if (opts.throwAll) throw new Error("catalog read failed");
      return models;
    },
    getAvailable() {
      if (opts.throwGetAvailable) throw new Error("catalog unavailable");
      return available;
    },
  };
  return registry;
}

type Response<T> = T | undefined | ((title: string, options: string[], ...rest: unknown[]) => T | undefined);

export interface ScriptedCtx {
  cwd: string;
  hasUI: boolean;
  modelRegistry?: ModelRegistry<any>;
  ui: any;
  _trusted: boolean;
  isProjectTrusted(): boolean;
  _calls: {
    select: Array<{ title: string; options: string[] }>;
    input: Array<{ title: string; prefill?: string }>;
    editor: Array<{ title: string; prefill?: string }>;
    confirm: Array<{ title: string; message?: string }>;
    notify: Array<{ message: string; level?: string }>;
  };
  _queues: {
    select: Response<string>[];
    input: Response<string>[];
    editor: Response<string>[];
    confirm: Response<boolean>[];
  };
  answer(method: "select" | "input" | "editor" | "confirm", ...responses: Response<any>[]): ScriptedCtx;
  customHandler?: (factory: (tui: any, theme: any, kb: any, done: (value: any) => void) => any, options: any) => Promise<any>;
}

export function createScriptedCtx(options: {
  env: RoleEnvironment;
  trusted?: boolean;
  registry?: ModelRegistry<any>;
  custom?: ScriptedCtx["customHandler"];
}): ScriptedCtx {
  const trusted = options.trusted ?? options.env.projectTrusted;
  const calls: ScriptedCtx["_calls"] = {
    select: [],
    input: [],
    editor: [],
    confirm: [],
    notify: [],
  };
  const queues: ScriptedCtx["_queues"] = {
    select: [],
    input: [],
    editor: [],
    confirm: [],
  };
  const next = <T>(queue: Response<T>[], title: string, opts?: string[]): T | undefined => {
    const entry = queue.shift();
    if (typeof entry === "function") return (entry as (title: string, options: string[]) => T | undefined)(title, opts ?? []);
    return entry;
  };
  const ui: any = {
    notify: (message: string, level?: string) => {
      calls.notify.push({ message, level });
    },
    select: async (title: string, selectOptions: string[]) => {
      calls.select.push({ title, options: [...selectOptions] });
      return next(queues.select, title, selectOptions);
    },
    input: async (title: string, prefill?: string) => {
      calls.input.push({ title, prefill });
      return next(queues.input, title);
    },
    editor: async (title: string, prefill?: string) => {
      calls.editor.push({ title, prefill });
      return next(queues.editor, title);
    },
    confirm: async (title: string, message?: string) => {
      calls.confirm.push({ title, message });
      return next(queues.confirm, title);
    },
  };
  if (options.custom) {
    ui.custom = async (factory: any, customOptions: any) => {
      return await options.custom!(factory, customOptions);
    };
  }
  const ctx: ScriptedCtx = {
    cwd: options.env.cwd,
    hasUI: true,
    modelRegistry: options.registry,
    ui,
    _trusted: trusted,
    isProjectTrusted() {
      return ctx._trusted;
    },
    _calls: calls,
    _queues: queues,
    answer(method, ...responses) {
      queues[method].push(...(responses as any));
      return ctx;
    },
    customHandler: options.custom,
  };
  return ctx;
}
