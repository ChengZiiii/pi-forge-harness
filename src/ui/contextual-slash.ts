import { CustomEditor, getAgentDir, type ExtensionAPI, type ExtensionContext, type NormalizedBuildSystemPromptOptions } from "@earendil-works/pi-coding-agent";
import { currentTrust } from "../effective-roles.js";
import {
  decodePrintableKey, Editor, SelectList, wrapTextWithAnsi,
  type AutocompleteItem, type AutocompleteProvider, type TuiMouseEvent, type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { t } from "../i18n.js";
import {
  matchesQuery, mentionDescription, mentionText, slashQuery, visibleSkills,
  type Mention, type SlashRole,
} from "./slash-candidates.js";

export interface SlashMenuDependencies {
  /** Live main-session readiness, including declaration compatibility. */
  enabled(): boolean;
  /** Same effective snapshot as Agent; return [] if the tool is unavailable. */
  roles(): readonly SlashRole[];
}

type Commands = Pick<ExtensionAPI, "getCommands" | "getActiveTools">;
type EditorFactory = NonNullable<ReturnType<ExtensionContext["ui"]["getEditorComponent"]>>;
interface Choice {
  item: Mention;
  browse?: boolean;
  scope: string;
  text: string;
  line: number;
  col: number;
  start: number;
  skills: AutocompleteItem[];
  generation?: NormalizedBuildSystemPromptOptions;
  identity?: string;
}

// Pi serializes autocomplete requests. A provider ignoring AbortSignal must not
// block a later, explicitly selected completion behind its obsolete promise.
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T | null> {
  return new Promise((resolve, reject) => {
    const abort = () => resolve(null);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

function editorFactory(pi: Commands, ctx: ExtensionContext, deps: SlashMenuDependencies, active: () => boolean,
  metadata: () => NormalizedBuildSystemPromptOptions | undefined): EditorFactory {
  return (tui, theme, kb) => {
    // Pi exposes no selected item for its slash list. Number only our rows and
    // use the selected-text theme callback for *display*, never for dispatch.
    let highlighted = "";
    const selectList = { ...theme.selectList, selectedText: (text: string) => {
      highlighted = text;
      return theme.selectList.selectedText(text);
    } };
    return new class extends CustomEditor {
      private readonly choices = new WeakMap<AutocompleteItem, Choice>();
      private nativeRows: AutocompleteItem[] = [];
      private nativeText?: string;
      private nativePending = false;
      private provider?: AutocompleteProvider;
      private body?: SelectList;
      private bodyTop = 0;
      private bodyHeight = 0;
      private request?: AbortController;
      private waiting: string[] = [];
      private single?: AutocompleteItem;
      private buffered: string[] = [];
      private appliedMention = false;

      private scope(): string | undefined {
        if (!active()) return;
        return JSON.stringify([ctx.sessionManager.getSessionId(), ctx.cwd, currentTrust(ctx, getAgentDir())]);
      }

      private candidates(skills: AutocompleteItem[]): Mention[] {
        const trusted = currentTrust(ctx, getAgentDir()) === true;
        const roles: Mention[] = deps.roles().filter(r => trusted || r.source !== "project")
          .map(({ name, source }) => ({ name, source, kind: "role" }));
        return [...roles, ...visibleSkills(pi, ctx, trusted, skills, metadata())];
      }

      private skillIdentity(): string {
        return JSON.stringify([
          pi.getActiveTools().filter(t => t === "read" || t === "bash"),
          metadata()?.skills.map(s => [s.name, s.filePath, s.description, s.disableModelInvocation]),
          pi.getCommands().filter(c => c.source === "skill").map(c => [c.name, c.description, c.sourceInfo.path, c.sourceInfo.scope]),
        ]);
      }

      private async rows(lines: string[], line: number, col: number, signal: AbortSignal, numbered: boolean) {
        const scope = this.scope();
        const text = lines.join("\n");
        const query = slashQuery(lines, line, col);
        if (!scope || !query || !this.provider) return [];
        const skills = (await untilAborted(this.provider.getSuggestions(["/skill:"], 0, 7, { signal }), signal))?.items ?? [];
        const cursor = this.getCursor();
        if (signal.aborted || scope !== this.scope() || text !== this.getText() || cursor.line !== line || cursor.col !== col) return [];
        const identity = this.skillIdentity();
        const expanded = query.term.startsWith("skill:");
        const candidates = this.candidates(skills);
        const result: AutocompleteItem[] = candidates.filter(item =>
          (expanded ? !query.initial && item.kind === "skill" : item.kind === "role") && matchesQuery(item, query.term)).map((item, i) => {
          const value = mentionText(item);
          const row = { value, label: numbered ? `[${i + 1}] ${value}` : value,
            get description() { return mentionDescription(item); } };
          this.choices.set(row, { item, scope, text, line, col, start: query.start, skills, generation: metadata(), identity });
          return row;
        });
        if (!expanded && "skill:".startsWith(query.term)) {
          const first = query.initial ? skills.find(row => row.value.startsWith("skill:")) : candidates.find(item => item.kind === "skill");
          if (first) {
            const row = { value: "browse-skills", label: "/skill:", description: t("Browse skills", "浏览技能") };
            this.choices.set(row, { browse: true, item: { name: "", kind: "skill", source: "global" }, scope, text, line, col,
              start: query.start, skills, generation: metadata(), identity });
            result.push(row);
          }
        }
        return result;
      }

      override setAutocompleteProvider(provider: AutocompleteProvider): void {
        this.closeBody();
        this.finishSelection();
        this.nativeRows = [];
        this.nativePending = false;
        this.nativeText = undefined;
        this.provider = provider;
        super.setAutocompleteProvider({
          triggerCharacters: provider.triggerCharacters,
          shouldTriggerFileCompletion: (lines, line, col) => !!this.single || (provider.shouldTriggerFileCompletion?.(lines, line, col) ?? true),
          getSuggestions: async (lines, line, col, options) => {
            if (this.single && options.force) return { prefix: "/", items: [this.single] };
            const original = () => untilAborted(provider.getSuggestions(lines, line, col, options), options.signal);
            if (!active() || options.force) return original();
            const query = slashQuery(lines, line, col);
            const leading = !line && /^\s+\//.test(lines[0].slice(0, col));
            if (!query && leading) {
              // Only route an actual file token to Pi. A stray @ anywhere in
              // the text must not re-enable its trimStart slash command menu.
              if (!/(?:^|[\s，、。！？；：（【「(=])@(?:"[^"]*|[^\s"]*)$/u.test(lines[0].slice(0, col))) return null;
              const file = await original();
              return file?.prefix.startsWith("@") ? file : null;
            }
            if (!query) return original();
            // Only these two positions are automatically triggered by Pi.
            if (!query.initial && !leading) return null;
            const native = query.initial ? await original() : null;
            if (options.signal.aborted) return null;
            const rows = await this.rows(lines, line, col, options.signal, true).catch(() => []);
            if (options.signal.aborted) return null;
            this.nativeRows = rows;
            this.nativeText = lines.join("\n");
            this.nativePending = false;
            const items = (native?.items ?? []).filter(row => !row.value.startsWith("skill:") || query.term.startsWith("skill:"));
            if (!items.length && !rows.length) return null;
            return { prefix: native?.prefix ?? `/${query.term}`, items: [...items, ...rows] };
          },
          applyCompletion: (lines, line, col, row, prefix) => {
            const choice = this.choices.get(row);
            if (!choice) return provider.applyCompletion(lines, line, col, row, prefix);
            if (this.single === row) this.finishSelection();
            this.nativeRows = [];
            this.appliedMention = true;
            const unchanged = { lines, cursorLine: line, cursorCol: col };
            if (choice.scope !== this.scope() || choice.line !== line || choice.col !== col || choice.text !== lines.join("\n")) return unchanged;
            const { item, start } = choice;
            try {
              if (item.kind === "skill" && (choice.generation !== metadata() || choice.identity !== this.skillIdentity())) return unchanged;
              if (choice.browse && start !== 0 && !this.candidates(choice.skills).some(c => c.kind === "skill")) return unchanged;
              if (!choice.browse && !this.candidates(choice.skills).some(c => c.name === item.name && c.kind === item.kind &&
                c.source === item.source && c.path === item.path)) return unchanged;
            } catch { return unchanged; }
            const out = lines.slice();
            const value = choice.browse ? "/skill:" : mentionText(item);
            out[line] = lines[line].slice(0, start) + value + lines[line].slice(col);
            if (choice.browse) queueMicrotask(() => {
              if (choice.scope !== this.scope() || this.getText() !== out.join("\n") || this.getCursor().col !== start + value.length || this.getCursor().line !== line) return;
              if (!line && /^\s*\//.test(out[0])) {
                const tab = Array.from({ length: 26 }, (_, i) => String.fromCharCode(i + 1)).find(key => kb.matches(key, "tui.input.tab"));
                if (tab) Editor.prototype.handleInput.call(this, tab);
              } else this.openBody(out, line, start + value.length);
            });
            return { lines: out, cursorLine: line, cursorCol: start + value.length };
          },
        });
      }

      protected override confirmAutocomplete(): "none" | "applied" | "submit" {
        this.appliedMention = false;
        const result = super.confirmAutocomplete();
        if (this.appliedMention && result === "submit") {
          this.onChange?.(this.getText());
          return "applied";
        }
        return result;
      }

      private closeBody(): void {
        this.request?.abort();
        this.request = undefined;
        this.waiting = [];
        this.body = undefined;
        this.bodyHeight = 0;
      }

      override setText(text: string): void {
        this.finishSelection();
        this.nativeRows = [];
        this.nativePending = false;
        this.nativeText = undefined;
        this.closeBody();
        super.setText(text);
      }

      override insertTextAtCursor(text: string): void {
        this.finishSelection();
        this.nativeRows = [];
        this.nativePending = false;
        this.nativeText = undefined;
        this.closeBody();
        super.insertTextAtCursor(text);
      }

      // Ask Pi for one forced completion only *after* explicit selection.
      // This uses its normal undo snapshot and preserves paste markers/cursor.
      private accept(row: AutocompleteItem, data: string): void {
        const tab = [data, "\t", ...Array.from({ length: 26 }, (_, i) => String.fromCharCode(i + 1))]
          .find(key => kb.matches(key, "tui.input.tab") && !kb.matches(key, "tui.input.copy") && !kb.matches(key, "tui.editor.undo"));
        this.closeBody();
        if (!tab) {
          ctx.ui.notify(t("Forge mentions require a compatible Tab binding.", "Forge 点名需要兼容的 Tab 键绑定。"), "warning");
          return;
        }
        this.single = row;
        Editor.prototype.handleInput.call(this, tab);
      }

      // applyCompletion returns before Pi commits the cursor and undo state.
      // Drain only after that synchronous commit, never on a timer after Tab.
      private finishSelection(): void {
        const row = this.single;
        if (!row) return;
        queueMicrotask(() => {
          if (this.single !== row) return;
          this.single = undefined;
          const keys = this.buffered.splice(0);
          if (this.scope() === this.choices.get(row)?.scope) for (const key of keys) this.handleInput(key);
        });
      }

      override get capturesViewportInput(): boolean {
        return !!this.body || super.capturesViewportInput;
      }

      override handleInput(data: string): void {
        if (this.single) { this.buffered.push(data); return; }
        if (!active()) {
          // A D5 check can fail on the very keystroke accepting a visible
          // mention. That key belongs to the old picker, never to submit.
          const wasPicking = !!this.request || this.nativePending;
          this.closeBody();
          this.nativePending = false;
          if (wasPicking && (kb.matches(data, "tui.select.confirm") || kb.matches(data, "tui.input.tab") ||
            kb.matches(data, "app.message.followUp") || kb.matches(data, "tui.select.cancel"))) {
            this.onExtensionShortcut?.(data);
            return;
          }
          super.handleInput(data);
          return;
        }
        if (this.nativePending && kb.matches(data, "tui.select.cancel")) {
          if (!this.onExtensionShortcut?.(data) && this.provider) this.setAutocompleteProvider(this.provider);
          return;
        }
        // An outdated native command must never execute while the replacement
        // query is outstanding. Do not auto-confirm a not-yet-visible row.
        if (this.nativePending && (kb.matches(data, "tui.select.confirm") || kb.matches(data, "app.message.followUp") || kb.matches(data, "tui.input.tab"))) {
          this.onExtensionShortcut?.(data);
          return;
        }
        if (this.request && !super.isShowingAutocomplete()) {
          const cancel = kb.matches(data, "tui.select.cancel");
          const choose = kb.matches(data, "tui.select.confirm") || kb.matches(data, "tui.input.tab") || kb.matches(data, "app.message.followUp");
          const move = kb.matches(data, "tui.select.up") || kb.matches(data, "tui.select.down") ||
            kb.matches(data, "tui.select.pageUp") || kb.matches(data, "tui.select.pageDown");
          // Preserve key order until we know whether the command belongs to
          // the picker or the editor. Esc cancels even a still-pending query.
          if (!cancel && !this.body && (choose || move || this.waiting.length)) {
            this.waiting.push(data);
            return;
          }
          if (cancel || choose || move) {
            if (this.onExtensionShortcut?.(data)) return;
            if (cancel) {
              const typed = this.waiting.filter(key => decodePrintableKey(key) !== undefined || /^[^\p{Cc}]+$/u.test(key));
              this.closeBody();
              for (const key of typed) super.handleInput(key);
            }
            else if (choose) {
              const row = this.body?.getSelectedItem();
              if (row) this.accept(row, data);
            } else this.body?.handleInput(data);
            return;
          }
        }
        if (this.request && !this.body) this.closeBody();
        const before = this.getCursor();
        const previous = this.getText();
        super.handleInput(data);
        if (!super.isShowingAutocomplete()) {
          this.nativeRows = [];
          this.nativeText = undefined;
          this.nativePending = false;
        }
        const { line, col } = this.getCursor();
        const changed = previous !== this.getText();
        if (!changed && line === before.line && col === before.col) return;
        this.closeBody();
        const lines = this.getLines();
        const query = slashQuery(lines, line, col);
        if (!changed || !query) { this.nativePending = false; return; }
        if (query.initial || (!line && /^\s+\//.test(lines[0]))) {
          const inserted = decodePrintableKey(data) ?? data;
          const triggered = inserted === "/" || /^[a-zA-Z0-9._-]$/.test(inserted) || kb.matches(data, "tui.editor.deleteCharBackward");
          this.nativePending = (super.isShowingAutocomplete() || triggered) && this.nativeText !== this.getText();
          return;
        }
        const printable = decodePrintableKey(data) ?? data;
        if ([...printable].length !== 1 && !kb.matches(data, "tui.editor.deleteCharBackward")) return;
        if (col > before.col && lines[line].slice(before.col, col) !== printable) return;
        this.openBody(lines, line, col);
      }

      private openBody(lines: string[], line: number, col: number): void {
        const query = slashQuery(lines, line, col);
        if (!query) return;
        const request = this.request = new AbortController();
        const scope = this.scope();
        // Distinguish a genuinely empty query from an invalidated selection.
        // Only the former may replay a pending Enter as ordinary editor input.
        const previousOptions = metadata();
        const signature = () => JSON.stringify([
          deps.roles().filter(r => matchesQuery({ ...r, kind: "role" }, query.term)),
          this.skillIdentity(),
        ]);
        let expected: string;
        const promptBefore = ctx.getSystemPrompt();
        try { expected = signature(); } catch { this.closeBody(); return; }
        void this.rows(lines, line, col, request.signal, false).catch(() => null).then(rows => {
          if (request.signal.aborted) return;
          if (!rows || scope !== this.scope() || metadata() !== previousOptions) { this.closeBody(); return; }
          if (this.waiting.length) {
            try { if (expected !== signature() || promptBefore !== ctx.getSystemPrompt()) { this.closeBody(); return; } }
            catch { this.closeBody(); return; }
          }
          const queued = this.waiting.splice(0);
          if (!rows.length || super.isShowingAutocomplete()) this.closeBody();
          else {
            this.body = new SelectList(rows, this.getAutocompleteMaxVisible(), theme.selectList);
            this.body.onSelect = row => this.accept(row, "\t");
          }
          for (const key of queued) this.handleInput(key);
          tui.requestRender();
        });
      }

      override handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
        if (this.single) return { handled: true };
        const y = event.y - this.bodyTop;
        if (this.body && active() && y >= 0 && y < this.bodyHeight) {
          return this.body.handleMouse({ ...event, y, height: this.bodyHeight });
        }
        const before = this.getCursor();
        const result = super.handleMouse(event);
        const after = this.getCursor();
        if (before.line !== after.line || before.col !== after.col) this.closeBody();
        return result;
      }

      override render(width: number): string[] {
        highlighted = "";
        const lines = super.render(width);
        const body = this.body;
        const bodyLines = body?.render(width) ?? [];
        this.bodyTop = lines.length;
        this.bodyHeight = bodyLines.length;
        lines.push(...bodyLines);
        const index = Number(/^→ \[(\d+)\] @/.exec(highlighted)?.[1]) - 1;
        const row = body?.getSelectedItem() ?? this.nativeRows[index];
        const selected = row && this.choices.get(row);
        if (!selected || selected.browse || width < 2) return lines;
        const confirm = kb.getKeys("tui.select.confirm")[0] ?? kb.getKeys("tui.input.tab")[0];
        const cancel = kb.getKeys("tui.select.cancel")[0];
        const actions = t(`${confirm}: insert · ${cancel}: cancel`, `${confirm} 插入 · ${cancel} 取消`);
        return [...lines, ...wrapTextWithAnsi(mentionText(selected.item), width),
          ...wrapTextWithAnsi(`${mentionDescription(selected.item)} · ${actions}`, width)];
      }
    }(tui, { ...theme, selectList }, kb);
  };
}

/** One controller per extension, installed only after the primary session is ready. */
export function createContextualSlashMenu(pi: Commands & Pick<ExtensionAPI, "on">) {
  let release: (() => void) | undefined;
  function dispose(): void {
    const current = release;
    release = undefined;
    current?.();
  }
  function install(ctx: ExtensionContext, deps: SlashMenuDependencies): void {
    dispose();
    if (ctx.mode !== "tui" || !ctx.hasUI || !deps.enabled()) return;
    const ui = ctx.ui;
    if (!ui.getEditorComponent || !ui.setEditorComponent || ui.getEditorComponent()) {
      ui.notify(t("Forge mentions unavailable: incompatible or occupied editor.", "编辑器不兼容或已被占用，Forge 点名不可用。"), "warning");
      return;
    }
    const active = (): boolean => release === cleanup && ui.getEditorComponent() === factory && deps.enabled();
    // Session-start contexts have no getSystemPromptOptions in Pi 1.10.
    // Use bounded frontmatter checks only until structured options arrive.
    let options: NormalizedBuildSystemPromptOptions | undefined;
    let session: string | undefined;
    const factory = editorFactory(pi, ctx, deps, active, () =>
      session === ctx.sessionManager.getSessionId() ? options : undefined);
    const unsubscribe = pi.on("before_agent_start", (event, current) => {
      if (!active() || current.cwd !== ctx.cwd || current.sessionManager.getSessionId() !== ctx.sessionManager.getSessionId()) return;
      session = current.sessionManager.getSessionId();
      options = event.systemPromptOptions;
    });
    function cleanup(): void {
      unsubscribe?.();
      options = undefined;
      if (ui.getEditorComponent() === factory) ui.setEditorComponent(undefined);
    }
    release = cleanup;
    ui.setEditorComponent(factory);
  }
  return { install, dispose };
}
