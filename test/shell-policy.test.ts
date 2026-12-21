// Table-driven tests for the shared Bash budget policy (tasks 2.1).
// Covers the spec matrix: defaults/caps 30/60, 120/600, 600/3600; explicit
// shorter values; decimal values; the 120000-milliseconds mistake; invalid
// inputs; remaining budget precedence; pure-query pipelines vs mixed
// commands; and build recognition.
import { describe, expect, it } from "vitest";
import {
  BUILD_MAX_SECONDS,
  ORDINARY_MAX_SECONDS,
  SEARCH_MAX_SECONDS,
  shellPolicy,
} from "../src/forge/shell/policy.js";

describe("shellPolicy defaults and caps", () => {
  it.each([
    ["rg needle src", "search", 30, false],
    ["grep -rInF -- needle src", "search", 30, false],
    ["find . -name '*.ts' -type f", "search", 30, false],
    ["git grep -F needle", "search", 30, false],
    ["rg needle src | wc -l", "search", 30, false],
    ["grep -rInF -- needle src | sort | head -5", "search", 30, false],
    ["fd '\\.test\\.ts$'", "search", 30, false],
    ["ls -la", "ordinary", 120, false],
    ["cat src/index.ts", "ordinary", 120, false],
    ["grep -r needle . ; rm -rf build", "ordinary", 120, false],
    ["find . -name '*.tmp' -delete", "ordinary", 120, false],
    ["grep -rInF -- needle src > out.txt", "ordinary", 120, false],
    ["node script.js", "ordinary", 120, false],
    ["npm run build", "build", 600, false],
    ["npm test", "build", 600, false],
    ["pnpm build", "build", 600, false],
    ["yarn test", "build", 600, false],
    ["cargo build --release", "build", 600, false],
    ["cargo test", "build", 600, false],
    ["dotnet build", "build", 600, false],
    ["make all", "build", 600, false],
    ["tsc --noEmit", "build", 600, false],
    ["npm run build && npm test", "build", 600, false],
  ])("%s → %s %is clamped=%s", (command, kind, seconds, clamped) => {
    expect(shellPolicy(command as string)).toEqual({ kind, seconds, clamped });
  });
});

describe("shellPolicy explicit timeouts", () => {
  it.each([
    // shorter than default is honored
    ["rg needle src", 10, 10, false],
    ["ls -la", 5, 5, false],
    // decimal values are legal seconds
    ["rg needle src", 0.5, 0.5, false],
    ["ls", 1.25, 1.25, false],
    // above cap is clamped to the category cap
    ["rg needle src", 45, 45, false],
    ["rg needle src", 60, 60, false],
    ["rg needle src", 90, SEARCH_MAX_SECONDS, true],
    ["ls -la", 700, ORDINARY_MAX_SECONDS, true],
    ["npm run build", 4000, BUILD_MAX_SECONDS, true],
    // exactly at cap is not clamped
    ["ls -la", 600, 600, false],
    ["npm run build", 3600, 3600, false],
  ])("%s timeout=%s → %is clamped=%s", (command, timeout, seconds, clamped) => {
    expect(shellPolicy(command as string, timeout as number)).toEqual({ kind: shellPolicy(command as string).kind, seconds, clamped });
  });

  it("does not interpret 120000 as milliseconds", () => {
    const result = shellPolicy("ls -la", 120000);
    expect(result.seconds).toBe(ORDINARY_MAX_SECONDS);
    expect(result.clamped).toBe(true);
  });
});

describe("shellPolicy invalid timeouts", () => {
  it.each([
    [0], [-1], [-0.5], [Number.NaN], [Number.POSITIVE_INFINITY], [Number.NEGATIVE_INFINITY],
  ])("throws for %s", timeout => {
    expect(() => shellPolicy("ls", timeout as number)).toThrow(/Invalid timeout/);
  });

  it("throws for non-number values", () => {
    expect(() => shellPolicy("ls", "30" as unknown as number)).toThrow(/Invalid timeout/);
    expect(() => shellPolicy("ls", null as unknown as number)).toThrow(/Invalid timeout/);
  });

  it("allows omitting the timeout", () => {
    expect(() => shellPolicy("ls")).not.toThrow();
    expect(() => shellPolicy("ls", undefined)).not.toThrow();
  });
});

describe("shellPolicy remaining budget wins", () => {
  it.each([
    // remaining below default clamps down
    ["rg needle src", undefined, 20_000, 20, true],
    ["ls -la", undefined, 5_000, 5, true],
    ["npm run build", undefined, 120_000, 120, true],
    // remaining below explicit request clamps further
    ["rg needle src", 45, 10_000, 10, true],
    // remaining above request is ignored (no clamp)
    ["rg needle src", 10, 60_000, 10, false],
    // sub-second remainders stay decimal — no rounding, no floor
    ["rg needle src", undefined, 4_500, 4.5, true],
    ["rg needle src", undefined, 500, 0.5, true],
    ["rg needle src", undefined, 30_500, 30, false],
  ])("%s timeout=%s remaining=%sms → %is clamped=%s", (command, timeout, remainingMs, seconds, clamped) => {
    expect(shellPolicy(command as string, timeout as number | undefined, remainingMs as number))
      .toEqual({ kind: shellPolicy(command as string).kind, seconds, clamped });
  });

  it.each([
    [0], [-1], [-0.5], [Number.NaN], [Number.POSITIVE_INFINITY], [Number.NEGATIVE_INFINITY],
  ])("refuses exhausted/broken budget %sms before launch", remainingMs => {
    expect(() => shellPolicy("ls", undefined, remainingMs as number)).toThrow(/Invalid remaining budget/);
  });
});

describe("shellPolicy classification boundaries", () => {
  it.each([
    // "grep" as a mere string does not make a command a search
    ["echo grep", "ordinary"],
    ["echo 'running grep now'", "ordinary"],
    ["touch needle && grep -rInF -- needle .", "ordinary"],
    // build keywords in log-like output are still classified by action
    ["echo 'npm run build' > notes.txt", "ordinary"],
    // quoting keeps quoted words inert
    ["printf '%s' 'npm test'", "ordinary"],
    // mixed chains drop to ordinary even with a search inside
    ["rg needle src && npm test", "ordinary"],
    ["rg needle src; make", "ordinary"],
    ["npm test && echo done", "ordinary"],
    ["npm run build | grep error", "ordinary"],
    ["npm run build && npm test", "build"],
    ["cargo build --release; cargo test", "build"],
    ["dotnet build && dotnet test", "build"],
    ["npm run build && unknown && npm test", "ordinary"],
    ["npm run deploy", "ordinary"],
    ["npm foo test", "ordinary"],
    ["npm run deploy test", "ordinary"],
    ["npm run", "ordinary"],
    ["cargo publish", "ordinary"],
    ["go run test.go", "ordinary"],
    ["dotnet clean", "ordinary"],
    ["make install", "ordinary"],
    ["npm run build > out.txt", "ordinary"],
    ["npm test &", "ordinary"],
    ["npm run build $(touch marker)", "ordinary"],
    ["rg \"$(touch marker)\" src", "ordinary"],
    ["grep `whoami` src", "ordinary"],
    ["rg '$(literal)' 'src with spaces'", "search"],
    ["rg 'a|b' src | head -n 5", "search"],
    ["rg \"end$\" src", "search"],
    ["npm run build && npm run deploy", "ordinary"],
    ["find . -execdir touch {} \\;", "ordinary"],
    ["find . -fprint results", "ordinary"],
    ["rg x | tee matches", "ordinary"],
    ["rg x | sort -o matches", "ordinary"],
    ["rg x | uniq input output", "ordinary"],
    ["rg x | sed -i s/a/b/ file", "ordinary"],
    ["rg x | xargs rm", "ordinary"],
    ["rg x | env rm file", "ordinary"],
    ["rg x | unknown", "ordinary"],
    ["rg x |", "ordinary"],
    ["rg --pre script needle", "ordinary"],
    ["fd -x rm", "ordinary"],
    ["fd --exec-batch=rm", "ordinary"],
    ["find . -delete && npm test", "ordinary"],
    ["find . -exec echo {} \\; | wc -l", "ordinary"],
    ["find . -'delete'", "ordinary"],
    // find with mutating primaries is not search
    ["find . -name '*.o' -exec rm {} \\;", "ordinary"],
    ["find . -name '*.o' -delete", "ordinary"],
    // reads-only filters preserve search status
    ["grep -rInF -- needle src | grep -v test | wc -l", "search"],
    ["rg needle | sort -u", "search"],
    ["grep -rlF -- needle .", "search"],
    // evaluators are opaque
    ["bash -c 'rg needle'", "ordinary"],
    ["node -e 'require(\"fs\")'", "ordinary"],
    // empty/whitespace input is ordinary
    ["", "ordinary"],
    ["   ", "ordinary"],
  ])("%s → %s", (command, kind) => {
    expect(shellPolicy(command as string).kind).toBe(kind);
  });
});
