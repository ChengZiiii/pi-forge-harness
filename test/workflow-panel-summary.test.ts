import { describe, expect, it } from "vitest";
import { visibleWidth } from "../src/ui/tui-shim.js";
import { WorkflowPage, workflowFrame } from "../src/ui/workflow-panel.js";
import { workflowToolText } from "../src/ui/workflow-tool-summary.js";
import { conciseTool } from "../src/forge/workflows/operation-tools.js";
import { Type } from "@sinclair/typebox";

describe("workflow shared layout", () => {
  it("keeps the selected task visible after resize and wrapping", () => {
    const page = new WorkflowPage();
    const tasks = Array.from({ length: 90 }, (_, i) => i === 19 ? "> selected" : "路径/".repeat(13));
    for (const width of [80, 48, 120, 80]) {
      const view = page.layout(24, width, "Plan", tasks, ["Save"], ["Esc".repeat(20)], 19);
      expect(view).toContain("> selected");
    }
  });
  it.each([48, 80, 160])("keeps controls and scrolls long mixed-width content at %i columns", width => {
    const page = new WorkflowPage();
    const lines = Array.from({ length: 70 }, (_, i) => `${i}: 路径/${"x".repeat(90)}`);
    const render = () => page.layout(24, width, "Plan 版本", lines, ["Approve", "Cancel"], ["↑↓ scroll · Esc back"]);
    let view = render();
    expect(view.length).toBeLessThanOrEqual(24);
    expect(view.join("\n")).toContain("Cancel");
    expect(view.every(line => visibleWidth(line) <= width)).toBe(true);
    page.offset = 99999;
    view = render();
    expect(view.join("\n")).toContain("69:");
    expect(view.join("\n")).toContain("Approve");
    expect(page.offset).toBe(page.maxOffset);
    page.layout(24, 48, "Plan", [], [], ["Esc back"]);
    expect(page.offset).toBe(0);
  });
  it.each([48, 80, 120])("reserves both rules and the final action row within the dock at %i columns", width => {
    for (const rows of [5, 12, 17]) {
      const frame = workflowFrame("Plan", "Enter details · Esc back", rows, width, text => text);
      expect(frame.header[0]).toMatch(/^── Plan ─/);
      expect(frame.footer[0]).toBe("─".repeat(width - 1));
      expect(frame.footer.at(-1)).toBe("Enter details · Esc back");
      expect(frame.height + frame.header.length + frame.footer.length).toBe(rows);
    }
  });
});

describe("workflow tool display", () => {
  it("preserves the entire result when expanded and gives failure and next step collapsed", () => {
    const raw = JSON.stringify({ error: "failed", next: "retry", payload: "long".repeat(500) }, null, 2);
    const result = { content: [{ type: "text", text: raw }] };
    expect(workflowToolText(result, true)).toBe(raw);
    expect(workflowToolText(result, false, true)).toContain("failed");
    expect(workflowToolText(result, false, true)).toContain("retry");
    expect(result.content[0].text).toBe(raw);
  });
  it.each([
    JSON.stringify({ error: "bad input " + "x".repeat(450), nextStep: "retry with draft" }),
    `bad input
trace
Next: retry with draft`,
    `bad input
下一步：retry with draft`,
  ])("keeps the next action visible despite long or multiline errors", raw => {
    const result = { content: [{ type: "text", text: raw }] };
    const summary = workflowToolText(result, false, true);
    expect(summary).toContain("bad input");
    expect(summary).toContain("retry with draft");
    expect(workflowToolText(result, true, true)).toBe(raw);
  });
  it("adds a renderer without changing execute return", async () => {
    const raw = { content: [{ type: "text" as const, text: '{"status":"ok"}' }], details: {} };
    const tool = conciseTool({ name: "plan_other", label: "plan_other", description: "test", parameters: Type.Object({}), execute: async () => raw });
    const call = (expanded: boolean) => tool.renderCall!({ plan: "private-plan-content" }, {} as never, { expanded } as never).render(80).join(" ");
    expect(call(false)).toContain("plan_other");
    expect(call(false)).not.toContain("private-plan-content");
    expect(call(true)).toContain("private-plan-content");
    expect(tool.renderResult).toBeTypeOf("function");
    expect(await tool.execute("id", {}, undefined, undefined, {} as never)).toBe(raw);
  });
});
