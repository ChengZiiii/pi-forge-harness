// Probe: host Pi 1.10.0 compaction contracts used by compaction-policy/settings.
// Offline only: in-memory SettingsManager, no files or model calls.
import { createHash } from "node:crypto";
import { DEFAULT_COMPACTION_SETTINGS, SettingsManager, shouldCompact } from "@earendil-works/pi-coding-agent";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";

const out = {};
out.defaults = { ...DEFAULT_COMPACTION_SETTINGS };
out.strictBoundary = {
  critical: 128_000 - 16_384,
  equal: shouldCompact(128_000 - 16_384, 128_000, { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 }),
  aboveByOne: shouldCompact(128_000 - 16_384 + 1, 128_000, { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 }),
  disabled: shouldCompact(200_000, 128_000, { enabled: false, reserveTokens: 16_384, keepRecentTokens: 20_000 }),
};
{
  const base = "https://user:secret@api.example.com/v1/chat?token=abc";
  const url = new URL(base);
  const hash = createHash("sha256")
    .update(JSON.stringify(["p", "m", "openai-completions", base]))
    .digest("hex");
  out.endpoint = {
    sampleOrigin: url.origin,
    sampleOriginHasCredential: url.origin.includes("secret") || url.origin.includes("api.example.com/v1"),
    sampleHashLength: hash.length,
  };
}
out.windows = [32_768, 131_072, 262_144, 1_048_576].map((w) => {
  const reserve = Math.ceil((w * (100 - 88)) / 100);
  return { window: w, percent: 88, reserve, critical: w - reserve };
});
const sm = SettingsManager.inMemory({
  compaction: {
    enabled: false,
    reserveTokens: 12_000,
    modelOverrides: { "p/m": { reserveTokens: 8_000, keepRecentTokens: 9_000 } },
  },
});
out.settings = {
  defaultEnabled: sm.getCompactionEnabled(),
  plain: sm.getCompactionSettings({ provider: "a", id: "b" }),
  overridden: sm.getCompactionSettings({ provider: "p", id: "m" }),
};
out.thinking = {
  nonReasoning: getSupportedThinkingLevels({ reasoning: false }),
  reasoning: getSupportedThinkingLevels({ reasoning: true }),
  reasoningWithMap: getSupportedThinkingLevels({ reasoning: true, thinkingLevelMap: { xhigh: "x", max: null } }),
};
console.log(JSON.stringify(out, null, 2));
