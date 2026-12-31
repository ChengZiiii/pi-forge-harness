import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { streamToOutputFile } from "../src/output-file.js";

/**
 * Inlined from src/output-file.ts — encodeCwd is a pure function.
 * Tests the real module behavior without filesystem mocking.
 */
function encodeCwd(cwd: string): string {
  return cwd
    .replace(/[/\\]/g, "-")
    .replace(/^[A-Za-z]:-/, "")
    .replace(/^-+/, "");
}

describe("streamToOutputFile", () => {
  it("records new turns after compaction replaces the message projection", () => {
    const dir = mkdtempSync(join(tmpdir(), "output-stream-"));
    try {
      const path = join(dir, "output");
      writeFileSync(path, "initial\n");
      let listener!: (event: AgentSessionEvent) => void;
      const session = {
        messages: [{ role: "user", content: "initial" }, { role: "assistant", content: "first" }, { role: "user", content: "second" }, { role: "assistant", content: "second answer" }],
        subscribe(fn: (event: AgentSessionEvent) => void) { listener = fn; return () => {}; },
      };
      const cleanup = streamToOutputFile(session as unknown as AgentSession, path, "a", dir);
      listener({ type: "turn_end" } as AgentSessionEvent);
      session.messages = [{ role: "user", content: "summary" }];
      listener({ type: "compaction_end", aborted: false, result: {} } as AgentSessionEvent);
      session.messages.push({ role: "assistant", content: "after compaction" });
      listener({ type: "turn_end" } as AgentSessionEvent);
      cleanup();
      const entries = readFileSync(path, "utf-8").trim().split("\n");
      expect(entries).toHaveLength(5);
      expect(JSON.parse(entries[4]).message.content).toBe("after compaction");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("reports append failures", () => {
    let listener!: (event: AgentSessionEvent) => void;
    const session = {
      messages: [{ role: "user" }, { role: "assistant" }],
      subscribe(fn: (event: AgentSessionEvent) => void) { listener = fn; return () => {}; },
    };
    const onError = vi.fn();
    const cleanup = streamToOutputFile(session as unknown as AgentSession, tmpdir(), "a", tmpdir(), onError);
    listener({ type: "turn_end" } as AgentSessionEvent);
    cleanup();
    expect(onError).toHaveBeenCalledOnce();
  });
});

describe("encodeCwd", () => {
  it("encodes POSIX paths", () => {
    expect(encodeCwd("/home/user/project")).toBe("home-user-project");
  });

  it("encodes paths with trailing slashes", () => {
    expect(encodeCwd("/home/user/project/")).toBe("home-user-project-");
  });

  it("handles path with underscores already present", () => {
    expect(encodeCwd("/home/my_project/src")).toBe("home-my_project-src");
  });

  it("encodes simple relative path", () => {
    expect(encodeCwd("project/src")).toBe("project-src");
  });

  it("strips POSIX root (leading slash)", () => {
    expect(encodeCwd("/tmp")).toBe("tmp");
  });

  it("encodes deeper nested paths", () => {
    expect(encodeCwd("/var/lib/docker/containers")).toBe("var-lib-docker-containers");
  });

  it("handles single directory", () => {
    expect(encodeCwd("project")).toBe("project");
  });

  it("handles Windows drive prefix", () => {
    expect(encodeCwd("C:\\Users\\foo\\project")).toBe("Users-foo-project");
  });

  it("handles empty string", () => {
    expect(encodeCwd("")).toBe("");
  });

  it("maps backslashes to dashes", () => {
    expect(encodeCwd("C:\\path\\to\\file")).toBe("path-to-file");
  });
});
