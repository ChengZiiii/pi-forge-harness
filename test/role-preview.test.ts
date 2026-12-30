import { describe, expect, it } from "vitest";
import {
  PreviewComponent,
  buildBoundedDiff,
  createPreviewModel,
  previewOverlayOptions,
  previewSummaryText,
  showRolePreview,
  type PreviewModel,
  type PreviewResult,
} from "../src/ui/role-preview.js";
import { visibleWidth } from "../src/ui/tui-shim.js";
import { createScriptedCtx, makeRoleTestEnv } from "./role-test-helpers.js";

function makeTui(rows = 12, columns = 80) {
  const tui = {
    terminal: { rows, columns },
    renders: 0,
    requestRender() {
      this.renders += 1;
    },
  };
  return tui;
}

function makeModel(overrides: Partial<PreviewModel> = {}): PreviewModel {
  return createPreviewModel({
    operation: "edit",
    roleName: "worker",
    targetLabel: "Global (/tmp/agents/worker.md)",
    summaryLines: ["Tools: read, grep", "Model: inherit"],
    oldContent: "---\ndescription: old\n---\n\nOld body\n",
    newContent: "---\ndescription: new\n---\n\nNew body\n",
    canSave: true,
    requiresUnverifiedConfirm: false,
    blockingErrors: [],
    warnings: [],
    fingerprint: "fp-1",
    ...overrides,
  });
}

function expectWidths(lines: string[], width: number): void {
  for (const line of lines) {
    expect(visibleWidth(line)).toBeLessThanOrEqual(width);
  }
}

describe("buildBoundedDiff", () => {
  it("produces added/removed lines and normalizes CRLF without phantom trailing lines", () => {
    const diff = buildBoundedDiff("a\nb\n", "a\nc\n");
    expect(diff.fallback).toBe(false);
    expect(diff.added).toBe(1);
    expect(diff.removed).toBe(1);
    expect(diff.lines).toContain(" a");
    expect(diff.lines).toContain("-b");
    expect(diff.lines).toContain("+c");

    const sameCrlf = buildBoundedDiff("a\r\nb\r\n", "a\nb\n");
    expect(sameCrlf.added).toBe(0);
    expect(sameCrlf.removed).toBe(0);
    expect(sameCrlf.lines).toEqual([" a", " b"]);

    const create = buildBoundedDiff(undefined, "x\ny\n");
    expect(create.added).toBe(2);
    expect(create.removed).toBe(0);
    expect(create.lines).toEqual(["+x", "+y"]);

    const del = buildBoundedDiff("x\ny\n", undefined);
    expect(del.added).toBe(0);
    expect(del.removed).toBe(2);
    expect(del.lines).toEqual(["-x", "-y"]);
  });

  it("falls back to full baseline and candidate content beyond resource limits", () => {
    const oldText = "line-one\nline-two\nline-three\n";
    const newText = "line-one\nline-changed\nline-three\n";
    const diff = buildBoundedDiff(oldText, newText, { maxLinesPerSide: 2, maxCells: 100 });
    expect(diff.fallback).toBe(true);
    expect(diff.fallbackReason).toMatch(/resource bounds/i);
    expect(diff.lines[0]).toMatch(/resource limit/i);
    expect(diff.lines).toContain("--- baseline content ---");
    expect(diff.lines).toContain("+++ candidate content +++");
    expect(diff.lines).toContain("line-two");
    expect(diff.lines).toContain("line-changed");

    const deleteFallback = buildBoundedDiff(oldText, undefined, { maxLinesPerSide: 2, maxCells: 100 });
    expect(deleteFallback.lines).toContain("(file will be deleted)");
  });
});

describe("preview summary and component", () => {
  it("summarizes blocking errors, unverified warnings and save guidance", () => {
    const blocked = makeModel({
      canSave: false,
      blockingErrors: ["tools list contains unknown 'all'"],
      warnings: ["model catalog unavailable"],
    });
    const text = previewSummaryText(blocked).join("\n");
    expect(text).toContain("Operation: edit");
    expect(text).toContain("Role: worker");
    expect(text).toContain("BLOCKING ERRORS");
    expect(text).toContain("WARNINGS / UNVERIFIED");
    expect(text).toContain("Saving is blocked");

    const unverified = previewSummaryText(makeModel({ requiresUnverifiedConfirm: true })).join("\n");
    expect(unverified).toMatch(/press u to explicitly confirm/i);
    const normal = previewSummaryText(makeModel()).join("\n");
    expect(normal).toMatch(/Press Enter to confirm/);
  });

  it("renders bounded width, tabs, scrolling, and confirmation semantics", () => {
    const result: { value?: PreviewResult } = {};
    const tui = makeTui(10, 60);
    const component = new PreviewComponent(tui, makeModel(), (r) => {
      result.value = r;
    });
    const lines = component.render(60);
    expectWidths(lines, 60);
    expect(lines.some((l) => l.includes("Preview — edit worker"))).toBe(true);
    expect(lines.some((l) => l.includes("[* Summary s]"))).toBe(true);
    expect(lines.some((l) => l.includes("Enter confirm"))).toBe(true);

    component.handleInput("d");
    expect(component.render(60).some((l) => l.includes("-") && l.includes("description: old"))).toBe(true);
    component.handleInput("f");
    const full = component.render(60);
    expect(full.some((l) => l.includes("description: new"))).toBe(true);
    component.handleInput("tab");
    expect(component.render(60).some((l) => l.includes("Operation: edit"))).toBe(true);
    component.handleInput("left");
    const afterLeft = component.render(60);
    expect(afterLeft.some((l) => l.includes("description: new"))).toBe(true);

    component.handleInput("escape");
    expect(result.value).toEqual({ action: "back" });
    expect(tui.renders).toBeGreaterThan(0);
  });

  it("scrolls long content with arrows, PgUp/PgDn, Home and End", () => {
    const many = Array.from({ length: 30 }, (_, i) => `line-${i + 1}`).join("\n");
    const tui = makeTui(10, 50); // viewport = max(3, 10-6) = 4
    const component = new PreviewComponent(tui, makeModel({ newContent: many }), () => {});
    component.handleInput("f");
    const first = component.render(50);
    expect(first.some((l) => l.includes("1-4/30"))).toBe(true);
    expect(first.some((l) => l.includes("line-1"))).toBe(true);

    component.handleInput("down");
    expect(component.render(50).some((l) => l.includes("2-5/30"))).toBe(true);
    component.handleInput("pageDown");
    expect(component.render(50).some((l) => l.includes("6-9/30"))).toBe(true);
    component.handleInput("up");
    expect(component.render(50).some((l) => l.includes("5-8/30"))).toBe(true);
    component.handleInput("pageUp");
    expect(component.render(50).some((l) => l.includes("1-4/30"))).toBe(true);
    component.handleInput("end");
    expect(component.render(50).some((l) => l.includes("27-30/30"))).toBe(true);
    component.handleInput("home");
    expect(component.render(50).some((l) => l.includes("1-4/30"))).toBe(true);
  });

  it("keeps a stable full-height viewport, visible key hints, and reflows when the terminal resizes", () => {
    expect(previewOverlayOptions()).toEqual({ width: "100%", maxHeight: "95%", anchor: "top-left" });
    const tui = makeTui(24, 60);
    const component = new PreviewComponent(
      tui,
      makeModel({
        canSave: false,
        blockingErrors: ["very-long-provider-name/very-long-model-identifier-is-not-registered"],
        summaryLines: Array.from({ length: 30 }, (_, i) => `summary-${i + 1}`),
      }),
      () => {},
    );
    const narrow = component.render(60);
    expect(narrow).toHaveLength(21);
    expectWidths(narrow, 60);
    expect(narrow.some((line) => line.includes("Esc back") && line.includes("s/d/f") && line.includes("PgUp/PgDn"))).toBe(true);

    // A short tab keeps the same viewport height so background content never
    // bleeds through and the overlay does not jump while switching tabs.
    component.handleInput("d");
    const diff = component.render(60);
    expect(diff).toHaveLength(21);
    expectWidths(diff, 60);

    // Resizing narrower re-wraps and clamps the existing scroll position.
    component.handleInput("f");
    component.handleInput("end");
    const resized = component.render(30);
    expect(resized).toHaveLength(21);
    expectWidths(resized, 30);
    expect(resized.some((line) => line.includes("Esc back") && line.includes("PgUp/PgDn"))).toBe(true);
    expect(component.render(60)).toHaveLength(21);
  });

  it("shrinks short docked content without blank padding before actions", () => {
    const tui = makeTui(30, 80) as any; tui.forgeDock = true;
    const component = new PreviewComponent(tui, makeModel({summaryLines: ["short"]}), () => {});
    const lines = component.render(80);
    expect(lines.length).toBeLessThan(24);
    expect(lines[lines.length - 1]).toContain("Esc");
  });

  it("blocks confirmation for invalid models and requires explicit u for unverified configuration", () => {
    const blockedResult: { value?: PreviewResult } = {};
    const blocked = new PreviewComponent(
      makeTui(),
      makeModel({ canSave: false, blockingErrors: ["bad tools"] }),
      (r) => {
        blockedResult.value = r;
      },
    );
    blocked.render(60);
    blocked.handleInput("enter");
    expect(blockedResult.value).toBeUndefined();
    const blockedNoticeLine = blocked.render(60).find((l) => l.includes("Cannot save"));
    expect(blockedNoticeLine).toMatch(/Cannot save \(1(?: blocking error)?\)/);
    expect(blockedNoticeLine).toContain("Esc back");
    blocked.handleInput("escape");
    expect(blockedResult.value).toEqual({ action: "back" });

    const unverifiedResult: { value?: PreviewResult } = {};
    const unverified = new PreviewComponent(
      makeTui(),
      makeModel({ requiresUnverifiedConfirm: true, warnings: ["model unverified"] }),
      (r) => {
        unverifiedResult.value = r;
      },
    );
    unverified.render(60);
    unverified.handleInput("enter");
    expect(unverifiedResult.value).toBeUndefined();
    expect(unverified.render(60).some((l) => l.includes("press u to explicitly confirm"))).toBe(true);
    unverified.handleInput("u");
    expect(unverifiedResult.value).toEqual({ action: "confirm", unverifiedConfirmed: true });
    // Closed component ignores further input.
    unverified.handleInput("enter");
    expect(unverifiedResult.value).toEqual({ action: "confirm", unverifiedConfirmed: true });
  });

  it("wraps CJK/long lines and shows diff fallback reason and deletion content", () => {
    const longCjk = "描述".repeat(120);
    const component = new PreviewComponent(
      makeTui(8, 40),
      makeModel({
        oldContent: "a\nb\n",
        newContent: `x\n${longCjk}\n`,
        diff: buildBoundedDiff("a\nb\n", `x\n${longCjk}\n`, { maxLinesPerSide: 1, maxCells: 5 }),
      }),
      () => {},
    );
    const summary = component.render(40);
    expectWidths(summary, 40);
    component.handleInput("d");
    const diffLines = component.render(40);
    expectWidths(diffLines, 40);
    expect(diffLines.some((l) => l.includes("resource bounds"))).toBe(true);
    component.handleInput("f");
    expectWidths(component.render(40), 40);

    const deleted = new PreviewComponent(makeTui(), makeModel({ newContent: undefined, deleted: true }), () => {});
    deleted.handleInput("f");
    expect(deleted.render(60).some((l) => l.includes("will be deleted"))).toBe(true);
  });
});

describe("showRolePreview fallback", () => {
  it("maps select outcomes to confirm/back and hides confirm when blocked", async () => {
    const t = makeRoleTestEnv();
    try {
      const env = t.env;
      const model = makeModel();

      const ctxConfirm = createScriptedCtx({ env });
      ctxConfirm.answer("select", "Confirm save");
      expect(await showRolePreview(ctxConfirm as any, model)).toEqual({ action: "confirm", unverifiedConfirmed: false });

      const ctxBack = createScriptedCtx({ env });
      ctxBack.answer("select", "Back to editor");
      expect(await showRolePreview(ctxBack as any, model)).toEqual({ action: "back" });

      const ctxCancel = createScriptedCtx({ env });
      ctxCancel.answer("select", undefined);
      expect(await showRolePreview(ctxCancel as any, model)).toBeUndefined();

      const ctxUnverified = createScriptedCtx({ env });
      ctxUnverified.answer("select", "Confirm unverified save");
      expect(await showRolePreview(ctxUnverified as any, makeModel({ requiresUnverifiedConfirm: true }))).toEqual({
        action: "confirm",
        unverifiedConfirmed: true,
      });

      const forged = createScriptedCtx({ env });
      forged.answer("select", "Confirm save");
      expect(await showRolePreview(forged as any, makeModel({ canSave: false, blockingErrors: ["bad"] }))).toBeUndefined();

      const ctxBlocked = createScriptedCtx({ env });
      ctxBlocked.answer("select", "Back to editor");
      expect(await showRolePreview(ctxBlocked as any, makeModel({ canSave: false, blockingErrors: ["bad"] }))).toEqual({
        action: "back",
      });
      const lastOptions = ctxBlocked._calls.select.at(-1)?.options;
      expect(lastOptions).toEqual(["Back to editor"]);
      const title = ctxBlocked._calls.select.at(-1)?.title ?? "";
      expect(title).toContain("BLOCKING ERRORS");
      expect(title).toContain("New body");
    } finally {
      t.cleanup();
    }
  });
});
