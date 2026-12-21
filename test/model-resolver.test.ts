import { describe, expect, it, vi } from "vitest";
import {
  findAvailableExact,
  modelRefOf,
  readAvailableModels,
  resolveModel,
  splitModelRef,
  type ModelRegistry,
} from "../src/model-resolver.js";

const MODELS = [
  { id: "claude-opus-4-6", name: "Claude Opus 4.6", provider: "anthropic" },
  { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", provider: "anthropic" },
  { id: "claude-haiku-4-5-20251001", name: "Claude Haiku 4.5", provider: "anthropic" },
  { id: "gpt-4o", name: "GPT-4o", provider: "openai" },
  { id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", provider: "google" },
  { id: "team/model", name: "Team Model", provider: "p" },
];

function makeRegistry(models = MODELS, available: typeof MODELS | null = models): ModelRegistry {
  return {
    find(provider: string, modelId: string) {
      return models.find(m => m.provider === provider && m.id === modelId);
    },
    getAll() {
      return models;
    },
    ...(available !== null ? { getAvailable: () => available } : {}),
  };
}

describe("resolveModel", () => {
  describe("exact qualified match (first slash, case-sensitive)", () => {
    it("resolves exact provider/modelId", () => {
      expect(resolveModel("anthropic/claude-opus-4-6", makeRegistry())).toEqual(MODELS[0]);
      expect(resolveModel("openai/gpt-4o", makeRegistry())).toEqual(MODELS[3]);
    });

    it("splits at the first slash so ids may contain slashes", () => {
      expect(resolveModel("p/team/model", makeRegistry())).toEqual(MODELS[5]);
      expect(splitModelRef("p/team/model")).toEqual({ provider: "p", modelId: "team/model" });
    });

    it("does not fuzzy-fallback for a qualified reference", () => {
      const result = resolveModel("anthropic/haiku", makeRegistry());
      expect(typeof result).toBe("string");
      expect(result).toContain("Model not found");
    });

    it("is case-sensitive and exact", () => {
      expect(typeof resolveModel("Anthropic/claude-opus-4-6", makeRegistry())).toBe("string");
      expect(typeof resolveModel("anthropic/Claude-Opus-4-6", makeRegistry())).toBe("string");
    });

    it("distinguishes same model id under another provider", () => {
      const models = [
        { id: "shared", name: "A", provider: "p1" },
        { id: "shared", name: "B", provider: "p2" },
      ];
      expect(resolveModel("p2/shared", makeRegistry(models))).toEqual(models[1]);
      expect(resolveModel("p3/shared", makeRegistry(models))).toEqual(expect.stringContaining("Model not found"));
    });

    it("rejects malformed qualified references", () => {
      expect(typeof resolveModel("/model", makeRegistry())).toBe("string");
      expect(typeof resolveModel("provider/", makeRegistry())).toBe("string");
      expect(typeof resolveModel("pro vider/model", makeRegistry())).toBe("string");
    });
  });

  describe("explicit non-qualified search over available models", () => {
    it("matches exact model id without provider, case-insensitively", () => {
      expect(resolveModel("claude-opus-4-6", makeRegistry())).toEqual(MODELS[0]);
      expect(resolveModel("Claude-Opus-4-6", makeRegistry())).toEqual(MODELS[0]);
      expect(resolveModel("gpt-4o", makeRegistry())).toEqual(MODELS[3]);
    });

    it("matches substring and name", () => {
      expect(resolveModel("haiku", makeRegistry())).toEqual(MODELS[2]);
      expect(resolveModel("sonnet", makeRegistry())).toEqual(MODELS[1]);
      expect(resolveModel("Opus 4.6", makeRegistry())).toEqual(MODELS[0]);
      expect(resolveModel("google pro", makeRegistry())).toEqual(MODELS[4]);
      expect(resolveModel("anthropic opus", makeRegistry())).toEqual(MODELS[0]);
    });

    it("prefers tighter matches", () => {
      const similar = [
        { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", provider: "anthropic" },
        { id: "claude-sonnet-4-5-20241022", name: "Claude Sonnet 4.5", provider: "anthropic" },
      ];
      expect(resolveModel("sonnet", makeRegistry(similar))).toEqual(similar[0]);
      expect(resolveModel("sonnet 4.5", makeRegistry(similar))).toEqual(similar[1]);
    });

    it("returns a concrete available entry whose full ref is locked for later validation", () => {
      const result = resolveModel("haiku", makeRegistry());
      expect(result).toEqual(MODELS[2]);
      expect(result).not.toBeInstanceOf(String);
      expect(modelRefOf(result as typeof MODELS[number])).toBe("anthropic/claude-haiku-4-5-20251001");
    });
  });

  describe("no match and lookup failure", () => {
    it("returns error string listing available models", () => {
      const result = resolveModel("nonexistent-model", makeRegistry());
      expect(typeof result).toBe("string");
      expect(result).toContain('Model not found: "nonexistent-model"');
      expect(result).toContain("Available models:");
      expect(result).toContain("anthropic/claude-opus-4-6");
    });

    it("empty and whitespace-only queries fail loudly", () => {
      for (const query of ["", "   "]) {
        const result = resolveModel(query, makeRegistry());
        expect(typeof result).toBe("string");
        expect(result).toContain("Model not found");
      }
    });

    it("never proves availability from getAll when getAvailable is missing", () => {
      const registry = makeRegistry(MODELS, null);
      const result = resolveModel("anthropic/claude-opus-4-6", registry);
      expect(typeof result).toBe("string");
      expect(result).toContain("getAvailable");
    });

    it("reports a throwing getAvailable without falling back to getAll", () => {
      const registry: ModelRegistry = {
        find: makeRegistry().find,
        getAll: () => MODELS,
        getAvailable: () => { throw new Error("catalog offline"); },
      };
      const result = resolveModel("haiku", registry);
      expect(typeof result).toBe("string");
      expect(result).toContain("catalog offline");
    });

    it("reads availability fresh on every call (same instance revocation)", () => {
      let available = [...MODELS];
      const registry: ModelRegistry = {
        find: makeRegistry().find,
        getAll: () => MODELS,
        getAvailable: () => available,
      };
      expect(resolveModel("anthropic/claude-opus-4-6", registry)).toEqual(MODELS[0]);
      available = MODELS.filter(m => m.id !== "claude-opus-4-6");
      const revoked = resolveModel("anthropic/claude-opus-4-6", registry);
      expect(typeof revoked).toBe("string");
      expect(revoked).toContain("Model not found");
    });
  });

  describe("available filtering", () => {
    it("fuzzy search only over available models", () => {
      const available = [MODELS[2]];
      const result = resolveModel("sonnet", makeRegistry(MODELS, available));
      expect(typeof result).toBe("string");
      expect(result).toContain("Model not found");
      expect(resolveModel("haiku", makeRegistry(MODELS, available))).toEqual(MODELS[2]);
    });

    it("exact match fails when model is in getAll but not available", () => {
      const available = [MODELS[0]];
      const result = resolveModel("anthropic/claude-sonnet-4-6", makeRegistry(MODELS, available));
      expect(typeof result).toBe("string");
      expect(result).toContain("Model not found");
    });

    it("empty available set is not treated as wildcard", () => {
      const result = resolveModel("haiku", makeRegistry(MODELS, []));
      expect(typeof result).toBe("string");
      expect(result).toContain("Model not found");
    });
  });

  describe("helpers", () => {
    it("readAvailableModels distinguishes missing method, throw, and success", () => {
      expect(readAvailableModels(undefined)).toMatchObject({ ok: false });
      expect(readAvailableModels(makeRegistry(MODELS, null))).toMatchObject({ ok: false });
      const throwing: ModelRegistry = { find: vi.fn(), getAll: () => MODELS, getAvailable: () => { throw new Error("boom"); } };
      expect(readAvailableModels(throwing)).toMatchObject({ ok: false, reason: expect.stringContaining("boom") });
      expect(readAvailableModels(makeRegistry(MODELS, MODELS))).toEqual({ ok: true, models: MODELS });
    });

    it("findAvailableExact returns the fresh matching entry", () => {
      const registry = makeRegistry(MODELS, [MODELS[0]]);
      const hit = findAvailableExact("anthropic/claude-opus-4-6", registry);
      expect(hit).toEqual({ ok: true, model: MODELS[0] });
      const miss = findAvailableExact("openai/gpt-4o", registry);
      expect(miss.ok).toBe(false);
    });
  });
});
