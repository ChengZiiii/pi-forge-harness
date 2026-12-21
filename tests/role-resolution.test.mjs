import { test } from "node:test";
import assert from "node:assert/strict";
import {
  RoleResolutionError,
  digestRoleSnapshot,
  resolveRole,
  resolveRoleAsync,
  revalidateRoleSnapshot,
  snapshotRole,
  snapshotRoleAsync,
} from "../src/forge/role-resolution.ts";

function makeRole(name, overrides = {}) {
  return {
    name,
    description: `${name} description`,
    builtinToolNames: ["read"],
    disallowedTools: [],
    extensions: false,
    skills: false,
    systemPrompt: `Prompt for ${name}`,
    promptMode: "replace",
    enabled: true,
    ...overrides,
  };
}

function errorWith(predicate) {
  return (error) => {
    assert.ok(error instanceof RoleResolutionError, `expected RoleResolutionError, got ${error}`);
    predicate(error);
    return true;
  };
}

// ---- precedence, defaults, trust, ambiguity, disabled/missing ----

test("defaults to general-purpose and resolves project > global > builtin with shadowed sources", () => {
  const builtin = [makeRole("general-purpose", { systemPrompt: "builtin gp" }), makeRole("Worker", { systemPrompt: "builtin worker" })];
  const global = new Map([["worker", makeRole("worker", { systemPrompt: "global worker" })]]);
  const project = [makeRole("Worker", { systemPrompt: "project worker", extensions: true, builtinToolNames: undefined })];

  const defaultSnapshot = resolveRole({ sources: { builtin } });
  assert.equal(defaultSnapshot.roleName, "general-purpose");
  assert.equal(defaultSnapshot.source, "builtin");
  assert.equal(defaultSnapshot.prompt, "builtin gp");
  assert.equal(defaultSnapshot.enabled, true);

  const projectSnapshot = resolveRole({ role: "WORKER", sources: { project, global, builtin, projectTrusted: true } });
  assert.equal(projectSnapshot.roleName, "Worker");
  assert.equal(projectSnapshot.source, "project");
  assert.equal(projectSnapshot.prompt, "project worker");
  assert.deepEqual(projectSnapshot.shadowedSources, ["global", "builtin"]);
  assert.deepEqual(projectSnapshot.tools, ["bash", "edit", "find", "grep", "ls", "read", "write"]);
  assert.equal(projectSnapshot.extensions, true);

  // Untrusted/unknown project trust must not apply project overrides.
  const untrusted = resolveRole({ role: "worker", sources: { project, global, builtin, projectTrusted: false } });
  assert.equal(untrusted.source, "global");
  assert.equal(untrusted.roleName, "worker");
  assert.equal(untrusted.prompt, "global worker");
  assert.deepEqual(untrusted.shadowedSources, ["builtin"]);
});

test("accepts plain arrays, maps, records, and sync loader callbacks", () => {
  const builtin = () => new Map([["general-purpose", makeRole("general-purpose")]]);
  const global = () => ({ worker: makeRole("worker", { systemPrompt: "global callback" }) });
  const project = () => [makeRole("Worker", { systemPrompt: "project callback" })];
  const snapshot = resolveRole({ role: "worker", sources: { builtin, global, project } });
  assert.equal(snapshot.source, "project");
  assert.equal(snapshot.prompt, "project callback");
});

test("rejects disabled roles even when other fields are invalid", () => {
  const sources = {
    builtin: [
      makeRole("paused", { enabled: false, model: "not-a-model" }),
      makeRole("worker"),
    ],
  };
  assert.throws(
    () => resolveRole({ role: "paused", sources }),
    errorWith((error) => {
      assert.equal(error.code, "role_disabled");
      assert.match(error.message, /^role "paused" is disabled$/);
    }),
  );
  assert.throws(
    () => resolveRole({ role: "paused", sources: { project: [makeRole("paused", { enabled: false, model: "bad" })], builtin: sources.builtin } }),
    /role "paused" is disabled/,
  );
});

test("rejects ambiguous duplicate names at the same precedence, including case collisions", () => {
  assert.throws(
    () => resolveRole({ role: "worker", sources: { project: [makeRole("worker"), makeRole("worker")] } }),
    errorWith((error) => {
      assert.equal(error.code, "ambiguous_role");
      assert.match(error.message, /^ambiguous role "worker" in project/);
    }),
  );
  assert.throws(
    () => resolveRole({
      role: "reviewer",
      sources: { global: [makeRole("Reviewer"), makeRole("reviewer")] },
    }),
    /^RoleResolutionError: ambiguous role "reviewer" in global: "Reviewer", "reviewer"$/,
  );
  assert.throws(
    () => resolveRole({
      role: "reviewer",
      sources: { project: [makeRole("Reviewer"), makeRole("reviewer")], global: [makeRole("reviewer")] },
    }),
    errorWith((error) => {
      assert.equal(error.code, "ambiguous_role");
      assert.equal(error.source, "project");
    }),
  );

  // Same name across different precedence levels is not ambiguous: project wins.
  const snapshot = resolveRole({
    role: "reviewer",
    sources: {
      project: [makeRole("reviewer", { systemPrompt: "project" })],
      global: [makeRole("reviewer", { systemPrompt: "global" })],
    },
  });
  assert.equal(snapshot.source, "project");
  assert.equal(snapshot.prompt, "project");
});

test("rejects missing roles without silent fallback", () => {
  assert.throws(
    () => resolveRole({ role: "does-not-exist", sources: { builtin: [makeRole("general-purpose")] } }),
    errorWith((error) => {
      assert.equal(error.code, "role_missing");
      assert.match(error.message, /role "does-not-exist" not found in project, global, or builtin sources/);
    }),
  );
  // general-purpose is not implicitly invented when no builtin source supplies it.
  assert.throws(
    () => resolveRole({ sources: { builtin: [makeRole("worker")] } }),
    /role "general-purpose" not found/,
  );
});

// ---- validation ----

test("rejects invalid role configuration and invalid models with clear errors", () => {
  const sourcesFor = (config) => ({ builtin: [makeRole("worker", config)] });

  assert.throws(
    () => resolveRole({ role: "worker", sources: sourcesFor({ model: "just-a-model" }) }),
    errorWith((error) => {
      assert.equal(error.code, "invalid_model");
      assert.match(error.message, /invalid role "worker" model "just-a-model"/);
    }),
  );
  assert.throws(
    () => resolveRole({ role: "worker", sources: sourcesFor({ model: "provider/" }) }),
    /invalid role "worker" model "provider\/"/,
  );
  assert.throws(
    () => resolveRole({ role: "worker", sources: sourcesFor({ model: "/model" }) }),
    /invalid role "worker" model "\/model"/,
  );
  assert.throws(
    () => resolveRole({ role: "worker", sources: sourcesFor({ thinking: "extreme" }) }),
    errorWith((error) => {
      assert.match(error.message, /invalid role "worker": thinking "extreme"/);
    }),
  );
  assert.throws(
    () => resolveRole({ role: "worker", sources: sourcesFor({ builtinToolNames: "read" }) }),
    /invalid role "worker": tools must be a list of tool names/,
  );
  assert.throws(
    () => resolveRole({ role: "worker", sources: sourcesFor({ builtinToolNames: ["none", "read"] }) }),
    /invalid role "worker": "tools" cannot combine "none"/,
  );
  assert.throws(
    () => resolveRole({ role: "worker", sources: sourcesFor({ disallowedTools: ["read", 1] }) }),
    /invalid role "worker": disallowed tools contains invalid tool name/,
  );
  assert.throws(
    () => resolveRole({ role: "worker", sources: sourcesFor({ extensions: "all" }) }),
    /invalid role "worker": extensions must be true, false, or a list of names/,
  );
  assert.throws(
    () => resolveRole({ role: "worker", sources: sourcesFor({ skills: [3] }) }),
    /invalid role "worker": skills contains invalid name/,
  );
  assert.throws(
    () => resolveRole({ role: "worker", sources: sourcesFor({ enabled: "no" }) }),
    /invalid role "worker": enabled must be a boolean/,
  );
  assert.throws(
    () => resolveRole({ role: "worker", sources: sourcesFor({ memory: "global" }) }),
    /invalid role "worker": memory must be/,
  );
  assert.throws(
    () => resolveRole({ role: "worker", sources: sourcesFor({ promptMode: "merge" }) }),
    /invalid role "worker": promptMode must be/,
  );
  assert.throws(
    () => resolveRole({ role: "worker", sources: sourcesFor({ maxTurns: -1 }) }),
    /invalid role "worker": maxTurns must be a non-negative integer/,
  );
});

test("rejects unavailable pinned or inherited models without fallback", () => {
  const role = makeRole("worker", { model: "offline/pinned" });
  assert.throws(
    () => resolveRole({
      role: "worker",
      sources: { builtin: [role] },
      parent: { model: "offline/parent" },
      host: { availableModels: ["offline/parent"] },
    }),
    errorWith((error) => {
      assert.equal(error.code, "model_unavailable");
      assert.match(error.message, /model "offline\/pinned" for role "worker" is unavailable/);
    }),
  );
  assert.throws(
    () => resolveRole({
      role: "worker",
      sources: { builtin: [makeRole("worker")] },
      parent: { model: "offline/parent" },
      host: { availableModels: () => false },
    }),
    /model "offline\/parent" for role "worker" is unavailable/,
  );
  // A model override with invalid syntax is rejected too.
  assert.throws(
    () => resolveRole({
      role: "worker",
      sources: { builtin: [makeRole("worker")] },
      host: { modelOverride: "bad" },
    }),
    /invalid model override "bad": expected "provider\/model" or "inherit"/,
  );
});

// ---- model and reasoning ----

test("pinned role model takes precedence over host override and parent model", () => {
  const snapshot = resolveRole({
    role: "worker",
    sources: { builtin: [makeRole("worker", { model: "offline/pinned" })] },
    parent: { model: "offline/parent" },
    host: { modelOverride: "offline/host", availableModels: ["offline/pinned"] },
  });
  assert.equal(snapshot.model, "offline/pinned");
  assert.equal(snapshot.modelMode, "pinned");
  assert.equal(snapshot.provider, "offline");
  assert.equal(snapshot.modelId, "pinned");

  // Task/workflow override cannot rewrite a pinned role model.
  assert.throws(
    () => resolveRole({
      role: "worker",
      sources: { builtin: [makeRole("worker", { model: "offline/pinned" })] },
      task: { model: "offline/task" },
    }),
    /role "worker" model is pinned to "offline\/pinned"; cannot override with task model "offline\/task"/,
  );
  const sameTaskModel = resolveRole({
    role: "worker",
    sources: { builtin: [makeRole("worker", { model: "offline/pinned" })] },
    task: { model: "offline/pinned" },
  });
  assert.equal(sameTaskModel.model, "offline/pinned");
});

test("inherits parent model when unpinned/inherit and materializes it in the snapshot", () => {
  const unpinned = resolveRole({
    role: "worker",
    sources: { builtin: [makeRole("worker")] },
    parent: { model: "offline/parent" },
  });
  assert.equal(unpinned.model, "offline/parent");
  assert.equal(unpinned.modelMode, "inherit");
  assert.equal(unpinned.provider, "offline");
  assert.equal(unpinned.modelId, "parent");

  const explicitInherit = resolveRole({
    role: "worker",
    sources: { builtin: [makeRole("worker", { model: "inherit" })] },
    parent: { model: "offline/parent" },
  });
  assert.equal(explicitInherit.model, "offline/parent");
  assert.equal(explicitInherit.modelMode, "inherit");

  const hostOverride = resolveRole({
    role: "worker",
    sources: { builtin: [makeRole("worker")] },
    parent: { model: "offline/parent" },
    host: { modelOverride: "offline/host" },
  });
  assert.equal(hostOverride.model, "offline/host");
  assert.equal(hostOverride.modelMode, "host");

  const hostForcedInherit = resolveRole({
    role: "worker",
    sources: { builtin: [makeRole("worker")] },
    parent: { model: "offline/parent" },
    host: { modelOverride: "inherit" },
  });
  assert.equal(hostForcedInherit.model, "offline/parent");
  assert.equal(hostForcedInherit.modelMode, "inherit");

  const noParentModel = resolveRole({ role: "worker", sources: { builtin: [makeRole("worker")] } });
  assert.equal(noParentModel.model, undefined);
  assert.equal(noParentModel.modelMode, "inherit");
});

test("supports reasoning off, none alias -> off, explicit levels, inherit, and rejects invalid values", () => {
  const resolveWithThinking = (thinking) => resolveRole({
    role: "worker",
    sources: { builtin: [makeRole("worker", thinking === undefined ? {} : { thinking })] },
  });
  assert.equal(resolveWithThinking("off").reasoning, "off");
  // "none" means disable thinking, not inherit/undefined.
  assert.equal(resolveWithThinking("none").reasoning, "off");
  assert.equal(resolveWithThinking("high").reasoning, "high");
  assert.equal(resolveWithThinking("xhigh").reasoning, "xhigh");
  // Inheritance is distinct from off.
  assert.equal(resolveWithThinking(undefined).reasoning, undefined);
  assert.equal(resolveWithThinking("inherit").reasoning, undefined);
  assert.throws(() => resolveWithThinking("bogus"), /thinking "bogus"/);
});

// ---- restrictions subtract, never expand ----

test("parent/host/task denylists and allowlists subtract tools and never expand privilege", () => {
  const role = makeRole("worker", {
    builtinToolNames: ["read", "grep", "bash", "write", "edit"],
    disallowedTools: ["write"],
  });
  const snapshot = resolveRole({
    role: "worker",
    sources: { builtin: [role] },
    parent: { deniedTools: ["bash"] },
    host: { deniedTools: ["grep"] },
    task: { deniedTools: ["edit"] },
  });
  assert.deepEqual(snapshot.tools, ["read"]);
  assert.deepEqual(snapshot.deniedTools, ["bash", "edit", "grep", "write"]);

  // Parent and host allowlists intersect; they cannot add bash back.
  const intersected = resolveRole({
    role: "worker",
    sources: { builtin: [makeRole("worker", { builtinToolNames: ["read", "grep"] })] },
    parent: { allowedTools: ["read", "bash"] },
    host: { allowedTools: ["read", "grep", "bash"] },
  });
  assert.deepEqual(intersected.tools, ["read"]);

  // Host allowlist alone cannot expand a role's allowlist.
  const hostOnly = resolveRole({
    role: "worker",
    sources: { builtin: [makeRole("worker", { builtinToolNames: ["read"] })] },
    host: { allowedTools: ["read", "bash", "write"] },
  });
  assert.deepEqual(hostOnly.tools, ["read"]);

  // Empty allowlist means no tools.
  const empty = resolveRole({
    role: "worker",
    sources: { builtin: [makeRole("worker", { builtinToolNames: ["read", "grep"] })] },
    parent: { allowedTools: [] },
  });
  assert.deepEqual(empty.tools, []);
});

test("read-only/planning restrictions keep only read-only tools", () => {
  const role = makeRole("worker", { builtinToolNames: ["read", "grep", "find", "bash", "write", "edit"] });
  const readOnly = resolveRole({
    role: "worker",
    sources: { builtin: [role] },
    task: { readOnly: true },
  });
  assert.deepEqual(readOnly.tools, ["find", "grep", "read"]);

  const planMode = resolveRole({
    role: "worker",
    sources: { builtin: [role] },
    parent: { planMode: true },
  });
  assert.deepEqual(planMode.tools, ["find", "grep", "read"]);
});

test("extensions cannot be re-enabled or expanded by role config or injection", () => {
  // Disabled extension switch wins over role extension config.
  const hostDisabled = resolveRole({
    role: "worker",
    sources: { builtin: [makeRole("worker", { builtinToolNames: ["read"], extensions: true })] },
    host: { extensionsEnabled: false, extensionTools: ["ctx_execute", "bash"] },
  });
  assert.equal(hostDisabled.extensions, false);
  assert.deepEqual(hostDisabled.tools, ["read"]);

  // Role cannot expand when parent/extensions permissions are false.
  const roleTrueParentFalse = resolveRole({
    role: "worker",
    sources: { builtin: [makeRole("worker", { extensions: true })] },
    parent: { extensions: false },
  });
  assert.equal(roleTrueParentFalse.extensions, false);
  const roleTrueHostFalse = resolveRole({
    role: "worker",
    sources: { builtin: [makeRole("worker", { extensions: true })] },
    host: { extensions: false },
  });
  assert.equal(roleTrueHostFalse.extensions, false);
  const roleFalse = resolveRole({
    role: "worker",
    sources: { builtin: [makeRole("worker", { extensions: false })] },
    parent: { extensions: true },
    host: { extensions: true, extensionsEnabled: true },
  });
  assert.equal(roleFalse.extensions, false);

  // Extension lists intersect.
  const listed = resolveRole({
    role: "worker",
    sources: { builtin: [makeRole("worker", { extensions: ["a", "b"] })] },
    host: { extensions: ["b", "c"] },
  });
  assert.deepEqual(listed.extensions, ["b"]);
  const allowed = resolveRole({
    role: "worker",
    sources: { builtin: [makeRole("worker", { extensions: true })] },
    host: { extensionsAllowed: ["x"] },
  });
  assert.deepEqual(allowed.extensions, ["x"]);

  // Explicit role tool list cannot receive injected tools not already allowed.
  const noExpand = resolveRole({
    role: "worker",
    sources: { builtin: [makeRole("worker", { builtinToolNames: ["read"], extensions: true })] },
    host: { extensionTools: ["read", "bash", "ctx_execute"], extensionsEnabled: true },
  });
  assert.deepEqual(noExpand.tools, ["read"]);

  // Universal role tools allow injected tools only when extensions are enabled
  // and the injection is not denied by parent/host/task.
  const universal = resolveRole({
    role: "worker",
    sources: { builtin: [makeRole("worker", { builtinToolNames: undefined, extensions: true })] },
    host: { extensionTools: ["ctx_execute"], extensionsEnabled: true },
  });
  assert.ok(universal.tools.includes("ctx_execute"));
  const deniedInjection = resolveRole({
    role: "worker",
    sources: { builtin: [makeRole("worker", { builtinToolNames: undefined, extensions: true })] },
    parent: { deniedTools: ["ctx_execute"] },
    host: { extensionTools: ["ctx_execute"], extensionsEnabled: true },
  });
  assert.ok(!deniedInjection.tools.includes("ctx_execute"));

  // A disabled extension cannot provide a tool merely because role config lists it.
  const explicitExtensionToolDisabled = resolveRole({
    role: "worker",
    sources: { builtin: [makeRole("worker", { builtinToolNames: ["read", "ctx_execute"], extensions: true })] },
    host: { extensionsEnabled: false, extensionTools: ["ctx_execute"] },
  });
  assert.equal(explicitExtensionToolDisabled.extensions, false);
  assert.deepEqual(explicitExtensionToolDisabled.tools, ["read"]);
});

test("skills restrictions intersect and subtract, never expand", () => {
  const intersect = resolveRole({
    role: "worker",
    sources: { builtin: [makeRole("worker", { skills: ["a", "b"] })] },
    parent: { skills: ["b", "c"] },
  });
  assert.deepEqual(intersect.skills, ["b"]);

  const denied = resolveRole({
    role: "worker",
    sources: { builtin: [makeRole("worker", { skills: ["a", "b"] })] },
    host: { skillsDenied: ["b"] },
  });
  assert.deepEqual(denied.skills, ["a"]);
  assert.deepEqual(denied.deniedSkills, ["b"]);

  const deniedAll = resolveRole({
    role: "worker",
    sources: { builtin: [makeRole("worker", { skills: ["a"] })] },
    host: { skillsDenied: ["a"] },
  });
  assert.equal(deniedAll.skills, false);

  const falseRole = resolveRole({
    role: "worker",
    sources: { builtin: [makeRole("worker", { skills: false })] },
    parent: { skills: true },
    host: { skills: true, skillsAllowed: ["a"], skillsEnabled: true },
  });
  assert.equal(falseRole.skills, false);

  const allowedDenied = resolveRole({
    role: "worker",
    sources: { builtin: [makeRole("worker", { skills: true })] },
    host: { skillsAllowed: ["a", "b"], skillsDenied: ["b"] },
  });
  assert.deepEqual(allowedDenied.skills, ["a"]);

  const materialized = resolveRole({
    role: "worker",
    sources: { builtin: [makeRole("worker", { skills: true })] },
    host: { availableSkills: ["public", "secret"], skillsDenied: ["secret"] },
  });
  assert.deepEqual(materialized.skills, ["public"]);

  const unlistedDeny = resolveRole({
    role: "worker",
    sources: { builtin: [makeRole("worker", { skills: true })] },
    host: { skillsDenied: ["secret"] },
  });
  assert.equal(unlistedDeny.skills, true);
  assert.deepEqual(unlistedDeny.deniedSkills, ["secret"]);
});

test("memory only introduces read, never write/edit, and remains subject to parent denials", () => {
  const readOnlyMemory = resolveRole({
    role: "worker",
    sources: { builtin: [makeRole("worker", { builtinToolNames: ["grep"], memory: "project" })] },
  });
  assert.deepEqual(readOnlyMemory.tools, ["grep", "read"]);
  assert.ok(!readOnlyMemory.tools.includes("write"));
  assert.ok(!readOnlyMemory.tools.includes("edit"));

  const deniedRead = resolveRole({
    role: "worker",
    sources: { builtin: [makeRole("worker", { builtinToolNames: ["grep"], memory: "project" })] },
    parent: { deniedTools: ["read"] },
  });
  assert.deepEqual(deniedRead.tools, ["grep"]);
});

// ---- deterministic snapshot / digest / revalidation ----

test("snapshot fields, digest stability, and effective-change detection", () => {
  const role = makeRole("worker", {
    builtinToolNames: ["read", "grep"],
    disallowedTools: ["write"],
    model: "offline/m1",
    thinking: "high",
    extensions: ["ext-b", "ext-a"],
    skills: ["s2", "s1"],
    systemPrompt: "Prompt v1",
  });
  const first = resolveRole({ role: "worker", sources: { builtin: [role] }, parent: { model: "offline/parent" } });
  const second = snapshotRole({ role: "worker", sources: { builtin: [role] }, parent: { model: "offline/parent" } });

  assert.equal(first.roleName, "worker");
  assert.equal(first.source, "builtin");
  assert.equal(first.enabled, true);
  assert.equal(first.model, "offline/m1");
  assert.equal(first.reasoning, "high");
  assert.deepEqual(first.tools, ["grep", "read"]);
  assert.deepEqual(first.deniedTools, ["write"]);
  assert.deepEqual(first.skills, ["s1", "s2"]);
  assert.deepEqual(first.extensions, ["ext-a", "ext-b"]);
  assert.equal(first.prompt, "Prompt v1");
  assert.match(first.digest, /^[0-9a-f]{64}$/);
  assert.equal(first.digest, first.digest);
  assert.equal(first.digest, digestRoleSnapshot(first));
  assert.deepEqual(second, first);

  // Input ordering must not affect arrays or digest.
  const reordered = makeRole("worker", {
    builtinToolNames: ["grep", "read"],
    disallowedTools: ["write"],
    model: "offline/m1",
    thinking: "high",
    extensions: ["ext-a", "ext-b"],
    skills: ["s1", "s2"],
    systemPrompt: "Prompt v1",
  });
  const reorderedSnapshot = resolveRole({ role: "worker", sources: { builtin: [reordered] }, parent: { model: "offline/parent" } });
  assert.equal(reorderedSnapshot.digest, first.digest);

  // Effective changes alter the digest.
  const changedPrompt = resolveRole({
    role: "worker",
    sources: { builtin: [makeRole("worker", { ...role, systemPrompt: "Prompt v2" })] },
    parent: { model: "offline/parent" },
  });
  const changedModel = resolveRole({
    role: "worker",
    sources: { builtin: [makeRole("worker", { ...role, model: "offline/m2" })] },
    parent: { model: "offline/parent" },
  });
  const changedTools = resolveRole({
    role: "worker",
    sources: { builtin: [makeRole("worker", { ...role, builtinToolNames: ["read"] })] },
    parent: { model: "offline/parent" },
  });
  assert.notEqual(changedPrompt.digest, first.digest);
  assert.notEqual(changedModel.digest, first.digest);
  assert.notEqual(changedTools.digest, first.digest);
});

test("revalidateRoleSnapshot succeeds when unchanged and detects drift after queueing", () => {
  const role = makeRole("worker", {
    builtinToolNames: ["read", "grep"],
    disallowedTools: ["bash"],
    model: "offline/m1",
    thinking: "high",
    systemPrompt: "Prompt v1",
  });
  const baseInput = {
    role: "worker",
    sources: { builtin: [role] },
    parent: { deniedTools: ["write"], model: "offline/parent" },
    host: { availableModels: ["offline/m1"] },
  };
  const queued = resolveRole(baseInput);
  const unchanged = revalidateRoleSnapshot(queued, baseInput);
  assert.equal(unchanged.ok, true);
  assert.equal(unchanged.reason, undefined);
  assert.equal(unchanged.snapshot?.digest, queued.digest);

  const modelDriftInput = {
    ...baseInput,
    sources: { builtin: [makeRole("worker", { ...role, model: "offline/m2" })] },
    host: { availableModels: ["offline/m2"] },
  };
  const modelDrift = revalidateRoleSnapshot(queued, modelDriftInput);
  assert.equal(modelDrift.ok, false);
  assert.match(modelDrift.reason, /provider\/model/);
  assert.match(modelDrift.reason, /offline\/m1/);
  assert.match(modelDrift.reason, /offline\/m2/);
  assert.ok(modelDrift.changed?.includes("provider/model"));

  const toolsDriftInput = {
    ...baseInput,
    sources: { builtin: [makeRole("worker", { ...role, builtinToolNames: ["read"] })] },
  };
  const toolsDrift = revalidateRoleSnapshot(queued, toolsDriftInput);
  assert.equal(toolsDrift.ok, false);
  assert.match(toolsDrift.reason, /tools/);
  assert.ok(toolsDrift.changed?.includes("tools"));

  const reasoningDriftInput = {
    ...baseInput,
    sources: { builtin: [makeRole("worker", { ...role, thinking: "off" })] },
  };
  const reasoningDrift = revalidateRoleSnapshot(queued, reasoningDriftInput);
  assert.equal(reasoningDrift.ok, false);
  assert.match(reasoningDrift.reason, /reasoning/);
  assert.match(reasoningDrift.reason, /off/);

  const promptDriftInput = {
    ...baseInput,
    sources: { builtin: [makeRole("worker", { ...role, systemPrompt: "Prompt v2" })] },
  };
  const promptDrift = revalidateRoleSnapshot(queued, promptDriftInput);
  assert.equal(promptDrift.ok, false);
  assert.match(promptDrift.reason, /prompt/);

  const permissionDriftInput = {
    ...baseInput,
    parent: { deniedTools: ["write", "grep"], model: "offline/parent" },
  };
  const permissionDrift = revalidateRoleSnapshot(queued, permissionDriftInput);
  assert.equal(permissionDrift.ok, false);
  assert.match(permissionDrift.reason, /tools|denied tools/);

  // Disabled after queueing (resolution rejects).
  const disabledDrift = revalidateRoleSnapshot(queued, {
    ...baseInput,
    sources: { builtin: [makeRole("worker", { ...role, enabled: false })] },
  });
  assert.equal(disabledDrift.ok, false);
  assert.match(disabledDrift.reason, /role "worker" is disabled/);
  assert.deepEqual(disabledDrift.changed, ["disabled"]);

  // Removed / unknown after queueing.
  const missingDrift = revalidateRoleSnapshot(queued, {
    ...baseInput,
    role: "gone",
    sources: { builtin: [role] },
  });
  assert.equal(missingDrift.ok, false);
  assert.match(missingDrift.reason, /not found/);

  // Model becomes unavailable after queueing.
  const unavailableDrift = revalidateRoleSnapshot(queued, {
    ...baseInput,
    host: { availableModels: ["offline/other"] },
  });
  assert.equal(unavailableDrift.ok, false);
  assert.match(unavailableDrift.reason, /unavailable/);

  // A snapshot supplied directly as disabled is rejected too.
  const disabledSnapshot = { ...queued, enabled: false, digest: digestRoleSnapshot({ ...queued, enabled: false }) };
  const directDisabled = revalidateRoleSnapshot(disabledSnapshot, disabledSnapshot);
  assert.equal(directDisabled.ok, false);
  assert.match(directDisabled.reason, /disabled/);
});

test("revalidation accepts a freshly resolved snapshot as current resolution", () => {
  const input = { role: "worker", sources: { builtin: [makeRole("worker")] } };
  const queued = resolveRole(input);
  const current = resolveRole(input);
  const result = revalidateRoleSnapshot(queued, current);
  assert.equal(result.ok, true);
  assert.equal(result.snapshot?.digest, queued.digest);
});

test("computerUse defaults true, validates booleans, participates in digest and revalidation", () => {
  const enabled = resolveRole({ role: "worker", sources: { builtin: [makeRole("worker")] } });
  assert.equal(enabled.computerUse, true);
  const disabled = resolveRole({ role: "worker", sources: { builtin: [makeRole("worker", { computerUse: false })] } });
  assert.equal(disabled.computerUse, false);
  assert.notEqual(disabled.digest, enabled.digest);
  assert.notEqual(disabled.configDigest, enabled.configDigest);
  const changed = revalidateRoleSnapshot(disabled, enabled);
  assert.equal(changed.ok, false);
  assert.deepEqual(changed.changed, ["computerUse"]);
  assert.match(changed.reason, /computerUse|desktop tools/i);
  assert.throws(
    () => resolveRole({ role: "worker", sources: { builtin: [makeRole("worker", { computerUse: "no" })] } }),
    /computerUse must be a boolean/,
  );
});

// ---- async loader support ----

test("supports async loader callbacks without real I/O or model calls", async () => {
  const builtin = async () => new Map([["general-purpose", makeRole("general-purpose")]]);
  const global = async () => ({ worker: makeRole("worker", { systemPrompt: "async global" }) });
  const project = async () => [makeRole("Worker", { systemPrompt: "async project" })];

  const snapshot = await resolveRoleAsync({ role: "worker", sources: { builtin, global, project } });
  assert.equal(snapshot.source, "project");
  assert.equal(snapshot.prompt, "async project");
  assert.equal(snapshot.roleName, "Worker");

  const alias = await snapshotRoleAsync({ role: "worker", sources: { builtin, global, project: undefined } });
  assert.equal(alias.source, "global");
  assert.equal(alias.prompt, "async global");

  // Sync resolver rejects Promise-returning loaders with an explicit instruction.
  assert.throws(
    () => resolveRole({ role: "worker", sources: { project } }),
    errorWith((error) => {
      assert.equal(error.code, "invalid_sources");
      assert.match(error.message, /use resolveRoleAsync\(\)/);
    }),
  );
});
