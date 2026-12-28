import { describe, expect, it } from "vitest";
import {
  parseWorkflowEntry,
  workflowArgumentCompletions,
  workflowEntryHelp,
  type EntryKind,
} from "../src/forge/workflows/entry-syntax.js";

describe("workflow entry syntax", () => {
  it.each(["crew", "swarm", "dynamic"] as const)("treats blank %s input as status", kind => {
    expect(parseWorkflowEntry(kind, " \n\t ")).toEqual({ kind: "status" });
  });

  it.each(["crew", "swarm", "dynamic"] as const)("keeps the shorthand request text for %s", kind => {
    const request = "inspect docs /tools and \"quoted words\"\nsecond line stays intact  ";
    expect(parseWorkflowEntry(kind, `  ${request}`)).toEqual({ kind: "draft", text: request });
  });

  it.each(["crew", "swarm", "dynamic"] as const)("strips only the `new` prefix for %s", kind => {
    const request = "  start with tests\nkeep /slashes, \"quotes\", and spacing  ";
    expect(parseWorkflowEntry(kind, `new ${request}`)).toEqual({ kind: "draft", text: request });
    expect(parseWorkflowEntry(kind, "new\tfirst line\nsecond line")).toEqual({
      kind: "draft",
      text: "first line\nsecond line",
    });
  });

  it.each(["crew", "swarm", "dynamic"] as const)("requires body after `new` for %s", kind => {
    expect(parseWorkflowEntry(kind, "new").kind).toBe("error");
    expect(parseWorkflowEntry(kind, "new \n \t").kind).toBe("error");
  });

  const legacyActions: Record<EntryKind, string[]> = {
    crew: ["help", "list", "show", "status", "check", "begin", "close", "pause", "resume", "stop", "accept", "rework"],
    swarm: ["help", "list", "show", "status", "check", "update", "begin", "close", "pause", "resume", "stop", "accept", "rework"],
    dynamic: [
      "help", "prepare", "eval", "template", "revise", "continue", "resize", "fill", "answer", "list", "status",
      "preview", "approve-source", "start", "defer", "attach-goal", "resume-goal", "history", "cancel",
      "preconfirm", "revoke", "pause-dispatch", "resume-dispatch", "pause-supervision", "resume-supervision", "switch", "edit",
    ],
  };

  it.each(["crew", "swarm", "dynamic"] as const)("keeps every supported %s action on the legacy path", kind => {
    for (const action of legacyActions[kind]) {
      expect(workflowArgumentCompletions(kind, action)?.some(item => item.label === action), action).toBe(true);
      expect(parseWorkflowEntry(kind, `${action} missing-or-invalid-arguments`), `${kind} ${action}`).toEqual({ kind: "legacy" });
    }
  });

  it("does not classify another type's unique legacy action as legacy", () => {
    expect(parseWorkflowEntry("crew", "update tasks")).toEqual({ kind: "draft", text: "update tasks" });
    expect(parseWorkflowEntry("swarm", "edit this proposal")).toEqual({ kind: "draft", text: "edit this proposal" });
    expect(parseWorkflowEntry("dynamic", "rework task")).toEqual({ kind: "draft", text: "rework task" });
  });

  it("preserves the exact old-action first-word precedence, while `new` disambiguates English", () => {
    expect(parseWorkflowEntry("crew", "begin with docs")).toEqual({ kind: "legacy" });
    expect(parseWorkflowEntry("dynamic", "start with tests")).toEqual({ kind: "legacy" });
    expect(parseWorkflowEntry("crew", "new begin with docs")).toEqual({ kind: "draft", text: "begin with docs" });
    expect(parseWorkflowEntry("dynamic", "new start with tests")).toEqual({ kind: "draft", text: "start with tests" });
  });

  it.each(["crew", "swarm", "dynamic"] as const)("rejects pasted structured payloads for %s without draft fallback", kind => {
    for (const payload of ['{"object":"x"}', '[{"task":"x"}]']) {
      const result = parseWorkflowEntry(kind, payload);
      expect(result.kind).toBe("error");
      if (result.kind === "error") expect(result.message).toContain("JSON");
    }
    // Structured arguments stay on their exact explicit old-command paths.
    expect(parseWorkflowEntry(kind, kind === "dynamic" ? `prepare {"tasks":[]}` : `begin object {"tasks":[]}`)).toEqual({ kind: "legacy" });
  });

  it("offers type-filtered native completions with editable trailing whitespace", () => {
    const crew = workflowArgumentCompletions("crew", "");
    const swarm = workflowArgumentCompletions("swarm", "");
    const dynamic = workflowArgumentCompletions("dynamic", "");
    expect(crew?.[0].value).toBe("new ");
    expect(swarm?.[0].value).toBe("new ");
    expect(dynamic?.[0].value).toBe("new ");
    expect(crew?.some(item => item.value === "update ")).toBe(false);
    expect(crew?.some(item => item.value === "edit ")).toBe(false);
    expect(swarm?.some(item => item.value === "update ")).toBe(false);
    expect(swarm?.some(item => item.value === "edit ")).toBe(false);
    expect(dynamic?.some(item => item.value === "edit ")).toBe(true);
    expect(dynamic?.some(item => item.value === "preconfirm ")).toBe(false);
    expect(dynamic?.some(item => item.value === "revoke ")).toBe(false);
    expect(crew?.some(item => item.value === "check ")).toBe(false);
    expect(swarm?.some(item => item.value === "check ")).toBe(false);
    expect(workflowArgumentCompletions("dynamic", "n")?.map(item => item.value)).toEqual(["new "]);
    expect(workflowArgumentCompletions("dynamic", "ed")?.[0].description).toBe("Describe a revision, then choose its version / 描述修改需求后选择方案版本");
    expect(workflowArgumentCompletions("dynamic", "new ")).toBeNull();
    expect(workflowArgumentCompletions("dynamic", "new inspect files")).toBeNull();
    expect(workflowArgumentCompletions("dynamic", " ")?.[0].value).toBe("new ");
  });

  it("documents status, shorthand, legacy behavior, images, and readable paths bilingually", () => {
    for (const kind of ["crew", "swarm", "dynamic"] as const) {
      const help = workflowEntryHelp(kind);
      expect(help).toContain(`/${kind} <request>`);
      expect(help).toContain(`/${kind} new <request>`);
      expect(help).toContain("show this type's current status");
      expect(help).toContain("旧命令及其参数错误仍走显式命令路径");
      expect(help).toContain("图片附件可能不会传到命令");
      expect(help).toContain("宿主可读取的图片文件路径");
    }
    const dynamicHelp = workflowEntryHelp("dynamic");
    expect(dynamicHelp).toContain("/dynamic edit <request>");
    expect(dynamicHelp).toContain("choose the target version");
    expect(dynamicHelp).toContain("无需手抄准备引用");
  });
});
