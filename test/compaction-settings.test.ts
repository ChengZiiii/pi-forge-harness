/**
 * compaction-settings tests — pure trigger policy, global-only persistence,
 * endpoint hash binding, validation boundaries and the bilingual panel.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let globalDirAgentDir = "";

vi.mock("@earendil-works/pi-ai", async () => ({
  getSupportedThinkingLevels: (model: {
    reasoning?: boolean;
    thinkingLevelMap?: Record<string, string | null>;
  }) => {
    if (!model?.reasoning) return ["off"];
    return ["off", "minimal", "low", "medium", "high", "xhigh", "max"].filter((level) => {
      const mapped = model.thinkingLevelMap?.[level];
      if (mapped === null) return false;
      if (level === "xhigh" || level === "max") return mapped !== undefined;
      return true;
    });
  },
}));

vi.mock("@earendil-works/pi-coding-agent", () => ({
  getAgentDir: vi.fn(() => globalDirAgentDir),
}));

import {
  COMPACTION_TRIGGER_STRATEGIES,
  computePercentReserve,
  credentialFreeOrigin,
  computeSummaryEndpointHash,
  readCompactionSettings,
  readRuntimeCompaction,
  resetCompactionSettings,
  resolveCompactionPolicy,
  resolveSummaryEndpoint,
  resolveSummaryModelTarget,
  saveCompactionSettings,
  shouldTriggerCompaction,
  showCompactionSettingsMenu,
  updateCompactionSettings,
  validateCompactionSettings,
  validateCompactionSettingsAsync,
  type CompactionEndpointInfo,
  type EffectiveCompactionPolicy,
  type ForgeCompactionSettings,
  type HostCompactionSettings,
  type SessionModelInfo,
} from "../src/forge/compaction-settings.js";
import { resetLanguage, setLanguage } from "../src/i18n.js";

// ---- Fixtures ----

interface FixtureModel {
  provider: string;
  id: string;
  name: string;
  api: string;
  baseUrl: string;
  reasoning: boolean;
  thinkingLevelMap?: Record<string, string | null>;
}

const ACME_FAST: FixtureModel = {
  provider: "acme",
  id: "fast",
  name: "Acme Fast",
  api: "openai-completions",
  baseUrl: "https://api.acme.test/v1",
  reasoning: true,
};
const ACME_PLAIN: FixtureModel = {
  provider: "acme",
  id: "plain",
  name: "Acme Plain",
  api: "openai-completions",
  baseUrl: "https://api.acme.test/v1",
  reasoning: false,
};
const ACME_SECRET: FixtureModel = {
  provider: "acme",
  id: "secret",
  name: "Acme Secret Path",
  api: "openai-completions",
  baseUrl: "https://user:secret@api.acme.test/v1/chat?token=abc",
  reasoning: true,
};
const ACME_OVERRIDE: FixtureModel = {
  provider: "acme",
  id: "override",
  name: "Acme Override",
  api: "openai-completions",
  baseUrl: "https://model.override.test/v0",
  reasoning: false,
};
const OTHER_BIG: FixtureModel = {
  provider: "other",
  id: "big",
  name: "Other Big",
  api: "anthropic-messages",
  baseUrl: "https://user:secret@api.other.test/v1/chat?token=xyz",
  reasoning: true,
  thinkingLevelMap: { xhigh: "x", max: null },
};
const OTHER_NOKEY: FixtureModel = {
  provider: "other",
  id: "nokey",
  name: "Other No Key",
  api: "openai-completions",
  baseUrl: "https://api.other.test/v1",
  reasoning: false,
};

function hashOf(model: FixtureModel, baseUrl = model.baseUrl): string {
  return createHash("sha256")
    .update(JSON.stringify([model.provider, model.id, model.api, baseUrl]))
    .digest("hex");
}

function fakeRegistry(
  models: FixtureModel[] = [ACME_FAST, ACME_PLAIN, ACME_SECRET, ACME_OVERRIDE, OTHER_BIG, OTHER_NOKEY],
  overrides: { authBaseUrl?: Record<string, string>; authFail?: Set<string> } = {},
) {
  const getApiKeyAndHeaders = vi.fn(async (model: FixtureModel) => {
    const ref = `${model.provider}/${model.id}`;
    if (overrides.authFail?.has(ref)) return { ok: false, error: "No API key found" };
    const baseUrl = overrides.authBaseUrl?.[ref];
    return baseUrl ? { ok: true, baseUrl } : { ok: true };
  });
  return {
    getAvailable: () => [...models],
    getAll: () => [...models],
    find: (provider: string, id: string) =>
      models.find((model) => model.provider === provider && model.id === id),
    getApiKeyAndHeaders,
  };
}

const SESSION_ACME: SessionModelInfo = {
  provider: "acme",
  id: "chat",
  ref: "acme/chat",
  contextWindow: 262144,
  maxTokens: 16384,
};

function warningCodes(policy: EffectiveCompactionPolicy): string[] {
  return policy.warnings.map((warning) => warning.code);
}

// ---- Pure policy ----

describe("compaction policy thresholds", () => {
  it("uses only two strategies and exact percent formula across 32Ki/128Ki/256Ki/1Mi", () => {
    expect([...COMPACTION_TRIGGER_STRATEGIES]).toEqual(["reserve", "percent"]);
    const windows: Array<[number, number, number]> = [
      [32_768, 3_933, 28_835],
      [131_072, 15_729, 115_343],
      [262_144, 31_458, 230_686],
      [1_048_576, 125_830, 922_746],
    ];
    for (const [windowTokens, reserve, critical] of windows) {
      expect(computePercentReserve(windowTokens, 88)).toBe(reserve);
      for (const settings of [{}, { reuseCache: false }, { keepRecentTokens: 1 }, { strategy: "percent" as const }]) {
        const effective = resolveCompactionPolicy({ windowTokens, settings });
        expect(effective).toMatchObject({ source: "forge", percent: 88, criticalTokens: critical });
        expect(shouldTriggerCompaction(critical, effective)).toBe(false);
        expect(shouldTriggerCompaction(critical + 1, effective)).toBe(true);
      }
      const policy = resolveCompactionPolicy({
        windowTokens,
        host: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 },
        settings: { strategy: "percent", percent: 88 },
      });
      expect(policy.status).toBe("ready");
      expect(policy.strategy).toBe("percent");
      expect(policy.source).toBe("forge");
      expect(policy.reserveTokens).toBe(reserve);
      expect(policy.criticalTokens).toBe(critical);
      expect(shouldTriggerCompaction(critical, policy)).toBe(false);
      expect(shouldTriggerCompaction(critical - 1, policy)).toBe(false);
      expect(shouldTriggerCompaction(critical + 1, policy)).toBe(true);
    }
  });

  it("does not add a 16K floor and defaults percent to 88", () => {
    const policy = resolveCompactionPolicy({
      windowTokens: 32_768,
      host: { enabled: true },
      settings: { strategy: "percent" },
    });
    expect(policy.percent).toBe(88);
    expect(policy.reserveTokens).toBe(3_933);
    expect(policy.reserveTokens).toBeLessThan(16_384);
    expect(policy.criticalTokens).toBe(28_835);
  });

  it("keeps per-session windows independent when different models run concurrently", () => {
    const small = resolveCompactionPolicy({
      windowTokens: 32_768,
      host: { enabled: true },
      settings: { strategy: "percent", percent: 88 },
    });
    const large = resolveCompactionPolicy({
      windowTokens: 262_144,
      host: { enabled: true },
      settings: { strategy: "percent", percent: 88 },
    });
    expect(shouldTriggerCompaction(30_000, small)).toBe(true);
    expect(shouldTriggerCompaction(30_000, large)).toBe(false);
    expect(shouldTriggerCompaction(230_687, large)).toBe(true);
  });

  it("keeps keep-recent independent from the critical point", () => {
    const base = resolveCompactionPolicy({
      windowTokens: 131_072,
      host: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 },
      settings: {},
    });
    const changed = resolveCompactionPolicy({
      windowTokens: 131_072,
      host: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 },
      settings: { keepRecentTokens: 60_000 },
    });
    expect(base.criticalTokens).toBe(115_343);
    expect(changed.criticalTokens).toBe(115_343);
    expect(base.keepRecentTokens).toBe(20_000);
    expect(changed.keepRecentTokens).toBe(60_000);
    expect(changed.hasCompactablePrefix).toBe(true);
  });

  it("inherits host fields individually and overrides only explicit settings", () => {
    const host: HostCompactionSettings = { enabled: true, reserveTokens: 12_000, keepRecentTokens: 9_000 };
    const inherited = resolveCompactionPolicy({ windowTokens: 131_072, host, settings: { strategy: "reserve" } });
    expect(inherited.reserveTokens).toBe(12_000);
    expect(inherited.keepRecentTokens).toBe(9_000);
    expect(inherited.criticalTokens).toBe(119_072);
    expect(inherited.source).toBe("host");

    const reserveOnly = resolveCompactionPolicy({
      windowTokens: 131_072,
      host,
      settings: { reserveTokens: 8_000 },
    });
    expect(reserveOnly.reserveTokens).toBe(8_000);
    expect(reserveOnly.keepRecentTokens).toBe(9_000);
    expect(reserveOnly.source).toBe("forge");

    const keepOnly = resolveCompactionPolicy({
      windowTokens: 131_072,
      host,
      settings: { keepRecentTokens: 5_000 },
    });
    expect(keepOnly.reserveTokens).toBe(15_729);
    expect(keepOnly.keepRecentTokens).toBe(5_000);
    expect(keepOnly.criticalTokens).toBe(115_343);
    expect(keepOnly.source).toBe("forge");

    const defaults = resolveCompactionPolicy({ windowTokens: 131_072, settings: {} });
    expect(defaults.reserveTokens).toBe(15_729);
    expect(defaults.keepRecentTokens).toBe(20_000);
  });

  it("never re-enables auto compaction disabled by the host", () => {
    const policy = resolveCompactionPolicy({
      windowTokens: 262_144,
      host: { enabled: false, reserveTokens: 16_384, keepRecentTokens: 20_000 },
      settings: { strategy: "percent", percent: 88 },
    });
    expect(policy.enabled).toBe(false);
    expect(policy.status).toBe("disabled");
    expect(policy.canAutoTrigger).toBe(false);
    expect(policy.criticalTokens).toBe(230_686);
    expect(shouldTriggerCompaction(999_999, policy)).toBe(false);
  });

  it("falls back to host policy on unknown or invalid window without looping", () => {
    for (const windowTokens of [undefined, null, 0, -1, Number.NaN, 1.5]) {
      const policy = resolveCompactionPolicy({
        windowTokens,
        host: { enabled: true, reserveTokens: 12_000, keepRecentTokens: 9_000 },
        settings: { strategy: "percent", percent: 88 },
      });
      expect(policy.status).toBe("fallback");
      expect(policy.strategy).toBe("reserve");
      expect(policy.source).toBe("host");
      expect(policy.reserveTokens).toBe(12_000);
      expect(policy.keepRecentTokens).toBe(9_000);
      expect(policy.criticalTokens).toBeNull();
      expect(policy.canAutoTrigger).toBe(false);
      expect(shouldTriggerCompaction(10_000_000, policy)).toBe(false);
      expect(warningCodes(policy)).toContain(
        windowTokens === undefined || windowTokens === null ? "unknown_window" : "invalid_window",
      );
    }
  });

  it("restores host policy when explicit reserve exceeds the window, and gives no threshold if host also conflicts", () => {
    const fallback = resolveCompactionPolicy({
      windowTokens: 32_768,
      host: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 10_000 },
      settings: { reserveTokens: 40_000, keepRecentTokens: 1_000 },
    });
    expect(fallback.status).toBe("fallback");
    expect(fallback.reserveTokens).toBe(16_384);
    expect(fallback.keepRecentTokens).toBe(10_000);
    expect(fallback.criticalTokens).toBe(16_384);
    expect(warningCodes(fallback)).toContain("reserve_exceeds_window");
    expect(fallback.fallbackReason).toBe("reserve_exceeds_window");
    expect(shouldTriggerCompaction(16_384, fallback)).toBe(false);
    expect(shouldTriggerCompaction(16_385, fallback)).toBe(true);

    const brokenHost = resolveCompactionPolicy({
      windowTokens: 32_768,
      host: { enabled: true, reserveTokens: 40_000, keepRecentTokens: 20_000 },
      settings: { reserveTokens: 40_000 },
    });
    expect(brokenHost.criticalTokens).toBeNull();
    expect(brokenHost.canAutoTrigger).toBe(false);
    expect(shouldTriggerCompaction(999_999, brokenHost)).toBe(false);
    expect(warningCodes(brokenHost)).toContain("reserve_exceeds_window");
  });

  it("warns on small windows, excessive keep-recent, no prefix and insufficient reserve without changing numbers", () => {
    const noPrefix = resolveCompactionPolicy({
      windowTokens: 32_768,
      host: { enabled: true },
      settings: { reserveTokens: 16_384, keepRecentTokens: 20_000 },
    });
    expect(noPrefix.criticalTokens).toBe(16_384);
    expect(noPrefix.hasCompactablePrefix).toBe(false);
    expect(noPrefix.canAutoTrigger).toBe(false);
    expect(shouldTriggerCompaction(100_000, noPrefix)).toBe(false);
    expect(warningCodes(noPrefix)).toEqual(
      expect.arrayContaining(["no_compactable_prefix", "small_window"]),
    );

    const hugeKeep = resolveCompactionPolicy({
      windowTokens: 32_768,
      host: { enabled: true },
      settings: { reserveTokens: 8_000, keepRecentTokens: 40_000 },
    });
    expect(warningCodes(hugeKeep)).toContain("keep_recent_too_large");

    const tinyReserve = resolveCompactionPolicy({
      windowTokens: 32_768,
      host: { enabled: true },
      settings: { strategy: "percent", percent: 99, keepRecentTokens: 1_000 },
    });
    expect(tinyReserve.reserveTokens).toBe(328);
    expect(warningCodes(tinyReserve)).toContain("reserve_insufficient");

    const zeroReserve = resolveCompactionPolicy({
      windowTokens: 32_768,
      host: { enabled: true },
      settings: { reserveTokens: 0, keepRecentTokens: 1_000 },
    });
    expect(zeroReserve.criticalTokens).toBe(32_768);
    expect(warningCodes(zeroReserve)).toContain("reserve_insufficient");

    const outputReserve = resolveCompactionPolicy({
      windowTokens: 262_144,
      host: { enabled: true },
      settings: { reserveTokens: 4_096 },
      maxOutputTokens: 8_000,
    });
    expect(warningCodes(outputReserve)).toContain("reserve_insufficient");
  });

  it("defensively falls back to host policy for invalid explicit fields", () => {
    const cases: Array<[Partial<ForgeCompactionSettings>, string]> = [
      [{ strategy: "hybrid" as never }, "invalid_strategy"],
      [{ strategy: "percent", percent: 100 }, "invalid_percent"],
      [{ reserveTokens: -1 }, "invalid_reserve"],
      [{ keepRecentTokens: 1.5 }, "invalid_keep_recent"],
    ];
    for (const [settings, code] of cases) {
      const policy = resolveCompactionPolicy({
        windowTokens: 131_072,
        host: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 },
        settings,
      });
      expect(policy.status).toBe("fallback");
      expect(policy.source).toBe("host");
      expect(policy.strategy).toBe("reserve");
      expect(policy.reserveTokens).toBe(16_384);
      expect(warningCodes(policy)).toContain(code);
    }
  });
});

describe("summary target resolution", () => {
  const hash = hashOf(ACME_FAST);

  it("follow mode defaults to best-effort cache reuse and ignores thinking", () => {
    expect(resolveSummaryModelTarget({})).toEqual({
      status: "follow",
      reuseCache: true,
      thinking: null,
    });
    const off = resolveSummaryModelTarget({ settings: { reuseCache: false } });
    expect(off).toMatchObject({ status: "follow", reuseCache: false, cacheReuseReason: "disabled" });
  });

  it("independent models never reuse session cache and require an endpoint hash", () => {
    const sameProvider = resolveSummaryModelTarget({
      settings: { summaryModel: "acme/fast", summaryEndpointHash: hash, thinking: "high" },
      sessionModel: { provider: "acme" },
    });
    expect(sameProvider).toMatchObject({
      status: "independent",
      modelRef: "acme/fast",
      endpointHash: hash,
      thinking: "high",
      reuseCache: false,
      cacheReuseReason: "independent_model",
      crossProvider: false,
      consentRequired: false,
      consentSatisfied: true,
      blocked: false,
    });

    const missing = resolveSummaryModelTarget({
      settings: { summaryModel: "acme/fast" },
      sessionModel: { provider: "acme" },
    });
    expect(missing).toMatchObject({
      status: "independent",
      blocked: true,
      blockReason: "summary_endpoint_hash_missing",
    });
  });

  it("binds cross-provider consent to provider, modelRef and endpoint hash", () => {
    const cross = resolveSummaryModelTarget({
      settings: { summaryModel: "other/big", summaryEndpointHash: hash },
      sessionModel: { ref: "acme/chat" },
    });
    expect(cross).toMatchObject({
      status: "independent",
      crossProvider: true,
      consentRequired: true,
      consentSatisfied: false,
      blocked: true,
      blockReason: "cross_provider_consent_required",
    });

    const consented = resolveSummaryModelTarget({
      settings: {
        summaryModel: "other/big",
        summaryEndpointHash: hash,
        crossProviderConsent: { provider: "other", modelRef: "other/big", endpointHash: hash },
      },
      sessionModel: { provider: "acme" },
    });
    expect(consented).toMatchObject({ consentSatisfied: true, blocked: false });

    const staleHash = resolveSummaryModelTarget({
      settings: {
        summaryModel: "other/big",
        summaryEndpointHash: hash,
        crossProviderConsent: {
          provider: "other",
          modelRef: "other/big",
          endpointHash: "0".repeat(64),
        },
      },
      sessionModel: { provider: "acme" },
    });
    expect(staleHash).toMatchObject({ blocked: true, blockReason: "cross_provider_consent_required" });
  });

  it("rejects invalid refs and thinking values", () => {
    expect(resolveSummaryModelTarget({ settings: { summaryModel: "bad" } }).status).toBe("invalid");
    expect(
      resolveSummaryModelTarget({
        settings: { summaryModel: "acme/fast", summaryEndpointHash: hash, thinking: "ultra" as never },
      }).status,
    ).toBe("invalid");
    expect(
      resolveSummaryModelTarget({
        settings: { summaryModel: "acme/fast", summaryEndpointHash: hash, thinking: "none" as never },
      }),
    ).toMatchObject({ status: "independent", thinking: "off" });
  });
});

// ---- Persistence and validation ----

describe("compaction settings persistence and validation", () => {
  let projectDir: string;
  let originalAgentDirEnv: string | undefined;

  const globalCanonical = () => join(globalDirAgentDir, "forgeharness.json");
  const projectCanonical = () => join(projectDir, ".pi", "forgeharness.json");

  beforeEach(() => {
    globalDirAgentDir = mkdtempSync(join(tmpdir(), "pi-compact-global-"));
    projectDir = mkdtempSync(join(tmpdir(), "pi-compact-project-"));
    originalAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = globalDirAgentDir;
    resetLanguage();
  });

  afterEach(() => {
    resetLanguage();
    if (originalAgentDirEnv == null) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDirEnv;
    vi.clearAllMocks();
    rmSync(globalDirAgentDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  });

  it("merges concurrent edits, rejects collisions and leaves offline targets alone", async () => {
    const write = (percent: number, keepRecentTokens: number) => writeFileSync(globalCanonical(), JSON.stringify({ compaction: { percent, keepRecentTokens, extra: true } }));
    write(76, 20);
    const first = updateCompactionSettings({ percent: 80 });
    write(76, 30);
    expect((await first).persisted).toBe(true);
    expect(JSON.parse(readFileSync(globalCanonical(), "utf8")).compaction).toEqual({ percent: 80, keepRecentTokens: 30, extra: true });
    const second = updateCompactionSettings({ percent: 81 });
    write(88, 30);
    expect((await second).persisted).toBe(false);
    expect(readCompactionSettings().percent).toBe(88);
    writeFileSync(globalCanonical(), JSON.stringify({ compaction: { summaryModel: "missing/offline" } }));
    expect((await updateCompactionSettings({ percent: 82 })).persisted).toBe(true);
    expect(readCompactionSettings()).toMatchObject({ percent: 82, summaryModel: "missing/offline" });
  });

  it("reads and saves compaction settings in a file larger than 1 MiB", async () => {
    const padding = "x".repeat(1_048_576);
    writeFileSync(globalCanonical(), JSON.stringify({ padding, compaction: { percent: 75 } }));
    expect(readCompactionSettings().percent).toBe(75);
    expect((await updateCompactionSettings({ percent: 80 })).persisted).toBe(true);
    expect(JSON.parse(readFileSync(globalCanonical(), "utf8"))).toMatchObject({ padding, compaction: { percent: 80 } });
  });

  it("reloads trigger precedence and diagnoses invalid overrides without writing", () => {
    for (const [compaction, criticalTokens, status] of [
      [{ percent: 75 }, 75000, "ready"], [{ reserveTokens: 0, percent: 75 }, 100000, "ready"],
      [{ strategy: "percent", reserveTokens: 0, percent: 75 }, 75000, "ready"],
      [{ strategy: "reserve" }, 90000, "ready"], [{ percent: 100 }, 90000, "fallback"],
      [{ strategy: "invalid" }, 90000, "fallback"], [{}, 88000, "ready"], [undefined, 88000, "ready"],
    ] as const) {
      const data = JSON.stringify({ compaction });
      writeFileSync(globalCanonical(), data);
      expect(resolveCompactionPolicy({ windowTokens: 100000, host: { reserveTokens: 10000 }, settings: readRuntimeCompaction() }))
        .toMatchObject({ criticalTokens, status });
      expect(readFileSync(globalCanonical(), "utf8")).toBe(data);
    }
  });

  it("reads defaults from missing/corrupt/invalid files without repairing them", () => {
    expect(readCompactionSettings()).toEqual({});
    const broken = "{broken";
    writeFileSync(globalCanonical(), broken);
    expect(readCompactionSettings()).toEqual({});
    expect(readFileSync(globalCanonical(), "utf8")).toBe(broken);

    const invalid = JSON.stringify({
      compaction: {
        strategy: "hybrid",
        reserveTokens: -1,
        percent: 100,
        keepRecentTokens: 1.5,
        summaryModel: "bad",
        summaryEndpointHash: "x",
        thinking: "high",
        reuseCache: "yes",
        crossProviderConsent: { provider: "p", modelRef: "q/r" },
        unknownField: { keep: true },
      },
    });
    writeFileSync(globalCanonical(), invalid);
    expect(readCompactionSettings()).toEqual({});
    expect(readFileSync(globalCanonical(), "utf8")).toBe(invalid);

    writeFileSync(globalCanonical(), JSON.stringify([]));
    expect(readCompactionSettings()).toEqual({});

    const workerAgentDir = mkdtempSync(join(tmpdir(), "pi-compact-worker-"));
    try {
      writeFileSync(
        join(workerAgentDir, "forgeharness.json"),
        JSON.stringify({ compaction: { reserveTokens: 12345 } }),
      );
      expect(readCompactionSettings(workerAgentDir)).toEqual({ reserveTokens: 12345 });
    } finally {
      rmSync(workerAgentDir, { recursive: true, force: true });
    }
  });

  it("saves only to global forgeharness.json, preserves unknown fields, and ignores project files", async () => {
    writeFileSync(
      globalCanonical(),
      JSON.stringify({ maxConcurrent: 8, weirdField: { a: 1 } }),
    );
    mkdirSync(join(projectDir, ".pi"), { recursive: true });
    writeFileSync(projectCanonical(), JSON.stringify({ compaction: { strategy: "percent", percent: 10 } }));
    const projectBefore = readFileSync(projectCanonical());
    const registry = fakeRegistry();

    const result = await saveCompactionSettings(
      { strategy: "percent", percent: 88, keepRecentTokens: 15_000, reuseCache: false },
      { modelRegistry: registry, sessionModel: SESSION_ACME, host: { enabled: true } },
    );
    expect(result.ok).toBe(true);
    expect(result.persisted).toBe(true);
    expect(readCompactionSettings()).toEqual({
      strategy: "percent",
      percent: 88,
      keepRecentTokens: 15_000,
      reuseCache: false,
    });
    const written = JSON.parse(readFileSync(globalCanonical(), "utf8"));
    expect(written.maxConcurrent).toBe(8);
    expect(written.weirdField).toEqual({ a: 1 });
    expect(written.compaction).toEqual({
      strategy: "percent",
      percent: 88,
      keepRecentTokens: 15_000,
      reuseCache: false,
    });
    expect(readFileSync(projectCanonical()).equals(projectBefore)).toBe(true);
  });

  it("supports only two strategies and rejects numeric/type boundary violations without writing", async () => {
    const registry = fakeRegistry();
    const initial = JSON.stringify({ keep: true, compaction: { reserveTokens: 16_384 } });
    writeFileSync(globalCanonical(), initial);

    const invalidCases: Array<[Record<string, unknown>, string]> = [
      [{ strategy: "hybrid" }, "invalid_strategy"],
      [{ percent: 0 }, "invalid_percent"],
      [{ percent: 100 }, "invalid_percent"],
      [{ percent: 50.5 }, "invalid_percent"],
      [{ reserveTokens: -1 }, "invalid_reserve_tokens"],
      [{ reserveTokens: 1.5 }, "invalid_reserve_tokens"],
      [{ reserveTokens: Number.MAX_SAFE_INTEGER + 1 }, "invalid_reserve_tokens"],
      [{ keepRecentTokens: -1 }, "invalid_keep_recent_tokens"],
      [{ keepRecentTokens: 1.5 }, "invalid_keep_recent_tokens"],
      [{ reuseCache: "yes" }, "invalid_reuse_cache"],
      [{ strategy: 3 }, "invalid_strategy"],
    ];
    for (const [patch, code] of invalidCases) {
      const result = await updateCompactionSettings(patch, { modelRegistry: registry, sessionModel: SESSION_ACME });
      expect(result.ok).toBe(false);
      expect(result.persisted).toBe(false);
      expect(result.diagnostics.some((diagnostic) => diagnostic.code === code)).toBe(true);
      expect(readFileSync(globalCanonical(), "utf8")).toBe(initial);
    }

    for (const patch of [
      { strategy: "reserve" as const },
      { strategy: "percent" as const, percent: 1 },
      { strategy: "percent" as const, percent: 99 },
      { reserveTokens: 0, keepRecentTokens: 0 },
    ]) {
      const check = validateCompactionSettings(patch, { sessionModel: SESSION_ACME });
      expect(check.ok).toBe(true);
    }
  });

  it("resets individual fields and all fields to inheritance while preserving unrelated settings", async () => {
    writeFileSync(globalCanonical(), JSON.stringify({ maxConcurrent: 8 }));
    const registry = fakeRegistry();
    await updateCompactionSettings(
      { reserveTokens: 9_000, keepRecentTokens: 12_000 },
      { modelRegistry: registry, sessionModel: SESSION_ACME },
    );
    const removed = await updateCompactionSettings(
      { reserveTokens: undefined },
      { modelRegistry: registry, sessionModel: SESSION_ACME },
    );
    expect(removed.persisted).toBe(true);
    expect(readCompactionSettings()).toEqual({ keepRecentTokens: 12_000 });

    expect(resetCompactionSettings("keepRecentTokens")).toBe(true);
    expect(readCompactionSettings()).toEqual({});
    const raw = JSON.parse(readFileSync(globalCanonical(), "utf8"));
    expect(raw).toEqual({ maxConcurrent: 8 });

    await updateCompactionSettings(
      { strategy: "percent", percent: 70, keepRecentTokens: 9_000 },
      { modelRegistry: registry, sessionModel: SESSION_ACME },
    );
    expect(resetCompactionSettings()).toBe(true);
    expect(readCompactionSettings()).toEqual({});
    expect(JSON.parse(readFileSync(globalCanonical(), "utf8"))).toEqual({ maxConcurrent: 8 });
  });

  it("stores endpoint hash for independent models and resolves it child-to-auth", async () => {
    const registry = fakeRegistry([ACME_FAST, ACME_PLAIN, ACME_SECRET, ACME_OVERRIDE]);
    const result = await saveCompactionSettings(
      { summaryModel: "acme/fast", summaryEndpointHash: "f".repeat(64), thinking: "high" },
      { modelRegistry: registry, sessionModel: SESSION_ACME },
    );
    expect(result.ok).toBe(true);
    expect(result.persisted).toBe(true);
    expect(result.endpoint).toMatchObject({
      modelRef: "acme/fast",
      provider: "acme",
      modelId: "fast",
      api: "openai-completions",
      origin: "https://api.acme.test",
      hash: hashOf(ACME_FAST),
    });
    const stored = readCompactionSettings();
    expect(stored.summaryEndpointHash).toBe(hashOf(ACME_FAST));
    expect(stored.summaryEndpointHash).not.toBe("f".repeat(64));
    expect(stored).toMatchObject({ summaryModel: "acme/fast", thinking: "high" });
    const target = resolveSummaryModelTarget({ settings: stored, sessionModel: SESSION_ACME });
    expect(target).toMatchObject({
      status: "independent",
      endpointHash: hashOf(ACME_FAST),
      blocked: false,
      reuseCache: false,
    });
  });

  it("hashes auth.baseUrl over model.baseUrl and previews only credential-free origin", async () => {
    const authBase = "https://auth.override.test:8443/secret/path?key=1";
    const registry = fakeRegistry([ACME_OVERRIDE], { authBaseUrl: { "acme/override": authBase } });
    const resolved = await resolveSummaryEndpoint("acme/override", registry);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.endpoint.hash).toBe(hashOf(ACME_OVERRIDE, authBase));
    expect(resolved.endpoint.hash).not.toBe(hashOf(ACME_OVERRIDE));
    expect(resolved.endpoint.origin).toBe("https://auth.override.test:8443");
    expect(resolved.endpoint.origin).not.toContain("secret");
    expect(resolved.endpoint.origin).not.toContain("key=1");

    expect(credentialFreeOrigin("https://user:pass@api.example.com/v1/chat?token=abc")).toBe(
      "https://api.example.com",
    );
    expect(credentialFreeOrigin("not a url")).toBe("invalid-endpoint");
    expect(computeSummaryEndpointHash({
      provider: "acme",
      id: "fast",
      api: "openai-completions",
      baseUrl: "https://api.acme.test/v1",
    })).toBe(hashOf(ACME_FAST));
  });

  it("requires bound consent for cross-provider targets and re-prompts when the endpoint changes", async () => {
    const registry = fakeRegistry();
    const expectedHash = hashOf(OTHER_BIG);
    const ask = await updateCompactionSettings(
      { summaryModel: "other/big", thinking: undefined, crossProviderConsent: undefined },
      { modelRegistry: registry, sessionModel: SESSION_ACME },
    );
    expect(ask.ok).toBe(false);
    expect(ask.persisted).toBe(false);
    expect(ask.requiresConsent).toEqual({
      provider: "other",
      modelRef: "other/big",
      endpointHash: expectedHash,
    });
    expect(ask.endpoint?.origin).toBe("https://api.other.test");
    expect(ask.diagnostics.some((diagnostic) => diagnostic.code === "cross_provider_consent_required")).toBe(true);
    expect(existsSync(globalCanonical())).toBe(false);

    const consented = await updateCompactionSettings(
      { summaryModel: "other/big", crossProviderConsent: ask.requiresConsent, thinking: undefined },
      { modelRegistry: registry, sessionModel: SESSION_ACME },
    );
    expect(consented.ok).toBe(true);
    expect(consented.persisted).toBe(true);
    const stored = readCompactionSettings();
    expect(stored.summaryEndpointHash).toBe(expectedHash);
    expect(stored.crossProviderConsent).toEqual({
      provider: "other",
      modelRef: "other/big",
      endpointHash: expectedHash,
    });
    expect(
      resolveSummaryModelTarget({ settings: stored, sessionModel: SESSION_ACME }),
    ).toMatchObject({ status: "independent", crossProvider: true, consentSatisfied: true, blocked: false });

    // Auth base URL changes: stored consent is bound to the old endpoint hash.
    const changedRegistry = fakeRegistry(undefined, {
      authBaseUrl: { "other/big": "https://new.other.test/v2" },
    });
    const changed = await updateCompactionSettings(
      { percent: 50 },
      { modelRegistry: changedRegistry, sessionModel: SESSION_ACME },
    );
    expect(changed.ok).toBe(true);
    expect(changed.persisted).toBe(true);
    expect(readCompactionSettings().percent).toBe(50);
    expect(readCompactionSettings().summaryEndpointHash).toBe(expectedHash);
  });

  it("rejects unavailable models, auth failures, unsupported thinking and unresolved endpoints", async () => {
    const registry = fakeRegistry([ACME_FAST, ACME_PLAIN, OTHER_NOKEY], {
      authFail: new Set(["other/nokey"]),
    });
    const unavailable = await updateCompactionSettings(
      { summaryModel: "other/missing" },
      { modelRegistry: registry, sessionModel: SESSION_ACME },
    );
    expect(unavailable.ok).toBe(false);
    expect(unavailable.persisted).toBe(false);
    expect(unavailable.diagnostics.some((diagnostic) => diagnostic.code === "summary_model_unavailable")).toBe(true);
    expect(existsSync(globalCanonical())).toBe(false);

    const noKey = await updateCompactionSettings(
      { summaryModel: "other/nokey" },
      { modelRegistry: registry, sessionModel: SESSION_ACME },
    );
    expect(noKey.ok).toBe(false);
    expect(noKey.persisted).toBe(false);
    expect(noKey.diagnostics.some((diagnostic) => diagnostic.code === "summary_endpoint_unavailable")).toBe(true);
    expect(existsSync(globalCanonical())).toBe(false);

    const unsupported = await updateCompactionSettings(
      { summaryModel: "acme/plain", thinking: "high" },
      { modelRegistry: registry, sessionModel: SESSION_ACME },
    );
    expect(unsupported.ok).toBe(false);
    expect(unsupported.diagnostics.some((diagnostic) => diagnostic.code === "unsupported_thinking")).toBe(true);
    expect(existsSync(globalCanonical())).toBe(false);

    const noneAlias = await updateCompactionSettings(
      { summaryModel: "acme/plain", thinking: "none" as never },
      { modelRegistry: registry, sessionModel: SESSION_ACME },
    );
    expect(noneAlias.ok).toBe(true);
    expect(readCompactionSettings().thinking).toBe("off");

    const syncMissing = validateCompactionSettings(
      { summaryModel: "acme/fast", summaryEndpointHash: "a".repeat(64) },
      { modelRegistry: registry, sessionModel: SESSION_ACME },
    );
    expect(syncMissing.ok).toBe(false);
    expect(syncMissing.diagnostics.some((diagnostic) => diagnostic.code === "summary_endpoint_unresolved")).toBe(true);

    const asyncNoRegistry = await validateCompactionSettingsAsync(
      { summaryModel: "acme/fast" },
      { sessionModel: SESSION_ACME },
    );
    expect(asyncNoRegistry.ok).toBe(false);
    expect(asyncNoRegistry.diagnostics.some((diagnostic) => diagnostic.code === "summary_endpoint_unavailable")).toBe(true);

    const followInactive = validateCompactionSettings(
      { thinking: "high", reuseCache: true },
      { sessionModel: SESSION_ACME },
    );
    expect(followInactive.ok).toBe(true);
    expect(followInactive.settings.thinking).toBeUndefined();
    expect(followInactive.diagnostics.some((diagnostic) => diagnostic.code === "thinking_inactive")).toBe(true);
  });

  it("fails closed when the global file is corrupt (no write, no settings change)", async () => {
    writeFileSync(globalCanonical(), "{broken");
    const before = readFileSync(globalCanonical());
    const result = await saveCompactionSettings(
      { strategy: "percent", percent: 88 },
      { modelRegistry: fakeRegistry(), sessionModel: SESSION_ACME },
    );
    expect(result.ok).toBe(false);
    expect(result.persisted).toBe(false);
    expect(result.diagnostics.some((diagnostic) => diagnostic.code === "persistence_failed")).toBe(true);
    expect(readCompactionSettings()).toEqual({});
    expect(readFileSync(globalCanonical()).equals(before)).toBe(true);
  });

  // ---- Bilingual panel ----

  function fakeMenuCtx() {
    const selectQueue: Array<string | ((title: string, options: string[]) => string | undefined)> = [];
    const inputQueue: Array<string | undefined> = [];
    const confirmQueue: boolean[] = [];
    const select = vi.fn(async (title: string, options: string[]) => {
      const next = selectQueue.shift();
      if (typeof next === "function") return next(title, options);
      return next;
    });
    const input = vi.fn(async () => inputQueue.shift());
    const confirm = vi.fn(async () => confirmQueue.shift() ?? false);
    const notify = vi.fn();
    return {
      ctx: { ui: { select, input, confirm, notify } },
      select,
      input,
      confirm,
      notify,
      selectQueue,
      inputQueue,
      confirmQueue,
    };
  }

  const pickStarting = (prefix: string) => (_title: string, options: string[]) =>
    options.find((option) => option.startsWith(prefix));
  const pickContaining = (needle: string) => (_title: string, options: string[]) =>
    options.find((option) => option.includes(needle));

  it("shows host auto-compaction state and effective preview in English and Chinese, and cancel writes nothing", async () => {
    const registry = fakeRegistry();
    const env = {
      modelRegistry: registry,
      getSessionModel: () => SESSION_ACME,
      getHostSettings: () => ({ enabled: false, reserveTokens: 16_384, keepRecentTokens: 20_000 }),
      getWindowTokens: () => 262_144,
    };

    setLanguage("en");
    const en = fakeMenuCtx();
    en.selectQueue.push(undefined);
    await showCompactionSettingsMenu(en.ctx as never, env);
    expect(en.select).toHaveBeenCalledTimes(1);
    const [enTitle, enOptions] = en.select.mock.calls[0] as [string, string[]];
    expect(enTitle).toContain("Auto compaction: disabled");
    expect(enTitle).toContain("Effective window 256 Ki · at 88% reserve 31,458 · critical 230,686 Tokens");
    expect(enOptions.some((option) => option.startsWith("Trigger strategy (current: Percent)"))).toBe(true);
    expect(enOptions.some((option) => option.startsWith("Trigger percent (current: 88% · default)"))).toBe(true);
    expect(enOptions.some((option) => option.startsWith("Keep recent context (current: 20,000 Tokens · inherited from host)"))).toBe(true);
    expect(enOptions.some((option) => option.startsWith("Compaction model (current: Follow current model)"))).toBe(true);
    expect(enOptions.some((option) => option.startsWith("Reuse context cache (current: Pi default)"))).toBe(true);
    expect(enOptions.some((option) => option.startsWith("Reserve context"))).toBe(false);
    expect(enOptions.some((option) => option.startsWith("Thinking level"))).toBe(false);
    expect(existsSync(globalCanonical())).toBe(false);

    setLanguage("zh");
    const zh = fakeMenuCtx();
    zh.selectQueue.push(undefined);
    await showCompactionSettingsMenu(zh.ctx as never, env);
    const [zhTitle, zhOptions] = zh.select.mock.calls[0] as [string, string[]];
    expect(zhTitle).toContain("自动压缩：关闭");
    expect(zhTitle).toContain("有效窗口 256 Ki · 88% 时预留 31,458 · 临界 230,686 Tokens");
    expect(zhOptions.some((option) => option.startsWith("触发策略（当前：百分比）"))).toBe(true);
    expect(zhOptions.some((option) => option.startsWith("触发比例（当前：88% · 初值）"))).toBe(true);
    expect(zhOptions.some((option) => option.startsWith("保留近期上下文（当前：20,000 Tokens · 继承宿主）"))).toBe(true);
    expect(zhOptions.some((option) => option.startsWith("压缩模型（当前：跟随当前模型）"))).toBe(true);
    expect(zhOptions.some((option) => option.startsWith("复用上下文缓存（当前：Pi 默认）"))).toBe(true);
    expect(zhOptions.some((option) => option.startsWith("预留上下文"))).toBe(false);
    expect(zhOptions.some((option) => option.startsWith("思考档位"))).toBe(false);
    expect(existsSync(globalCanonical())).toBe(false);
  });

  it("reports a claimed summary provider and the actual host threshold", async () => {
    setLanguage("en");
    const h = fakeMenuCtx();
    h.selectQueue.push(undefined);
    await showCompactionSettingsMenu(h.ctx as never, {
      hasSummaryOwner: () => true,
      getHostSettings: () => ({ enabled: true, reserveTokens: 16_384 }),
      getWindowTokens: () => 262_144,
    });
    const [title] = h.select.mock.calls[0] as [string, string[]];
    expect(title).toContain("Another extension claimed summaries. Pi controls the trigger");
    expect(title).toContain("critical 245,760 Tokens");
    expect(title).not.toContain("critical 230,686 Tokens");
    expect(existsSync(globalCanonical())).toBe(false);
  });

  it("shows only the selected percent trigger item and its preview", async () => {
    const registry = fakeRegistry();
    await saveCompactionSettings(
      { strategy: "percent", percent: 88 },
      { modelRegistry: registry, sessionModel: SESSION_ACME },
    );
    const h = fakeMenuCtx();
    h.selectQueue.push(undefined);
    await showCompactionSettingsMenu(h.ctx as never, {
      modelRegistry: registry,
      getSessionModel: () => SESSION_ACME,
      getHostSettings: () => ({ enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 }),
      getWindowTokens: () => 262_144,
    });
    const [title, options] = h.select.mock.calls[0] as [string, string[]];
    expect(title).toContain("Effective window 256 Ki · at 88% reserve 31,458 · critical 230,686 Tokens");
    expect(options.some((option) => option.startsWith("Trigger percent (current: 88%)"))).toBe(true);
    expect(options.some((option) => option.startsWith("Reserve context ("))).toBe(false);
  });

  it("shows independent model endpoint origin only, hides credentials/path, and swaps inactive options", async () => {
    const registry = fakeRegistry([ACME_SECRET, OTHER_BIG]);
    const saved = await saveCompactionSettings(
      { summaryModel: "acme/secret" },
      { modelRegistry: registry, sessionModel: SESSION_ACME },
    );
    expect(saved.ok).toBe(true);

    const h = fakeMenuCtx();
    h.selectQueue.push(undefined);
    await showCompactionSettingsMenu(h.ctx as never, {
      modelRegistry: registry,
      getSessionModel: () => SESSION_ACME,
      getHostSettings: () => ({ enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 }),
      getWindowTokens: () => 262_144,
    });
    const [title, options] = h.select.mock.calls[0] as [string, string[]];
    expect(title).toContain("Compaction target endpoint origin: https://api.acme.test");
    expect(title).not.toContain("secret");
    expect(title).not.toContain("/v1/chat");
    expect(title).not.toContain("token=abc");
    expect(options.some((option) => option.startsWith("Compaction model (current: acme/secret)"))).toBe(true);
    expect(options.some((option) => option.startsWith("Thinking level (current: model default)"))).toBe(true);
    expect(options.some((option) => option.startsWith("Reuse context cache"))).toBe(false);
  });

  it("declining cross-provider consent cancels without writing and shows only origin in the preview", async () => {
    const registry = fakeRegistry([ACME_FAST, OTHER_BIG]);
    const h = fakeMenuCtx();
    h.selectQueue.push(
      pickStarting("Compaction model (current: Follow current model)"),
      pickContaining("other/big"),
    );
    h.confirmQueue.push(false);
    h.selectQueue.push(undefined);
    await showCompactionSettingsMenu(h.ctx as never, {
      modelRegistry: registry,
      getSessionModel: () => SESSION_ACME,
      getHostSettings: () => ({ enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 }),
      getWindowTokens: () => 262_144,
    });
    expect(h.confirm).toHaveBeenCalledTimes(1);
    const [confirmTitle, confirmBody] = h.confirm.mock.calls[0] as [string, string];
    expect(confirmTitle).toContain('provider "other"');
    expect(confirmBody).toContain("https://api.other.test");
    expect(confirmBody).not.toContain("secret");
    expect(confirmBody).not.toContain("/v1/chat");
    expect(h.notify).toHaveBeenCalledWith("Not saved: cross-provider summarization was not approved.", "info");
    expect(existsSync(globalCanonical())).toBe(false);
    expect(readCompactionSettings()).toEqual({});
  });

  it("approving cross-provider consent writes the endpoint hash and bound consent", async () => {
    const registry = fakeRegistry([ACME_FAST, OTHER_BIG]);
    const h = fakeMenuCtx();
    h.selectQueue.push(
      pickStarting("Compaction model (current: Follow current model)"),
      pickContaining("other/big"),
    );
    h.confirmQueue.push(true);
    h.selectQueue.push(undefined);
    await showCompactionSettingsMenu(h.ctx as never, {
      modelRegistry: registry,
      getSessionModel: () => SESSION_ACME,
      getHostSettings: () => ({ enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 }),
      getWindowTokens: () => 262_144,
    });
    expect(h.confirm).toHaveBeenCalledTimes(1);
    const stored = readCompactionSettings();
    const expectedHash = hashOf(OTHER_BIG);
    expect(stored.summaryModel).toBe("other/big");
    expect(stored.summaryEndpointHash).toBe(expectedHash);
    expect(stored.crossProviderConsent).toEqual({
      provider: "other",
      modelRef: "other/big",
      endpointHash: expectedHash,
    });
    expect(h.notify.mock.calls.some(([message]) => String(message).includes("https://api.other.test"))).toBe(true);
    expect(h.notify.mock.calls.some(([message]) => String(message).includes("secret"))).toBe(false);
  });

  it("rejects an out-of-range percent entry without writing", async () => {
    const registry = fakeRegistry();
    await saveCompactionSettings(
      { strategy: "percent", percent: 88 },
      { modelRegistry: registry, sessionModel: SESSION_ACME },
    );
    const before = readFileSync(globalCanonical());
    const h = fakeMenuCtx();
    h.selectQueue.push(pickStarting("Trigger percent (current: 88%"));
    h.inputQueue.push("100");
    h.selectQueue.push(undefined);
    await showCompactionSettingsMenu(h.ctx as never, {
      modelRegistry: registry,
      getSessionModel: () => SESSION_ACME,
      getHostSettings: () => ({ enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 }),
      getWindowTokens: () => 262_144,
    });
    expect(h.input).toHaveBeenCalledTimes(1);
    expect(h.notify).toHaveBeenCalledWith(
      "Trigger percent must be an integer from 1 to 99.",
      "warning",
    );
    expect(readFileSync(globalCanonical()).equals(before)).toBe(true);
  });
});
