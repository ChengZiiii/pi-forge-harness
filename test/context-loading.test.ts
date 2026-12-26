import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const workflowCommands = readFileSync(resolve(process.cwd(), "src/forge/workflows/commands.ts"), "utf8");
const expectedGroups = {
  plan: [
    "plan_write", "plan_help", "plan_list", "plan_show", "plan_new", "plan_enter", "plan_edit", "plan_exit",
    "plan_approve", "plan_approve_run", "plan_run", "plan_pause", "plan_resume", "plan_stop", "plan_handoff",
    "plan_tick", "plan_close", "plan_reopen", "plan_discard",
  ],
  goal: [
    "goal_write", "goal_approve", "goal_check", "goal_pause", "goal_resume", "goal_discard", "goal_complete",
    "goal_attach", "goal_detach",
  ],
  crew: ["crew_begin", "crew_close"],
  dynamic: ["dynamic_prepare", "dynamic_status", "dynamic_template", "dynamic_respond", "dynamic_eval"],
  swarm: ["swarm_status", "swarm_begin", "swarm_close", "swarm_update"],
} as const;

function quotedValues(text: string): string[] {
  return [...text.matchAll(/"([^"]+)"/g)].map((match) => match[1]!);
}

function registeredWorkflowTools(): string[] {
  const names = [...workflowCommands.matchAll(/\bregister\("([^"]+)"/g)].map((match) => match[1]!);
  for (const match of workflowCommands.matchAll(/for \(const action of \[([^\]]+)\] as const\) register\(`([^`]+)\$\{action\}([^`]*)`/g)) {
    for (const action of quotedValues(match[1]!)) names.push(`${match[2]}${action}${match[3]}`);
  }
  const modeLoop = workflowCommands.match(/for \(const mode of \[([^\]]+)\] as const\) register\(`\$\{mode\}_begin`[\s\S]*?register\(`\$\{mode\}_close`/);
  if (modeLoop) {
    for (const mode of quotedValues(modeLoop[1]!)) names.push(`${mode}_begin`, `${mode}_close`);
  }
  return names;
}

describe("workflow context-loading group contract", () => {
  it("covers exactly the implementation's explicit 19/9/2/5/4 inventory and registered workflow tools", async () => {
    const { WORKFLOW_TOOL_GROUPS } = await import(pathToFileURL(resolve(process.cwd(), "src/forge/context-loading/index.js")).href);
    expect(Object.values(expectedGroups).map((names) => names.length)).toEqual([19, 9, 2, 5, 4]);
    expect(WORKFLOW_TOOL_GROUPS).toEqual(expectedGroups);
    const expected = Object.values(expectedGroups).flat();
    expect(new Set(expected).size).toBe(39);
    expect([...expected].sort()).toEqual([...registeredWorkflowTools()].sort());
  });

  it("keeps each group explicit and disjoint", () => {
    const names = Object.values(expectedGroups).flat();
    expect(names.length).toBe(39);
    expect(new Set(names).size).toBe(names.length);
    for (const [group, members] of Object.entries(expectedGroups)) {
      expect(members.every((name) => name.startsWith(`${group}_`))).toBe(true);
    }
  });
});

describe("Pi native disclosure boundaries", () => {
  it("respects ordered CLI overrides and explicit defaultTools", async () => {
    const { searchSelection } = await import("../src/forge/context-loading/native.js");
    expect(searchSelection(undefined, undefined)).toBeUndefined();
    expect(searchSelection(["read"], undefined)).toBe(false);
    expect(searchSelection(["read", "tool_search"], ["-tool_search"])).toBe(false);
    expect(searchSelection(["-tool_search"], ["-tool_search", "+tool_search"])).toBe(true);
    expect(searchSelection(["+tool_search"], ["+tool_search", "-tool_search"])).toBe(false);
  });

  it("preserves model-only, opt-out and unrelated definitions and refuses spoofed search", async () => {
    const { workflowDisclosure } = await import("../src/forge/context-loading/native.js");
    const seen: unknown[] = [];
    const active = ["read", "third_party", "tool_search"];
    let start!: () => void;
    const pi = {
      registerTool(tool: unknown) { seen.push(tool); },
      getAllTools: () => [{ name: "tool_search", exposure: "model-only", sourceInfo: { source: "user", path: "/fixture/other" } }],
      getActiveTools: () => [...active],
      setActiveTools() { throw new Error("must not overwrite another extension"); },
      on(event: string, handler: () => void) { if (event === "session_start") start = handler; },
    } as unknown as Parameters<typeof workflowDisclosure>[0];
    const adapter = workflowDisclosure(pi, true, () => ({ mode: "normal", epoch: 0 }));
    const unchanged = [{ name: "plan_help", exposure: "model-only" }, { name: "plan_write", defaultActive: false },
      { name: "plan_impostor" }, { name: "Agent" }, { name: "todo" }, { name: "get_subagent_result" }];
    for (const tool of unchanged) adapter.register(tool as never);
    expect(seen).toEqual(unchanged);
    for (const name of ["dynamic_respond", "dynamic_eval"]) {
      const disabled = { name, defaultActive: false };
      adapter.register(disabled as never);
      expect(seen.at(-1)).toBe(disabled);
    }
    const direct = { name: "dynamic_status", exposure: "direct" };
    adapter.register(direct as never);
    expect(seen.at(-1)).toMatchObject({ ...direct, exposure: "deferred", namespace: { name: "forge_dynamic" } });
    start();
    expect(adapter.effective()).toBe(false);
    expect(seen.at(-1)).toBe(direct);
    expect(active).toEqual(["read", "third_party", "tool_search"]);
  });
});

describe("prepareGroups fail-closed input contract", () => {
  it("rejects empty, unknown, oversized, and extra-field requests atomically", async () => {
    const { prepareGroups, validatePrepareGroupsInput } = await import(pathToFileURL(resolve(process.cwd(), "src/forge/context-loading/index.js")).href);
    const writes: unknown[] = [];
    const context = new Proxy(Object.create(null) as Record<string, unknown>, {
      get(_target, property) {
        if (property === "setActiveTools" || property === "registerTool" || property === "setTools") {
          return (...args: unknown[]) => writes.push([property, ...args]);
        }
        return undefined;
      },
      set(_target, property, value) {
        writes.push([property, value]);
        return true;
      },
    });
    const invalid = [
      null,
      [],
      { groups: [] },
      { groups: ["not-a-workflow-group"] },
      { groups: ["plan", "goal", "crew", "swarm", "plan", "plan"] },
      { groups: ["plan"], extra: true },
      { groups: ["x".repeat(4096)] },
    ];
    for (const input of invalid) {
      expect(() => validatePrepareGroupsInput(input), `invalid input accepted: ${JSON.stringify(input)}`).toThrow();
      expect(writes, `invalid groups mutated context: ${JSON.stringify(input)}`).toEqual([]);
    }
  });

  it("rejects malformed groups before reading or mutating the host loadout", async () => {
    const { prepareGroups } = await import(pathToFileURL(resolve(process.cwd(), "src/forge/context-loading/index.js")).href);
    const calls = { active: 0, registered: 0, writes: 0 };
    const context = {
      getActiveTools: () => { calls.active++; return ["plan_write"]; },
      getAllTools: () => { calls.registered++; return [{ name: "plan_write", sourceInfo: { path: "/forge/index.js" } }]; },
      ownedToolSources: new Map([["plan_write", "/forge/index.js"]]),
      setActiveTools: () => { calls.writes++; },
    };
    const invalidGroups: unknown[] = [null, {}, [], ["unknown"], ["plan", "goal", "crew", "swarm", "plan", "goal"], ["x".repeat(4096)]];
    for (const groups of invalidGroups) {
      expect(() => prepareGroups(context as never, groups as never, "internal" as never)).toThrow();
    }
    expect(calls).toEqual({ active: 0, registered: 0, writes: 0 });
  });

  it("rejects unsupported source and fails stale contexts closed without mutation", async () => {
    const { prepareGroups } = await import(pathToFileURL(resolve(process.cwd(), "src/forge/context-loading/index.js")).href);
    const writes: unknown[] = [];
    const context = new Proxy(Object.create(null) as Record<string, unknown>, {
      get(_target, property) {
        if (property === "getActiveTools" || property === "getAllTools") throw new Error("stale context");
        return property === "setActiveTools" ? (...args: unknown[]) => writes.push(args) : undefined;
      },
      set(_target, property, value) { writes.push([property, value]); return true; },
    });
    expect(() => prepareGroups(context as never, ["plan"] as never, "untrusted" as never))
      .toThrow(/unknown preparation source/);
    const result = prepareGroups(context as never, ["plan"] as never, "model" as never);
    expect(result).toMatchObject({ added: [], changed: false, unavailable: [{ group: "plan", reason: "stale" }] });
    expect(writes).toEqual([]);
  });

  it("reports the effective session rather than treating a saved preference as host support", async () => {
    const { progressiveDisclosureCapability, recordDisclosure } = await import("../src/forge/context-loading/index.js");
    type Host = Parameters<typeof recordDisclosure>[0];
    const host = {} as Host, other = {} as Host;
    expect(progressiveDisclosureCapability(true)).toEqual({ selected: true, effective: false, reason: "unsupported" });
    recordDisclosure(host, { selected: true, effective: true });
    recordDisclosure(other, { selected: true, effective: false, reason: "unavailable" });
    expect(progressiveDisclosureCapability(false, host)).toEqual({ selected: true, effective: true });
    expect(progressiveDisclosureCapability(true, other)).toEqual({ selected: true, effective: false, reason: "unavailable" });
  });

  it("only reports verified available groups and never writes the Pi loadout", async () => {
    const { prepareGroups, WORKFLOW_TOOL_GROUPS } = await import(pathToFileURL(resolve(process.cwd(), "src/forge/context-loading/index.js")).href);
    const allNames = Object.values(WORKFLOW_TOOL_GROUPS).flat();
    const active = allNames.filter((name) => name !== "plan_write");
    const writes: unknown[] = [];
    const context = {
      getActiveTools: () => [...active],
      getAllTools: () => allNames.map((name) => ({ name, sourceInfo: { path: "/forge/index.js" } })),
      ownedToolSources: new Map(allNames.map((name) => [name, "/forge/index.js"])),
      setActiveTools: (...args: unknown[]) => writes.push(args),
    };
    const result = prepareGroups(context as never, ["plan", "goal", "crew", "swarm"] as never, "model" as never);
    expect(result).toEqual({
      already: ["goal", "crew", "swarm"],
      added: [],
      unavailable: [{ group: "plan", reason: "unsupported", missing: ["plan_write"] }],
      changed: false,
    });
    expect(writes).toEqual([]);
  });

  it("deduplicates repeated group inspection without changing the host loadout or order", async () => {
    const { prepareGroups, WORKFLOW_TOOL_GROUPS } = await import(pathToFileURL(resolve(process.cwd(), "src/forge/context-loading/index.js")).href);
    const names = Object.values(WORKFLOW_TOOL_GROUPS).flat();
    const active = ["read", ...[...names].reverse(), "third-party-tool"];
    const activeBefore = [...active];
    let setCalls = 0;
    const context = {
      getActiveTools: () => [...active],
      getAllTools: () => [
        ...names.map((name) => ({ name, sourceInfo: { path: "/forge/index.js" } })),
        { name: "third-party-tool", sourceInfo: { path: "/other-extension/index.js" } },
      ],
      ownedToolSources: new Map(names.map((name) => [name, "/forge/index.js"])),
      setActiveTools: () => { setCalls++; },
    };
    const repeatedInput = ["swarm", "plan", "swarm", "plan"] as never;
    const expected = { already: ["swarm", "plan"], added: [], unavailable: [], changed: false };
    const inspections = await Promise.all(["model", "internal", "command"].map(async source =>
      prepareGroups(context as never, repeatedInput, source as never)));
    expect(inspections).toEqual([expected, expected, expected]);
    expect(active).toEqual(activeBefore);
    expect(setCalls).toBe(0);
  });

  it("does not infer ownership from exposed names or ambiguous duplicate registrations", async () => {
    const { prepareGroups, WORKFLOW_TOOL_GROUPS } = await import(pathToFileURL(resolve(process.cwd(), "src/forge/context-loading/index.js")).href);
    const allNames = Object.values(WORKFLOW_TOOL_GROUPS).flat();
    const context = {
      getActiveTools: () => [...allNames],
      getAllTools: () => allNames.map((name) => ({ name, sourceInfo: { path: "/other-extension/index.js" } })),
      ownedToolSources: new Map<string, string>(),
    };
    const result = prepareGroups(context as never, ["plan", "goal"] as never, "command" as never);
    expect(result).toEqual({
      already: [],
      added: [],
      unavailable: [
        { group: "plan", reason: "unknown-origin", missing: [...WORKFLOW_TOOL_GROUPS.plan] },
        { group: "goal", reason: "unknown-origin", missing: [...WORKFLOW_TOOL_GROUPS.goal] },
      ],
      changed: false,
    });

    const duplicateContext = {
      getActiveTools: () => [...allNames],
      getAllTools: () => [
        ...allNames.map((name) => ({ name, sourceInfo: { path: "/forge/index.js" } })),
        { name: "plan_write", sourceInfo: { path: "/other-extension/index.js" } },
      ],
      ownedToolSources: new Map(allNames.map((name) => [name, "/forge/index.js"])),
    };
    expect(prepareGroups(duplicateContext as never, ["plan"] as never, "internal" as never)).toEqual({
      already: [],
      added: [],
      unavailable: [{ group: "plan", reason: "unsupported", missing: ["plan_write"] }],
      changed: false,
    });
  });
});
