import { linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CustomEditor, ProjectTrustStore, formatSkillsForPrompt, type NormalizedBuildSystemPromptOptions, type ExtensionContext, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { CombinedAutocompleteProvider, getKeybindings, KeybindingsManager, TUI_KEYBINDINGS, setKeybindings, visibleWidth, type AutocompleteProvider } from "@earendil-works/pi-tui";
import { createContextualSlashMenu } from "../src/ui/contextual-slash.js";
import { slashQuery, visibleSkills, type SlashRole } from "../src/ui/slash-candidates.js";
import { readSkillHeader } from "../src/ui/slash-skill-metadata.js";
import { resetLanguage, setLanguage } from "../src/i18n.js";

const original = getKeybindings();
afterEach(() => { setKeybindings(original); resetLanguage(); });
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const skill = (name: string, scope: "user" | "project" | "temporary" = "user") => ({
  source: "skill" as const, name: `skill:${name}`, description: "public",
  sourceInfo: { scope, path: `/skills/${name}/SKILL.md`, source: "local", origin: "top-level" as const },
});
const metadata = (commands: ReturnType<typeof skill>[]) => ({
  skills: commands.map(c => ({ name: c.name.slice(6), description: "public", filePath: c.sourceInfo.path,
    sourceInfo: c.sourceInfo, baseDir: "/skills", disableModelInvocation: c.name === "skill:manual" })),
  selectedTools: ["read"], hiddenTools: [], sections: {},
} as unknown as NormalizedBuildSystemPromptOptions);
const prompt = (options: NormalizedBuildSystemPromptOptions) => `<skills>
${formatSkillsForPrompt(options.skills).trim()}
</skills>`;

function setup(remap: boolean | "conflict" = false, start = true) {
  const kb = new KeybindingsManager({ ...TUI_KEYBINDINGS, "app.message.followUp": { defaultKeys: "alt+enter", description: "follow-up" } }, remap ? { "tui.input.tab": remap === "conflict" ? "ctrl+c" : "ctrl+n", "tui.select.confirm": "ctrl+y" } : {});
  setKeybindings(kb);
  type Factory = ReturnType<ExtensionContext["ui"]["getEditorComponent"]>;
  let factory: Factory;
  const notify = vi.fn();
  const setEditorComponent = vi.fn((value: Factory) => { factory = value; });
  const state = {
    enabled: true, trusted: false, session: "one", roles: [{ name: "Explore", source: "builtin" }] as SlashRole[],
    commands: [skill("lint"), skill("manual")], prompt: "", tools: ["read"],
  };
  const ctx = {
    mode: "tui", hasUI: true, cwd: "/work", isProjectTrusted: () => state.trusted,
    getSystemPrompt: () => state.prompt, sessionManager: { getSessionId: () => state.session },
    ui: { getEditorComponent: () => factory, setEditorComponent, notify },
  } as unknown as ExtensionContext;
  let capture: ((event: { systemPromptOptions: NormalizedBuildSystemPromptOptions }, current: ExtensionContext) => void) | undefined;
  const pi = { getActiveTools: () => state.tools, getCommands: () => state.commands, on: (_name: string, callback: typeof capture) => {
    capture = callback; return () => { capture = undefined; };
  } } as unknown as Pick<ExtensionAPI, "getCommands" | "getActiveTools" | "on">;
  function publish(options = metadata(state.commands)) {
    state.prompt = prompt(options);
    capture?.({ systemPromptOptions: options }, ctx);
  }
  const menu = createContextualSlashMenu(pi);
  const deps = { enabled: () => state.enabled, roles: () => state.roles };
  const submit = vi.fn();
  const follow = vi.fn();
  const install = () => menu.install(ctx, deps);
  const native = new CombinedAutocompleteProvider([
    { name: "model" }, { name: "agent", getArgumentCompletions: () => [{ label: "exact", value: "exact" }] },
    { name: "skill:lint" }, { name: "skill:manual" },
  ], "/work");
  const id = (s: string) => s;
  function create(provider: AutocompleteProvider = native) {
    const editor = factory!({ requestRender: vi.fn(), terminal: { rows: 24, columns: 60 } } as never,
      { borderColor: id, selectList: { selectedPrefix: id, selectedText: id, description: id, scrollInfo: id, noMatch: id } }, kb as Parameters<NonNullable<Factory>>[2]) as CustomEditor;
    editor.onSubmit = submit;
    editor.onAction("app.message.followUp", follow);
    editor.setAutocompleteProvider(provider);
    return editor;
  }
  install();
  const editor = create();
  if (start) publish();
  const type = async (s: string) => { for (const c of s) editor.handleInput(c); await tick(); };
  const key = async (s: string) => { editor.handleInput(s); await tick(); };
  const screen = () => editor.render(60).join("\n");
  return { publish, create, install, menu, ctx, state, pi, setEditorComponent, notify, editor, key, type, screen, native, submit, follow };
}

describe("contextual slash: Pi editor", () => {
  it("leaves earlier and later editors alone, releases its own slot, and skips inactive hosts", () => {
    const h = setup();
    h.install();
    const other = vi.fn();
    h.setEditorComponent(other);
    h.menu.dispose();
    expect(h.ctx.ui.getEditorComponent()).toBe(other);
    setLanguage("zh"); h.install();
    expect(h.notify.mock.calls[0][0]).toContain("占用");
    h.setEditorComponent(undefined);
    h.state.enabled = false; h.install();
    expect(h.ctx.ui.getEditorComponent()).toBeUndefined();
    h.state.enabled = true; h.ctx.mode = "rpc"; h.install();
    expect(h.ctx.ui.getEditorComponent()).toBeUndefined();
    h.ctx.mode = "tui"; h.install(); h.menu.dispose(); h.menu.dispose();
    expect(h.ctx.ui.getEditorComponent()).toBeUndefined();
  });

  it.each(["你让", "please ", "  ", "第一行\n"]) ("opens body only after %j", async prefix => {
    const h = setup(); h.editor.setText(prefix); await h.type("/");
    expect(h.screen()).toContain("@Explore");
    expect(h.screen()).toContain("Browse skills");
    expect(h.screen()).not.toMatch(/model|manual|agent/);
    await h.key("\x1b"); expect(h.editor.getText()).toBe(prefix + "/");
    expect(h.screen()).not.toContain("@Explore"); expect(h.submit).not.toHaveBeenCalled();
  });

  it("preserves right-side text, wide offsets and the native undo unit", async () => {
    const h = setup(); h.editor.setText("你让看日志");
    for (let i = 0; i < 3; i++) await h.key("\x1b[D");
    await h.type("/Ex"); expect(h.editor.getText()).toBe("你让/Ex看日志");
    await h.key("\r"); expect(h.editor.getText()).toBe("你让@Explore看日志");
    expect(h.editor.getCursor()).toEqual({ line: 0, col: 10 });
    await h.key("\x1f"); expect(h.editor.getText()).toBe("你让/Ex看日志");
    expect(h.editor.getCursor()).toEqual({ line: 0, col: 5 });
    expect(h.submit).not.toHaveBeenCalled();
  });

  it("supports remapped confirmation, Tab, shortcuts, follow-up and repeated insertion", async () => {
    const h = setup(true); await h.type("你让/Ex");
    h.editor.onExtensionShortcut = data => data === "\x19";
    await h.key("\x19"); expect(h.editor.getText()).toBe("你让/Ex");
    h.editor.onExtensionShortcut = undefined;
    await h.key("\x19"); await h.type("用/skill:li"); await h.key("\x0e");
    await h.type("再问/E"); await h.key("\x1b\r");
    expect(h.editor.getText()).toBe("你让@Explore用@skill:lint再问@Explore");
    expect(h.submit).not.toHaveBeenCalled(); expect(h.follow).not.toHaveBeenCalled();
  });

  it.each(["", "你让", "  "])("browses continuously without submitting at %j", async prefix => {
    const h = setup(); await h.type(prefix + "/li"); expect(h.screen()).not.toContain("skill:lint");
    h.editor.setText(""); await h.type(prefix + "/ski"); await h.key("\t");
    expect(h.editor.getText()).toBe(prefix + "/skill:");
    expect(h.screen()).toContain(prefix ? "@skill:lint" : "skill:manual");
    await h.type("li"); await h.key("\r");
    if (prefix) { expect(h.editor.getText()).toBe(prefix + "@skill:lint"); expect(h.submit).not.toHaveBeenCalled(); }
    else expect(h.submit).toHaveBeenCalledTimes(1);
  });

  it("keeps a native bare-name match and hides only skill commands", async () => {
    const h = setup();
    h.editor.setAutocompleteProvider(new CombinedAutocompleteProvider([
      { name: "skill:lint" }, { name: "lint", description: "skill:lint compatible" }, { name: "winter-lint" },
    ], "/work"));
    await h.type("/lint"); expect(h.screen()).toContain("→ lint");
    expect(h.screen()).toContain("winter-lint"); expect(h.screen()).not.toContain("@skill:");
    await h.key("\r"); expect(h.submit).toHaveBeenCalledWith("/lint");
  });

  it("keeps the surrounding text and single-choice undo while browsing in Chinese", async () => {
    const h = setup(); setLanguage("zh"); h.editor.setText("请用处理");
    await h.key("\x1b[D"); await h.key("\x1b[D"); await h.type("/ski");
    expect(h.screen()).toContain("浏览技能"); await h.key("\t");
    expect(h.editor.getText()).toBe("请用/skill:处理"); expect(h.screen()).toContain("@skill:lint");
    await h.key("\x1b"); await h.key("\x1f"); expect(h.editor.getText()).toBe("请用/ski处理");
    expect(h.submit).not.toHaveBeenCalled();
  });

  it("keeps native default, arguments and actions, and does not submit a leading mention", async () => {
    const h = setup(); await h.type("/");
    expect(h.screen()).toMatch(/→ model[\s\S]*agent[\s\S]*Browse skills/);
    expect(h.screen()).not.toContain("skill:lint");
    await h.key("\r"); expect(h.submit).toHaveBeenCalledTimes(1);
    await h.type("/agent "); expect(h.screen()).toContain("exact"); expect(h.screen()).not.toContain("@Explore");
    h.editor.setText(""); await h.type("/Ex"); await h.key("\r");
    expect(h.editor.getText()).toBe("@Explore"); expect(h.submit).toHaveBeenCalledTimes(1);
  });

  it("ignores paste, paths, no match and stale queries; refreshes the final provider", async () => {
    const h = setup(); await h.key("\x1b[200~你让/Ex\x1b[201~"); expect(h.screen()).not.toContain("@Explore");
    h.editor.setText(""); await h.type("你让/zzz"); expect(h.screen()).not.toContain("@Explore");
    h.editor.setText(""); await h.type("please /tmp/a"); expect(h.screen()).not.toContain("@Explore");
    h.editor.setText(""); let finish!: () => void;
    const delayed = new Promise<null>(resolve => { finish = () => resolve(null); });
    h.editor.setAutocompleteProvider({ getSuggestions: () => delayed, applyCompletion: vi.fn() });
    await h.type("你让/"); await h.key("\x1b[D"); finish(); await tick();
    expect(h.screen()).not.toContain("@Explore");
    h.editor.setAutocompleteProvider(h.native); h.editor.setText(""); await h.type("你让/");
    expect(h.screen()).toContain("@Explore"); h.state.session = "two"; await h.key("\r");
    expect(h.editor.getText()).toBe("你让/"); expect(h.submit).not.toHaveBeenCalled();
    h.editor.setText(""); await h.type("你让/Ex"); h.state.roles = []; await h.key("\r");
    expect(h.editor.getText()).toBe("你让/Ex");
  });

  it("drops slow results after edits, cancellation and disposal without submitting", async () => {
    const h = setup();
    const finish: Array<() => void> = [];
    h.editor.setAutocompleteProvider({
      getSuggestions: () => new Promise(resolve => finish.push(() => resolve(null))), applyCompletion: vi.fn(),
    });
    await h.type("你让/E"); await h.key("\r");
    expect(h.submit).not.toHaveBeenCalled();
    finish[1](); await tick(); expect(h.editor.getText()).toBe("你让@Explore");
    h.editor.setText(""); await h.type("你让/");
    await h.key("\x1b"); finish[0](); await tick(); expect(h.screen()).not.toContain("@Explore");
    await h.type("Ex"); h.menu.dispose(); finish.at(-1)!(); await tick();
    expect(h.screen()).not.toContain("@Explore"); expect(h.editor.getText()).toBe("你让/Ex");
  });

  it("keeps a provider's file rows and native selection by identity", async () => {
    const h = setup();
    const file = { value: "@Explore", label: "@Explore" };
    const applyCompletion = vi.fn<AutocompleteProvider["applyCompletion"]>(() => ({ lines: ["file selected"], cursorLine: 0, cursorCol: 13 }));
    h.editor.setAutocompleteProvider({ getSuggestions: async () => ({ prefix: "@", items: [file] }), applyCompletion });
    await h.type("@"); await new Promise(resolve => setTimeout(resolve, 50)); await h.key("\t");
    expect(applyCompletion.mock.calls[0]?.[3]).toBe(file);
    expect(h.editor.getText()).toBe("file selected");
  });

  it.each(["你让/", "/"]) ("shows full identity and localized controls at 60 columns: %s", async prefix => {
    const h = setup(); const long = "长".repeat(36);
    h.state.roles = ["甲", "乙"].map(end => ({ name: long + end, source: "global" }));
    await h.type(prefix);
    if (prefix === "/") for (let i = 0; i < 2; i++) await h.key("\x1b[B");
    expect(h.screen().replaceAll("\n", "")).toContain(long + "甲");
    expect(h.screen()).toContain("Role · global"); await h.key("\x1b[B"); setLanguage("zh");
    expect(h.screen().replaceAll("\n", "")).toContain(long + "乙"); expect(h.screen()).toContain("角色 · 全局");
    expect(h.screen()).toContain("取消"); expect(h.editor.render(60).every(line => visibleWidth(line) <= 60)).toBe(true);
    await h.key("\x1b"); expect(h.editor.getText()).toBe(prefix);
  });
});

describe("slash candidate boundaries", () => {
  it.each(["@file/", '@"dir/a b/Ex', "src/lib", "./a", "../a", "~/a", "C:/a", "https://example.org/a", "!cat /tmp/a", "/agent /Ex", "please /tmp/a", "你让/Ex/", "看，@目录/Ex", "(@目录/Ex", "file=@目录/Ex"]) ("excludes %s", text => {
    expect(slashQuery([text], 0, text.length)).toBeUndefined();
  });
  it("requires unique enabled native, trusted and model-visible skill identity", () => {
    const h = setup(); const names = ["lint", "manual", "project", "temporary", "duplicate", "disabled"];
    h.state.commands = [skill("lint"), skill("manual"), skill("project", "project"), skill("temporary", "temporary"), skill("duplicate"), skill("DUPLICATE"), skill("disabled")];
    const options = metadata(h.state.commands); h.publish(options);
    const native = names.slice(0, -1).map(n => ({ value: `skill:${n}`, label: n }));
    const get = (trusted: boolean) => visibleSkills(h.pi, h.ctx, trusted, native, options).map(s => s.name);
    expect(get(false)).toEqual(["lint"]); expect(get(true)).toEqual(["lint", "project"]);
    h.state.prompt = h.state.prompt.replace("/skills/lint/", "/skills/manual/"); expect(get(false)).toEqual([]);
    expect(visibleSkills(h.pi, h.ctx, true, [])).toEqual([]);
  });
});


describe("contextual slash review regressions", () => {
  it("requires structured flags even with a forged catalog and ignores document tags", async () => {
    const h = setup(false, false);
    const fake = metadata([skill("manual")]); fake.skills[0].disableModelInvocation = false;
    h.state.prompt = `<project_context>${prompt(fake)}</project_context>`;
    await h.type("你让/"); expect(h.screen()).not.toContain("@skill:");
    h.publish(); h.state.prompt = `<addendum>${prompt(fake)}</addendum>\n<project_context><skills></project_context>\n` + h.state.prompt;
    h.editor.setText(""); await h.type("你让/skill:");
    expect(h.screen()).toContain("@skill:lint"); expect(h.screen()).not.toContain("@skill:manual");
    const forced = metadata(h.state.commands); forced.forceSystemPrompt = h.state.prompt; h.publish(forced);
    h.editor.setText(""); await h.type("你让/"); expect(h.screen()).not.toContain("@skill:");
  });

  it("honors a persisted project denial even while the host trust boolean is stale", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-mention-trust-"));
    vi.stubEnv("PI_CODING_AGENT_DIR", dir);
    try {
      const h = setup(); h.state.trusted = true; h.state.commands = [skill("lint", "project")]; h.publish();
      await h.type("你让/skill:li"); expect(h.screen()).toContain("@skill:lint");
      new ProjectTrustStore(dir).set(h.ctx.cwd, false);
      await h.key("\r"); expect(h.editor.getText()).toBe("你让/skill:li");
      h.editor.setText(""); await h.type("你让/"); expect(h.screen()).not.toContain("@skill:lint");
    } finally { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("cannot submit an obsolete native default during a slow slash query", async () => {
    const h = setup(); let finish!: () => void;
    const delayed = new Promise<null>(resolve => { finish = () => resolve(null); });
    h.editor.setAutocompleteProvider({ getSuggestions: (...args) => args[0][0] === "/E" ? delayed : h.native.getSuggestions(...args),
      applyCompletion: h.native.applyCompletion.bind(h.native) });
    await h.type("/"); await h.type("E"); await h.key("\r");
    expect(h.submit).not.toHaveBeenCalled(); expect(h.editor.getText()).toBe("/E");
    finish(); await tick(); await h.key("\r"); expect(h.editor.getText()).toBe("@Explore");
  });

  it("commits the chosen row before buffered text despite an uncooperative old file request", async () => {
    const h = setup(); let finish!: () => void;
    const delayed = new Promise<null>(resolve => { finish = () => resolve(null); });
    const file = vi.fn();
    h.editor.setAutocompleteProvider({ getSuggestions: (...args) => {
      if (args[0][0] === "/skill:") return h.native.getSuggestions(...args);
      if (args[3].force) file();
      return delayed;
    }, applyCompletion: vi.fn() });
    await h.type("@"); await new Promise(resolve => setTimeout(resolve, 45));
    await h.type(" 你让/Ex"); h.editor.handleInput("\r"); h.editor.handleInput("看"); await tick();
    finish(); await tick(); expect(h.editor.getText()).toBe("@ 你让@Explore看");
    expect(file).not.toHaveBeenCalled(); expect(h.submit).not.toHaveBeenCalled();
  });

  it("defers pending Enter, cancels without interrupt or lost typing, and forwards an empty result", async () => {
    for (const mode of ["cancel", "empty", "removed"] as const) {
      const h = setup(); let finish!: () => void;
      const delayed = new Promise<null>(resolve => { finish = () => resolve(null); });
      h.editor.setAutocompleteProvider({ getSuggestions: () => delayed, applyCompletion: vi.fn() });
      h.editor.onEscape = vi.fn(); await h.type(mode === "empty" ? "你让/zzz" : "你让/Ex");
      await h.key("\r"); expect(h.submit).not.toHaveBeenCalled();
      if (mode === "cancel") { await h.type("后"); await h.key("\x1b"); expect(h.editor.onEscape).not.toHaveBeenCalled(); }
      if (mode === "removed") h.state.roles = [];
      finish(); await tick(); expect(h.submit).toHaveBeenCalledTimes(mode === "empty" ? 1 : 0);
      if (mode === "cancel") expect(h.editor.getText()).toBe("你让/Ex后");
    }
  });

  it("does not wedge input when remapped Tab conflicts with copy", async () => {
    const h = setup("conflict"); await h.type("你让/Ex"); await h.key("\x19"); await h.type("后");
    expect(h.editor.getText()).toBe("你让/Ex后"); expect(h.notify).toHaveBeenCalled(); expect(h.submit).not.toHaveBeenCalled();
  });

  it("routes wheel, press and click in body coordinates to the same undo transaction", async () => {
    const h = setup(); await h.type("你让/");
    const y = h.editor.render(60).findIndex(line => line.includes("@Explore"));
    const mouse = { x: 4, y, width: 60, height: 24, screenX: 4, screenY: y, shift: false, alt: false, ctrl: false, button: "left" as const };
    expect(h.editor.handleMouse({ ...mouse, type: "wheel", wheelDelta: 1 })?.handled).toBe(true);
    expect(h.screen()).toContain("→ /skill:");
    h.editor.handleMouse({ ...mouse, type: "press" }); h.editor.handleMouse({ ...mouse, type: "click" });
    await tick(); expect(h.editor.getText()).toBe("你让@Explore"); await h.key("\x1f");
    expect(h.editor.getText()).toBe("你让/"); expect(h.submit).not.toHaveBeenCalled();
  });

  it.each(["\r", "\t", "\x1b\r", "\x1b"])("consumes the picker key when readiness is lost: %j", async key => {
    const h = setup(); h.editor.onEscape = vi.fn(); await h.type("你让/Ex");
    expect(h.screen()).toContain("→ @Explore"); h.state.enabled = false; await h.key(key);
    expect(h.editor.getText()).toBe("你让/Ex"); expect(h.screen()).not.toContain("→ @Explore");
    expect(h.submit).not.toHaveBeenCalled(); expect(h.follow).not.toHaveBeenCalled();
    expect(h.editor.onEscape).not.toHaveBeenCalled();
    await h.type("后"); await h.key("\r"); expect(h.submit).toHaveBeenCalledWith("你让/Ex后");
  });

  it("captures viewport paging only while a body or native list is visible", async () => {
    const h = setup(); expect(h.editor.capturesViewportInput).toBe(false);
    await h.type("你让/"); expect(h.editor.capturesViewportInput).toBe(true);
    await h.key("\x1b[6~"); expect(h.screen()).toContain("→ /skill:");
    await h.key("\x1b[5~"); expect(h.screen()).toContain("→ @Explore");
    await h.key("\x1b"); expect(h.editor.capturesViewportInput).toBe(false);
    h.editor.setText(""); await h.type("/"); expect(h.editor.capturesViewportInput).toBe(true);
    await h.key("\x1b"); expect(h.editor.capturesViewportInput).toBe(false);
  });

  it("accepts another role immediately after a Chinese enumeration comma", async () => {
    const h = setup(); await h.type("你让@Explore、/Ex"); expect(h.screen()).toContain("→ @Explore");
    await h.key("\r"); expect(h.editor.getText()).toBe("你让@Explore、@Explore");
    expect(h.submit).not.toHaveBeenCalled();
  });

  it.each(["请 @Explore，再让/", "参见 https://x/a，请让/"]) ("honors Chinese punctuation after paths: %s", async text => {
    const h = setup(); h.editor.setText(text.slice(0, -1)); await h.type("/"); expect(h.screen()).toContain("@Explore");
  });
  it.each(["!cat /", "/agent /"]) ("excludes multiline leading whitespace and %s", text => {
    expect(slashQuery([" ", text], 1, text.length)).toBeUndefined();
  });
});


describe("cold skill metadata and generation fences", () => {
  function cold() {
    const h = setup(false, false);
    const dir = mkdtempSync(join(tmpdir(), "pi-cold-skill-"));
    Object.assign(h.ctx, { model: { id: "test", name: "test", provider: "local" } });
    const header = (name: string, manual: boolean) => `---\r\nname: ${name}\r\ndescription: public\r\ndisable-model-invocation: ${manual}\r\n---`;
    for (const c of h.state.commands) {
      const name = c.name.slice(6); mkdirSync(join(dir, name)); c.sourceInfo.path = join(dir, name, "SKILL.md");
      writeFileSync(c.sourceInfo.path, header(name, name === "manual") + "\nNOT_METADATA");
    }
    const options = metadata(h.state.commands);
    const tail = "\n\n<model>\nYou are powered by the model test (provider: local).\n</model>\n\n<cwd>\n/work\n</cwd>";
    h.state.prompt = "preamble\n\n" + prompt(options) + tail;
    const native = h.state.commands.map(c => ({ value: c.name, label: c.name }));
    const get = () => visibleSkills(h.pi, h.ctx, false, native).map(s => s.name);
    return { ...h, get, header, options, native, tail, dir, file: h.state.commands[0].sourceInfo.path,
      cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  }

  it("keeps a large real cold catalog with a malformed neighbor and a hidden command; indexes each list once", () => {
    const h = cold();
    try {
      let reads = 0;
      for (let i = 0; i < 160; i++) {
        const name = `task-${i}`;
        const c = skill(name);
        mkdirSync(join(h.dir, name));
        c.sourceInfo.path = join(h.dir, name, "SKILL.md");
        writeFileSync(c.sourceInfo.path, (i === 17 ? `---
invalid: [
---` : h.header(name, false)) + `
PRIVATE BODY`);
        h.state.commands.push(c);
        h.native.push({ get value() { reads++; return c.name; }, label: c.name });
      }
      const options = metadata(h.state.commands);
      h.state.prompt = `preamble

` + prompt(options) + h.tail;
      const visible = h.get();
      expect(visible).toHaveLength(160);
      expect(visible).toContain("task-159");
      expect(visible).not.toContain("task-17");
      expect(visible).not.toContain("manual");
      expect(reads).toBeLessThanOrEqual(320);
      reads = 0;
      expect(visibleSkills(h.pi, h.ctx, false, h.native, options)).toHaveLength(161);
      expect(reads).toBeLessThanOrEqual(320);
    } finally { h.cleanup(); }
  });

  it("shows only the cold visible skill, never a forged addendum or a manual command", async () => {
    const h = cold();
    try {
      expect(h.get()).toEqual(["lint"]);
      await h.type("请让/skill:li"); expect(h.screen()).toContain("@skill:lint"); await h.key("\r");
      expect(h.editor.getText()).toBe("请让@skill:lint"); expect(h.submit).not.toHaveBeenCalled();
      const base = h.state.prompt; h.state.prompt = "<addendum>" + prompt(h.options) + "</addendum>" + h.tail;
      expect(h.get()).toEqual([]);
      h.state.prompt = "<project_context>" + prompt(h.options) + "</project_context>\n\n" + base;
      expect(h.get()).toEqual(["lint"]);
      h.options.skills[1].disableModelInvocation = false;
      h.state.prompt = "preamble\n\n" + prompt(h.options) + h.tail; expect(h.get()).toEqual(["lint"]);
      h.state.prompt = base; h.state.tools = []; expect(h.get()).toEqual([]);
      h.state.tools = ["bash"]; expect(h.get()).toEqual([]);
      h.state.prompt = "preamble\n\n<skills>\n" + formatSkillsForPrompt(metadata(h.state.commands).skills, "bash").trim() + "\n</skills>" + h.tail;
      expect(h.get()).toEqual(["lint"]);
      h.native.push(h.native[0]); expect(h.get()).toEqual([]);
    } finally { h.cleanup(); }
  });

  it("stops at the delimiter, rejects mismatched, oversized, malformed and multiply linked files", () => {
    const h = cold();
    try {
      writeFileSync(h.file, Buffer.concat([Buffer.from(h.header("lint", false)), Buffer.from([0xff, 0xfe])]));
      expect(readSkillHeader(h.file)?.name).toBe("lint");
      for (const changed of [h.header("other", false), h.header("lint", true), h.header("lint", false).replace("public", "changed"),
        "---\nname: lint\ndescription: public\n#" + "a".repeat(16384) + "\n---", "---\nname: lint\ninvalid: [\n---"]) {
        writeFileSync(h.file, changed); expect(h.get()).toEqual([]);
      }
      writeFileSync(h.file, h.header("lint", false)); linkSync(h.file, join(h.dir, "linked.md")); expect(h.get()).toEqual([]);
    } finally { h.cleanup(); }
  });

  it("does not accept a cold skill that became manual while selected", async () => {
    const h = cold();
    try {
      await h.type("请让/skill:li"); expect(h.screen()).toContain("@skill:lint"); writeFileSync(h.file, h.header("lint", true));
      await h.key("\r"); expect(h.editor.getText()).toBe("请让/skill:li"); expect(h.submit).not.toHaveBeenCalled();
    } finally { h.cleanup(); }
  });

  it.each(["/", "  /"])("does not interrupt or submit during the very first slow query: %s", async prefix => {
    const h = setup(); let finish!: () => void; const pending = new Promise<null>(resolve => { finish = () => resolve(null); });
    h.editor.setAutocompleteProvider({ getSuggestions: () => pending, applyCompletion: vi.fn() }); h.editor.onEscape = vi.fn();
    await h.type(prefix); await h.key("\r"); await h.key("\x1b"); finish(); await tick();
    expect(h.editor.onEscape).not.toHaveBeenCalled(); expect(h.submit).not.toHaveBeenCalled();
    expect(h.editor.getText()).toBe(prefix); expect(h.screen()).not.toContain("@Explore");
  });

  it.each(["reader", "prompt", "generation", "replace"])("discards pending skill confirmation on %s loss", async mode => {
    const h = setup(); let finish!: () => void;
    const pending = new Promise<null>(resolve => { finish = () => resolve(null); });
    h.editor.setAutocompleteProvider({ getSuggestions: async (...args) => { await pending; return h.native.getSuggestions(...args); }, applyCompletion: vi.fn() });
    await h.type("请让/skill:li"); await h.key("\r");
    if (mode === "reader") h.state.tools = [];
    if (mode === "prompt") h.state.prompt = "none";
    if (mode === "generation") h.publish();
    if (mode === "replace") h.editor.setAutocompleteProvider(h.native);
    finish(); await tick(); expect(h.submit).not.toHaveBeenCalled(); expect(h.editor.getText()).toBe("请让/skill:li");
  });

  it("does not mistake a leading-space slash with a stray @ for a command or a file", async () => {
    const h = setup(); await h.type("  /agent x@ "); expect(h.screen()).not.toContain("exact");
    h.editor.setText(""); await h.type("  /@agent"); expect(h.screen()).not.toContain("→ agent");
  });
});
