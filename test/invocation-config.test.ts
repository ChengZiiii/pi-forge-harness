import { describe, expect, it } from "vitest";
import {
  resolveAgentInvocationConfig,
  resolveEffectiveModelSelection,
  resolveJoinMode,
} from "../src/invocation-config.js";
import type { AgentConfig } from "../src/types.js";
import type { ModelRegistry } from "../src/model-resolver.js";

const REASONING = { provider: "p", id: "reasoning", name: "Reasoning", reasoning: true };
const PLAIN = { provider: "p", id: "plain", name: "Plain", reasoning: false };
const OTHER = { provider: "q", id: "other", name: "Other", reasoning: true };

function registry(available = [REASONING, PLAIN, OTHER]): ModelRegistry {
  return {
    find: (provider, id) => [REASONING, PLAIN, OTHER].find(m => m.provider === provider && m.id === id),
    getAll: () => [REASONING, PLAIN, OTHER],
    getAvailable: () => available,
  };
}

function makeConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    name: "Explore",
    description: "Explore",
    builtinToolNames: ["read"],
    extensions: false,
    skills: false,
    systemPrompt: "Test agent",
    promptMode: "replace",
    inheritContext: false,
    runInBackground: false,
    isolated: false,
    ...overrides,
  };
}

describe("resolveAgentInvocationConfig", () => {
  it("uses agent profile model/thinking when params omit them", () => {
    const resolved = resolveAgentInvocationConfig(
      makeConfig({
        model: "provider/profile-model",
        thinking: "high",
      }),
      {},
    );

    expect(resolved.modelInput).toBe("provider/profile-model");
    expect(resolved.modelFromParams).toBe(false);
    expect(resolved.thinking).toBe("high");
  });

  it("uses explicit model/thinking/max_turns when the role is not pinned, preserving locked strategy fields", () => {
    const resolved = resolveAgentInvocationConfig(
      makeConfig({
        maxTurns: 42,
        inheritContext: false,
        runInBackground: false,
        isolated: false,
        isolation: "worktree",
      }),
      {
        model: "provider/param-model",
        thinking: "minimal",
        max_turns: 1,
        inherit_context: true,
        run_in_background: true,
        isolated: true,
        isolation: "worktree",
      },
    );

    expect(resolved.modelInput).toBe("provider/param-model");
    expect(resolved.modelFromParams).toBe(true);
    expect(resolved.modelSource).toBe("task");
    expect(resolved.thinking).toBe("minimal");
    expect(resolved.thinkingSource).toBe("task");
    // CHE-28: caller max_turns wins over the agent-profile default.
    expect(resolved.maxTurns).toBe(1);
    expect(resolved.inheritContext).toBe(false);
    expect(resolved.runInBackground).toBe(false);
    expect(resolved.isolated).toBe(false);
    expect(resolved.isolation).toBe("worktree");
  });

  it("rejects conflicting model and thinking parameters against role pins", () => {
    expect(() => resolveAgentInvocationConfig(
      makeConfig({ model: "provider/config-model" }),
      { model: "provider/param-model" },
    )).toThrow(/model is pinned to "provider\/config-model"/);
    expect(() => resolveAgentInvocationConfig(
      makeConfig({ thinking: "high" }),
      { thinking: "minimal" },
    )).toThrow(/thinking level is pinned to "high"/);
    // Matching explicit values are accepted.
    const same = resolveAgentInvocationConfig(
      makeConfig({ model: "provider/config-model", thinking: "high" }),
      { model: "provider/config-model", thinking: "high" },
    );
    expect(same.modelInput).toBe("provider/config-model");
    expect(same.modelSource).toBe("pinned");
    expect(same.thinking).toBe("high");
    expect(same.thinkingSource).toBe("pinned");
  });

  it("falls back to agent-profile maxTurns when params omit max_turns (CHE-28)", () => {
    const resolved = resolveAgentInvocationConfig(
      makeConfig({ maxTurns: 42 }),
      {},
    );
    expect(resolved.maxTurns).toBe(42);
  });

  it("uses tool-call params when no agent config is available", () => {
    const resolved = resolveAgentInvocationConfig(undefined, {
      model: "provider/param-model",
      thinking: "minimal",
      max_turns: 3,
      inherit_context: true,
      run_in_background: true,
      isolated: true,
      isolation: "worktree",
    });

    expect(resolved.modelInput).toBe("provider/param-model");
    expect(resolved.modelFromParams).toBe(true);
    expect(resolved.thinking).toBe("minimal");
    expect(resolved.maxTurns).toBe(3);
    expect(resolved.inheritContext).toBe(true);
    expect(resolved.runInBackground).toBe(true);
    expect(resolved.isolated).toBe(true);
    expect(resolved.isolation).toBe("worktree");
  });

  it("lets parent fill in booleans when config leaves them undefined", () => {
    const resolved = resolveAgentInvocationConfig(
      makeConfig({
        inheritContext: undefined,
        runInBackground: undefined,
        isolated: undefined,
      }),
      {
        inherit_context: true,
        run_in_background: true,
        isolated: true,
      },
    );

    expect(resolved.inheritContext).toBe(true);
    expect(resolved.runInBackground).toBe(true);
    expect(resolved.isolated).toBe(true);
  });

  it("defaults booleans to false when neither config nor params set them", () => {
    const resolved = resolveAgentInvocationConfig(
      makeConfig({
        inheritContext: undefined,
        runInBackground: undefined,
        isolated: undefined,
      }),
      {},
    );

    expect(resolved.inheritContext).toBe(false);
    expect(resolved.runInBackground).toBe(false);
    expect(resolved.isolated).toBe(false);
  });

  it("rejects unknown thinking levels instead of casting garbage through", () => {
    expect(() => resolveAgentInvocationConfig(
      makeConfig({ thinking: "high" }),
      { thinking: "ludicrous" },
    )).toThrow(/thinking level is pinned to "high"/);
    expect(() => resolveAgentInvocationConfig(
      makeConfig(),
      { thinking: "ludicrous" },
    )).toThrow(/Invalid thinking level "ludicrous"/);

    const fromConfig = resolveAgentInvocationConfig(
      makeConfig({ thinking: "max" }),
      {},
    );
    expect(fromConfig.thinking).toBe("max");
  });
});

describe("resolveEffectiveModelSelection", () => {
  it("applies role pinned > task explicit > host setting > parent inherit", () => {
    const base = {
      roleName: "worker",
      parentModel: REASONING,
      hostModelOverride: "q/other",
      registry: registry(),
    };
    const pinned = resolveEffectiveModelSelection({ ...base, agentModel: "p/plain", explicitModel: "p/plain" });
    expect(pinned).toMatchObject({ ok: true, modelRef: "p/plain", modelMode: "pinned", provider: "p", modelId: "plain" });

    const task = resolveEffectiveModelSelection({ ...base, explicitModel: "p/plain" });
    expect(task).toMatchObject({ ok: true, modelRef: "p/plain", modelMode: "task" });

    const host = resolveEffectiveModelSelection(base);
    expect(host).toMatchObject({ ok: true, modelRef: "q/other", modelMode: "host" });

    const inherit = resolveEffectiveModelSelection({ ...base, hostModelOverride: "inherit" });
    expect(inherit).toMatchObject({ ok: true, modelRef: "p/reasoning", modelMode: "inherit" });
  });

  it("rejects pinned conflicts and invalid thinking", () => {
    expect(resolveEffectiveModelSelection({
      roleName: "worker",
      agentModel: "p/plain",
      explicitModel: "q/other",
      registry: registry(),
    })).toMatchObject({ ok: false, code: "model_conflict" });
    expect(resolveEffectiveModelSelection({
      roleName: "worker",
      agentThinking: "high",
      explicitThinking: "low",
      parentModel: REASONING,
      registry: registry(),
    })).toMatchObject({ ok: false, code: "thinking_conflict" });
    expect(resolveEffectiveModelSelection({
      roleName: "worker",
      explicitThinking: "ludicrous",
      parentModel: REASONING,
      registry: registry(),
    })).toMatchObject({ ok: false, code: "invalid_thinking" });
  });

  it("resolves reasoning precedence and validates against host-supported levels", () => {
    const pinned = resolveEffectiveModelSelection({
      roleName: "worker",
      agentThinking: "high",
      explicitThinking: "high",
      parentModel: REASONING,
      parentThinking: "low",
      registry: registry(),
    });
    expect(pinned).toMatchObject({ ok: true, reasoning: "high" });

    const fromParent = resolveEffectiveModelSelection({
      roleName: "worker",
      parentModel: REASONING,
      parentThinking: "off",
      registry: registry(),
    });
    expect(fromParent).toMatchObject({ ok: true, reasoning: "off" });

    const unsupported = resolveEffectiveModelSelection({
      roleName: "worker",
      explicitModel: "p/plain",
      explicitThinking: "high",
      registry: registry(),
    });
    expect(unsupported).toMatchObject({ ok: false, code: "thinking_unavailable", reason: expect.stringContaining("high") });
  });

  it("requires exact fresh availability and never uses a stale model object", () => {
    const stale = resolveEffectiveModelSelection({
      roleName: "worker",
      agentModel: "p/plain",
      registry: registry([REASONING]),
    });
    expect(stale).toMatchObject({ ok: false, code: "model_unavailable" });

    const missingMethod: ModelRegistry = { find: () => undefined, getAll: () => [PLAIN] };
    const unverified = resolveEffectiveModelSelection({
      roleName: "worker",
      agentModel: "p/plain",
      registry: missingMethod,
    });
    expect(unverified).toMatchObject({ ok: false, code: "model_unavailable", reason: expect.stringContaining("getAvailable") });

    const noModel = resolveEffectiveModelSelection({ roleName: "worker", registry: registry() });
    expect(noModel).toMatchObject({ ok: false, code: "model_unavailable", reason: "No model available for agent execution" });
  });
});

describe("resolveJoinMode", () => {
  it("returns the global default for background agents", () => {
    expect(resolveJoinMode("smart", true)).toBe("smart");
    expect(resolveJoinMode("async", true)).toBe("async");
  });

  it("ignores join mode for foreground agents", () => {
    expect(resolveJoinMode("smart", false)).toBeUndefined();
    expect(resolveJoinMode("group", false)).toBeUndefined();
  });
});
