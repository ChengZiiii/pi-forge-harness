import { describe, expect, it } from "vitest";
import {
  evaluateModel,
  evaluateModelAndThinking,
  evaluateThinking,
  hostSupportedThinkingLevels,
  listModelChoices,
  reviewThinkingAfterModelChange,
} from "../src/forge/pool/model-capability.js";
import { makeRegistry } from "./role-test-helpers.js";

const reasoningModel = {
  provider: "open",
  id: "reasoner",
  name: "Reasoner",
  reasoning: true,
  thinkingLevelMap: { off: null, minimal: "minimal", low: "low", medium: "medium", high: "high" } as Record<string, string | null>,
};
const plainModel = { provider: "open", id: "plain", name: "Plain", reasoning: false };
const slashModel = { provider: "openrouter", id: "org/nested-model", name: "Slash", reasoning: true };

describe("host thinking capability", () => {
  it("uses Pi 1.10.0 host rules for no-reasoning, no-map and partial maps", () => {
    expect(hostSupportedThinkingLevels(plainModel)).toEqual(["off"]);
    expect(hostSupportedThinkingLevels({ provider: "p", id: "m", name: "m", reasoning: true })).toEqual([
      "off", "minimal", "low", "medium", "high",
    ]);
    expect(hostSupportedThinkingLevels(reasoningModel)).toEqual(["minimal", "low", "medium", "high"]);
    expect(hostSupportedThinkingLevels({
      provider: "p", id: "m", name: "m", reasoning: true,
      thinkingLevelMap: { xhigh: "xhigh", max: null },
    })).toEqual(["off", "minimal", "low", "medium", "high", "xhigh"]);
  });
});

describe("model and thinking evaluation", () => {
  it("resolves fixed model refs exactly by first slash and never fuzzy matches", () => {
    const registry = makeRegistry([reasoningModel, slashModel]);
    const slash = evaluateModel("openrouter/org/nested-model", registry);
    expect(slash.status).toBe("available");
    expect(slash.modelId).toBe("org/nested-model");
    expect(slash.supportedThinking).toEqual(["off", "minimal", "low", "medium", "high"]);
    const wrongSlash = evaluateModel("openrouter/org/other", registry);
    expect(wrongSlash.status).toBe("unavailable");
    expect(wrongSlash.canDispatch).toBe(false);
    const fuzzy = evaluateModel("open/reason", registry);
    expect(fuzzy.status).toBe("unavailable");
    expect(fuzzy.reason).toMatch(/exact match required|no fuzzy/i);
    const invalid = evaluateModel("/bad", registry);
    expect(invalid.status).toBe("invalid");
    expect(evaluateModel("open /x", registry).status).toBe("invalid");
    expect(evaluateModel("open/", registry).status).toBe("invalid");
  });

  it("distinguishes available, unavailable, unverified and failed catalog reads", () => {
    const available = makeRegistry([reasoningModel], { available: [reasoningModel], });
    expect(evaluateModel("open/reasoner", available).status).toBe("available");
    const knownOnly = makeRegistry([reasoningModel], { available: [] });
    expect(evaluateModel("open/reasoner", knownOnly).status).toBe("unavailable");
    expect(evaluateModel("open/missing", knownOnly).status).toBe("unavailable");
    const empty = makeRegistry([], { available: [] });
    const emptyResult = evaluateModel("open/whatever", empty);
    expect(emptyResult.status).toBe("unavailable");
    expect(emptyResult.reason).toMatch(/catalog is empty/i);
    expect(evaluateModel("open/reasoner", undefined).status).toBe("unverified");
    const broken = makeRegistry([], { throwGetAvailable: true });
    const brokenResult = evaluateModel("open/x", broken);
    expect(brokenResult.status).toBe("unverified");
    expect(brokenResult.reason).toMatch(/could not be read/i);
    expect(evaluateModel(undefined, available).status).toBe("inherit");
    expect(evaluateModel("", available).status).toBe("inherit");
    // getAvailable throws must not crash listModelChoices.
    expect(listModelChoices(broken)).toEqual([]);
    expect(listModelChoices(available).length).toBe(1);
  });

  it("validates thinking levels against host capability, including off and inherited model", () => {
    const registry = makeRegistry([reasoningModel, plainModel]);
    const onReasoner = evaluateThinking("open/reasoner", "off", registry);
    expect(onReasoner.status).toBe("unsupported");
    expect(onReasoner.canDispatch).toBe(false);
    expect(onReasoner.supportedThinking).toEqual(["minimal", "low", "medium", "high"]);
    expect(evaluateThinking("open/reasoner", "low", registry).status).toBe("supported");
    expect(evaluateThinking("open/reasoner", "xhigh", registry).status).toBe("unsupported");
    expect(evaluateThinking("open/plain", "off", registry).status).toBe("supported");
    expect(evaluateThinking("open/plain", "low", registry).status).toBe("unsupported");
    expect(evaluateThinking("open/reasoner", undefined, registry).status).toBe("inherit");
    expect(evaluateThinking("open/reasoner", "inherit", registry).status).toBe("inherit");
    expect(evaluateThinking("open/reasoner", "turbo", registry).status).toBe("invalid");
    const withoutModel = evaluateThinking(undefined, "high", registry);
    expect(withoutModel.status).toBe("unverified");
    expect(withoutModel.reason).toMatch(/without a fixed model/i);
    const unverifiedModel = evaluateThinking("open/reasoner", "low", brokenRegistry());
    expect(unverifiedModel.status).toBe("unverified");
    expect(unverifiedModel.canDispatch).toBe(false);
    const unavailableModel = evaluateThinking("open/missing", "low", registry);
    expect(unavailableModel.status).toBe("unverified");
    expect(unavailableModel.reason).toMatch(/invalid or unavailable/i);
  });

  it("requires explicit confirmation only for unverified warnings and blocks known unsupported combos", () => {
    const registry = makeRegistry([reasoningModel, plainModel]);
    const good = evaluateModelAndThinking("open/reasoner", "high", registry);
    expect(good.blocking).toBe(false);
    expect(good.needsUnverifiedConfirm).toBe(false);
    const unsupported = evaluateModelAndThinking("open/reasoner", "off", registry);
    expect(unsupported.blocking).toBe(true);
    expect(unsupported.needsUnverifiedConfirm).toBe(false);
    expect(unsupported.diagnostics.some((d) => d.code === "thinking-unsupported" && d.field === "thinking")).toBe(true);
    const unavailable = evaluateModelAndThinking("open/missing", "high", registry);
    expect(unavailable.blocking).toBe(true);
    expect(unavailable.diagnostics.some((d) => d.code === "model-unavailable")).toBe(true);
    const unverified = evaluateModelAndThinking("open/reasoner", "high", undefined);
    expect(unverified.blocking).toBe(false);
    expect(unverified.needsUnverifiedConfirm).toBe(true);
    expect(unverified.diagnostics.some((d) => d.code === "model-unverified" && d.severity === "warning")).toBe(true);
    expect(unverified.diagnostics.some((d) => d.code === "thinking-unverified" && d.severity === "warning")).toBe(true);
    const inheritedThinking = evaluateModelAndThinking(undefined, "high", registry);
    expect(inheritedThinking.blocking).toBe(false);
    expect(inheritedThinking.needsUnverifiedConfirm).toBe(true);
    const invalidModel = evaluateModelAndThinking("bad", undefined, registry);
    expect(invalidModel.blocking).toBe(true);
    expect(reviewThinkingAfterModelChange("open/reasoner", "off", registry).blocking).toBe(true);
  });

  it("does not send model requests while evaluating (offline registry)", async () => {
    let networkCalls = 0;
    const registry = {
      find: () => undefined,
      getAll: () => {
        networkCalls += 0;
        return [reasoningModel];
      },
      getAvailable: () => [reasoningModel],
    };
    expect(evaluateModelAndThinking("open/reasoner", "low", registry).blocking).toBe(false);
    expect(networkCalls).toBe(0);
  });
});

function brokenRegistry() {
  return makeRegistry([], { throwGetAvailable: true });
}
