import { describe, expect, it, vi } from "vitest";
import { buildSettingEntries, type ConcurrencySettingsAdapter } from "../src/ui/settings-schema.js";
import { setLanguage } from "../src/i18n.js";

const entries = () => buildSettingEntries({} as never);
const view = { effective: 3, source: "global" as const, explicit: { global: 3 }, inherited: { global: 3, project: 3, session: 3 } };
function setup(answers: Array<string | undefined>, input?: string, ok = true) {
  const writes = vi.fn().mockResolvedValue(ok);
  const adapter: ConcurrencySettingsAdapter = { read: () => view, write: writes };
  const notify = vi.fn();
  const ctx = { cwd: ".", ui: { select: vi.fn(async (_: string, options: string[]) => {
    const answer = answers.shift();
    return answer === "scope" ? options[0] : answer === "unlimited" ? options[1] : answer === "custom" ? options[2] : answer === "clear" ? options[0] : answer;
  }), input: vi.fn(async () => input), notify } } as never;
  const deps = { concurrency: adapter, isCurrent: () => true } as never;
  return { ctx, deps, writes, notify };
}
describe("unified concurrency settings", () => {
  it("exposes four independent categories and no legacy total editor in both languages", () => {
    for (const language of ["en", "zh"]) {
      setLanguage(language);
      const all = entries();
      expect(all.filter(e => e.group === "concurrency").map(e => e.id)).toEqual(["concurrency.agent", "concurrency.crew", "concurrency.swarm", "concurrency.dynamic"]);
      expect(all.some(e => e.id === "maxConcurrent")).toBe(false);
      const s = setup([]);
      expect(all.find(e => e.id === "concurrency.agent")!.label(s.deps, s.ctx)).toContain("3");
    }
  });
  it("clears only the selected scope and supports explicit unlimited", async () => {
    setLanguage("en");
    for (const [action, expected] of [["clear", undefined], ["unlimited", "unlimited"]] as const) {
      const s = setup(["scope", action, undefined]);
      await entries().find(e => e.id === "concurrency.swarm")!.edit(s.ctx, s.deps);
      expect(s.writes).toHaveBeenCalledWith(s.ctx, "swarm", "session", expected);
    }
  });
  it("uses only standard select/input/notify operations for an RPC-style client", async () => {
    setLanguage("en");
    const events: Array<{ method: string; options?: string[] }> = [];
    const writes = vi.fn().mockResolvedValue(true);
    let step = 0;
    const ctx = { ui: {
      select: async (_title: string, options: string[]) => { events.push({ method: "select", options }); return step++ === 0 ? options[0] : step === 2 ? options[2] : undefined; },
      input: async () => { events.push({ method: "input" }); return "7"; },
      notify: () => { events.push({ method: "notify" }); },
    } } as never;
    const deps = { isCurrent: () => true, concurrency: { read: () => view, write: writes } } as never;
    await entries().find(e => e.id === "concurrency.crew")!.edit(ctx, deps);
    expect(events.map(e => e.method)).toEqual(["select", "select", "input", "notify", "select"]);
    expect(events[0].options![0]).toContain("after clear");
    expect(events[0].options![0]).toContain("session storage");
    expect(writes).toHaveBeenCalledWith(ctx, "crew", "session", 7);
  });
  it("does not write on cancellation or invalid input and reports save failures", async () => {
    setLanguage("zh");
    const cancel = setup([undefined]);
    await entries().find(e => e.id === "concurrency.agent")!.edit(cancel.ctx, cancel.deps);
    expect(cancel.writes).not.toHaveBeenCalled();
    const invalid = setup(["scope", "custom", undefined], "0");
    await entries().find(e => e.id === "concurrency.agent")!.edit(invalid.ctx, invalid.deps);
    expect(invalid.writes).not.toHaveBeenCalled();
    expect(invalid.notify).toHaveBeenCalled();
    const malformed = setup(["scope", "custom", undefined], "5abc");
    await entries().find(e => e.id === "concurrency.agent")!.edit(malformed.ctx, malformed.deps);
    expect(malformed.writes).not.toHaveBeenCalled();
    expect(malformed.notify).toHaveBeenCalled();
    const large = setup(["scope", "custom", undefined], "2048");
    await entries().find(e => e.id === "concurrency.agent")!.edit(large.ctx, large.deps);
    expect(large.writes).toHaveBeenCalledWith(large.ctx, "agent", "session", 2048);
    const failure = setup(["scope", "custom", undefined], "42", false);
    await entries().find(e => e.id === "concurrency.agent")!.edit(failure.ctx, failure.deps);
    expect(failure.writes).toHaveBeenCalledWith(failure.ctx, "agent", "session", 42);
    expect(failure.notify).toHaveBeenCalledWith(expect.any(String), "error");
  });
});
