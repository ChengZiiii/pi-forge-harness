import { describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { setLanguage } from "../src/i18n.js";
import { confirmWorkflowScope, showWorkflowPreview, workflowScopeText } from "../src/ui/workflow-preview.js";
import type { PreparedWorkflow } from "../src/forge/workflows/launch-control.js";

function prepared(): PreparedWorkflow {
  const proposal = {
    kind: "composite" as const, mode: "swarm" as const,
    adapterId: `dynamic.${"a".repeat(64)}`,
    objective: JSON.stringify({ objective: "inspect loader", programDigest: "b".repeat(64), bindingsDigest: "c".repeat(64),
      limits: { steps: 12, parallel: 3, attempts: 2, seconds: 300, fills: 1 },
      bounds: { steps: 8, attempts: 4, fills: 1 },
      body: [
        { id: "scan", op: "stage", mode: "solo", group: "audit", args: { target: "input.target" } },
        { id: "parallel", op: "parallel", branches: {
          fast: [{ id: "read", op: "local.read", module: "repo", path: "src/index.ts", bytes: 4000, lines: 80 }],
          slow: [{ id: "check", op: "check", ref: "lint" }],
        } },
        { id: "review", op: "stage", mode: "solo", group: "audit", args: { target: "input.target", previous: "input.report" } },
        { id: "condition", op: "if", test: "input.ready", then: [{ id: "work", op: "stage", mode: "crew", group: "audit", args: { target: "input.target" } }],
          else: [{ id: "fill", op: "hole", inputs: { target: "input.target" }, returns: "string", groups: ["audit"], checks: [], maxSteps: 3, maxFills: 1 }] },
      ], final: ["lint"], checks: { lint: { entry: "scripts/check.mjs", args: ["--offline"], cwd: ".", timeout: 10, artifacts: ["report"] } },
      artifacts: { report: "out/report.md" } }),
    tasks: [
      { id: "g.audit.scan", description: "Scan source", dependencies: [], claims: [{ path: "src", mode: "read" as const }], acceptance: ["Find entry points"], agent: "reader" },
      { id: "g.audit.test", description: "Run checks", dependencies: [], claims: [{ path: "out", mode: "write" as const }], acceptance: ["Checks pass"], agent: "tester", checks: [{ kind: "contains" as const, file: "out/report.md", text: "pass" }] },
      { id: "g.audit.join", description: "Summarize", dependencies: ["g.audit.scan", "g.audit.test"], claims: [], acceptance: ["Summary exists"], agent: "writer" },
    ],
    seats: 3, maxTurns: 2, maxMinutes: 5, supervision: "none" as const,
  };
  return {
    ref: "prep-1", sessionId: "session-1", rootId: "root-1", objectId: "dynamic-object", targetId: "target-1",
    basis: { kind: "file", project: "C:/project", path: "brief.md", digest: "d".repeat(64) },
    proposal, digest: "e".repeat(64), createdAt: 1_700_000_000_000, version: 1,
  };
}

function context(mode: "tui" | "rpc" = "tui", columns = 48, rows = 24) {
  let component: any;
  let finish: ((value: unknown) => void) | undefined;
  const custom = vi.fn((factory: (tui: any, theme: any, keys: any, done: (value: any) => void) => any) => new Promise(resolve => {
    finish = resolve;
    component = factory({ terminal: { rows, columns }, requestRender: vi.fn() }, {}, {}, (value: unknown) => resolve(value));
  }));
  const select = vi.fn(async (_title: string, options: string[]) => options.at(-1));
  const confirm = vi.fn(async () => false);
  const input = vi.fn(async () => "template");
  const notify = vi.fn();
  const ctx = { mode, hasUI: true, ui: { custom, select, confirm, input, notify, setWidget: vi.fn() } } as unknown as ExtensionContext;
  return { ctx, get component() { return component; }, custom, select, confirm, input, notify, finish: (value: unknown) => finish?.(value) };
}

function scrollAll(component: { render(width: number): string[]; handleInput(data: string): void }): string {
  const pages: string[] = [];
  for (let index = 0; index < 30; index++) {
    const page = component.render(48).join("\n");
    if (pages.at(-1) === page) break;
    pages.push(page);
    component.handleInput("pageDown");
  }
  return pages.join("\n");
}

function normalizeRendered(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

describe("Dynamic workflow preview", () => {
  for (const language of ["en", "zh"] as const) {
    it.each([[48, 24], [80, 24], [48, 8], [80, 8]])(`fits ${language} preview and confirmation in %i×%i with a spare column`, async (width, rows) => {
      setLanguage(language);
      try {
        const zh = language === "zh";
        const h = context("tui", width, rows);
        const screen = (esc: string) => {
          const lines: string[] = h.component.render(width);
          expect(lines.length).toBeLessThanOrEqual(rows);
          for (const line of lines) expect(visibleWidth(line), line).toBeLessThan(width);
          expect(lines.at(-1)).toContain(esc);
          return lines;
        };
        const preview = showWorkflowPreview(h.ctx, prepared(), { alive: () => true, decide: vi.fn(), modify: vi.fn(), saveTemplate: vi.fn() });
        const labels = zh ? ["查看完整详情", "修改所选方案", "保存为模板", "仅批准来源（不执行）", "暂缓；不执行", "开始执行"]
          : ["View full details", "Modify selected draft", "Save as template", "Approve source only (no execution)", "Defer; do not execute", "Start execution"];
        h.component.handleInput("enter");
        for (const label of labels) {
          const lines = screen(zh ? "Esc 关闭" : "Esc close");
          expect(lines[0]).toContain(zh ? "尚未执行" : "not started");
          expect(lines.join("\n")).toContain(width === 48 ? `▶ ${label}` : `[${label}]`);
          h.component.handleInput("pageDown");
          h.component.handleInput("right");
        }
        h.component.handleInput("escape");
        await preview;
        const title = zh ? "仅预先确认一次：五分钟内通过 /workflow start 启动（现在不派工）" : "Preconfirm once: /workflow start within five minutes (no dispatch now)";
        const confirmation = confirmWorkflowScope(h.ctx, title, workflowScopeText(prepared()), () => true);
        const esc = zh ? "Esc 取消" : "Esc cancel";
        const initial = screen(esc).join("\n");
        expect(initial.replace(/\s/g, "")).toContain(title.replace(/\s/g, ""));
        expect(initial).toContain(zh ? "[取消]" : "[Cancel]");
        h.component.handleInput("left");
        h.component.handleInput("pageDown");
        expect(screen(esc).join("\n")).toContain(zh ? "[确认此范围]" : "[Confirm this exact scope]");
        h.component.handleInput("escape");
        await expect(confirmation).resolves.toBe(false);
      } finally { setLanguage("en"); }
    });
  }

  it("shows prepared scope, dependencies, claims, checks and unknown branches as readable text", () => {
    const scope = workflowScopeText(prepared());
    expect(scope).toContain("not started");
    expect(scope).toContain("Scan source");
    expect(scope).toContain("join after all listed prerequisites");
    expect(scope).toContain("read src");
    expect(scope).toContain("out/report.md contains pass");
    expect(scope).toContain("Conditional; outcome is not known before execution");
    expect(scope).toContain("Not-yet-filled branch");
    expect(scope).toContain("parallel cap 3");
    expect(scope).toContain("timeout 10s");
    expect(scope).toContain("Declared artifact paths");
    expect(scope).toContain("Parallel branches (runtime limits and resource claims still apply)");
    expect(scope).not.toContain("Parallel-eligible groups");
    expect(scope).not.toMatch(/\{\s*"objective"/);
    expect(scope).not.toContain("\u001b[");
  });

  it("renders a readable summary and opens scrollable details without invoking workflow actions", async () => {
    const h = context();
    const decide = vi.fn(async () => {});
    const pending = showWorkflowPreview(h.ctx, prepared(), { alive: () => true, decide, saveTemplate: vi.fn(), modify: vi.fn() });
    expect(h.custom).toHaveBeenCalledTimes(1);
    expect(h.select).not.toHaveBeenCalled();
    const rendered = h.component.render(48).join("\n");
    expect(rendered).toContain("not started");
    expect(rendered).toContain("Start execution");
    expect(rendered).toContain("inspect loader");
    expect(rendered).toContain("Prepared stages: audit");
    expect(rendered).toContain("Declared parallel sections: 2 branches");
    expect(rendered).not.toContain("swarm ·");
    h.component.handleInput("enter");
    const full = scrollAll(h.component);
    expect(full).toContain("Scan source");
    expect(full).toContain("Dynamic program outline");
    expect(full).toContain("parallel cap 3");
    expect(normalizeRendered(full)).toContain("Parallel branches (runtime limits and resource claims still apply)");
    expect(full).toContain("├─ fast");
    expect(full).toContain("├─ slow");
    expect(full).toContain("Joins after all prerequisites");
    h.component.handleInput("escape");
    await pending;
    expect(decide).not.toHaveBeenCalled();
  });

  it("shows title, concurrency and budget changes against the selected previous version", async () => {
    const h = context();
    const current = prepared();
    current.proposal.objective = JSON.stringify({ ...JSON.parse(current.proposal.objective), objective: "adjust concurrency to one",
      limits: { steps: 12, parallel: 1, attempts: 2, seconds: 600, fills: 1 } });
    const previous = prepared();
    const pending = showWorkflowPreview(h.ctx, current, { alive: () => true, decide: vi.fn(async () => {}),
      saveTemplate: vi.fn(), modify: vi.fn(), previous });
    h.component.handleInput("enter");
    const comparison = scrollAll(h.component);
    expect(normalizeRendered(comparison)).toContain("Title: inspect loader → adjust concurrency to one");
    expect(comparison).toContain("parallel cap: 3 → 1");
    expect(comparison).toContain("step cap: 12 → 12");
    expect(comparison).toContain("attempt cap: 2 → 2");
    expect(comparison).toContain("time cap (seconds): 300 → 600");
    h.component.handleInput("escape");
    await pending;
  });

  it("starts only after the explicit Start execution action is selected", async () => {
    const h = context();
    const decide = vi.fn(async () => {});
    const pending = showWorkflowPreview(h.ctx, prepared(), { alive: () => true, decide, saveTemplate: vi.fn(), modify: vi.fn() });
    for (let i = 0; i < 5; i++) h.component.handleInput("right");
    h.component.handleInput("enter");
    await pending;
    expect(decide).toHaveBeenCalledTimes(1);
    expect(decide).toHaveBeenCalledWith("start");
  });

  it("routes detail scrolling and actions through separate callbacks", async () => {
    const h = context();
    const saveTemplate = vi.fn(async () => {}), modify = vi.fn(async () => {}), decide = vi.fn(async () => {});
    const pending = showWorkflowPreview(h.ctx, prepared(), { alive: () => true, decide, saveTemplate, modify });
    h.component.handleInput("enter");
    expect(normalizeRendered(scrollAll(h.component))).toContain("Dynamic program outline");
    h.component.handleInput("escape");
    await pending;
    expect(modify).not.toHaveBeenCalled();
    expect(saveTemplate).not.toHaveBeenCalled();
    expect(decide).not.toHaveBeenCalled();
  });

  it("confirms source scope only after explicit confirmation; Escape cancels and parent preview remains available", async () => {
    const h = context();
    const pending = confirmWorkflowScope(h.ctx, "Approve source only", "scope\nsecond line", () => true);
    expect(h.custom).toHaveBeenCalledTimes(1);
    expect(h.component.render(48).join("\n")).toContain("Default is Cancel");
    h.component.handleInput("enter");
    await expect(pending).resolves.toBe(false);
    const second = confirmWorkflowScope(h.ctx, "Start", "scope", () => true);
    h.component.handleInput("left");
    h.component.handleInput("enter");
    await expect(second).resolves.toBe(true);

    const previewHarness = context();
    const preview = showWorkflowPreview(previewHarness.ctx, prepared(), {
      alive: () => true,
      decide: async action => {
        if (action === "approve-source") await confirmWorkflowScope(previewHarness.ctx, "Approve source only", workflowScopeText(prepared()), () => true);
      }, saveTemplate: vi.fn(), modify: vi.fn(),
    });
    for (let index = 0; index < 3; index++) previewHarness.component.handleInput("right");
    previewHarness.component.handleInput("enter");
    await new Promise(resolve => setImmediate(resolve));
    expect(previewHarness.custom).toHaveBeenCalledTimes(2);
    previewHarness.component.handleInput("left");
    previewHarness.component.handleInput("enter");
    await new Promise(resolve => setImmediate(resolve));
    expect(previewHarness.component.render(48)[0]).toBe("Dynamic prepared preview · not started");
    previewHarness.component.handleInput("escape");
    await preview;
  });

  it("uses standard RPC select and confirmation without invoking custom UI", async () => {
    const h = context("rpc");
    h.confirm.mockResolvedValueOnce(true);
    await expect(confirmWorkflowScope(h.ctx, "Start", "Readable scope", () => true)).resolves.toBe(true);
    expect(h.confirm).toHaveBeenCalledWith("Start", "Readable scope");
    expect(h.custom).not.toHaveBeenCalled();
    const decide = vi.fn(async () => {});
    const pending = showWorkflowPreview(h.ctx, prepared(), { alive: () => true, decide, saveTemplate: vi.fn(), modify: vi.fn() });
    await pending;
    expect(h.select).toHaveBeenCalled();
    expect(h.custom).not.toHaveBeenCalled();
  });

  it("uses bilingual labels and refuses stale UI completion", async () => {
    setLanguage("zh");
    try {
      const h = context();
      let alive = true;
      const decide = vi.fn(async () => {});
      const pending = showWorkflowPreview(h.ctx, prepared(), { alive: () => alive, decide, saveTemplate: vi.fn(), modify: vi.fn() });
      expect(h.component.render(48).join("\n")).toContain("尚未执行");
      alive = false;
      h.component.handleInput("enter");
      await pending;
      expect(decide).not.toHaveBeenCalled();
      const rpc = context("rpc");
      await confirmWorkflowScope(rpc.ctx, "批准来源", "范围", () => false).then(value => expect(value).toBe(false));
      expect(rpc.confirm).not.toHaveBeenCalled();
    } finally { setLanguage("en"); }
  });
});
