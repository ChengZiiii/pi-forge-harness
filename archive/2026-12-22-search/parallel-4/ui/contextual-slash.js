import { CustomEditor, getAgentDir } from "@earendil-works/pi-coding-agent";
import { currentTrust } from "../effective-roles.js";
import { decodePrintableKey, Editor, SelectList, wrapTextWithAnsi, } from "@earendil-works/pi-tui";
import { t } from "../i18n.js";
import { matchesQuery, mentionDescription, mentionText, slashQuery, visibleSkills, } from "./slash-candidates.js";
// Pi serializes autocomplete requests. A provider ignoring AbortSignal must not
// block a later, explicitly selected completion behind its obsolete promise.
function untilAborted(work, signal) {
    return new Promise((resolve, reject) => {
        const abort = () => resolve(null);
        if (signal.aborted)
            abort();
        else
            signal.addEventListener("abort", abort, { once: true });
        work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    });
}
function editorFactory(pi, ctx, deps, active, metadata) {
    return (tui, theme, kb) => {
        // Pi exposes no selected item for its slash list. Number only our rows and
        // use the selected-text theme callback for *display*, never for dispatch.
        let highlighted = "";
        const selectList = { ...theme.selectList, selectedText: (text) => {
                highlighted = text;
                return theme.selectList.selectedText(text);
            } };
        return new class extends CustomEditor {
            choices = new WeakMap();
            nativeRows = [];
            nativeText;
            nativePending = false;
            provider;
            body;
            bodyTop = 0;
            bodyHeight = 0;
            request;
            waiting = [];
            single;
            buffered = [];
            appliedMention = false;
            scope() {
                if (!active())
                    return;
                return JSON.stringify([ctx.sessionManager.getSessionId(), ctx.cwd, currentTrust(ctx, getAgentDir())]);
            }
            candidates(skills) {
                const trusted = currentTrust(ctx, getAgentDir()) === true;
                const roles = deps.roles().filter(r => trusted || r.source !== "project")
                    .map(({ name, source }) => ({ name, source, kind: "role" }));
                return [...roles, ...visibleSkills(pi, ctx, trusted, skills, metadata())];
            }
            skillIdentity() {
                return JSON.stringify([
                    pi.getActiveTools().filter(t => t === "read" || t === "bash"),
                    metadata()?.skills.map(s => [s.name, s.filePath, s.description, s.disableModelInvocation]),
                    pi.getCommands().filter(c => c.source === "skill").map(c => [c.name, c.description, c.sourceInfo.path, c.sourceInfo.scope]),
                ]);
            }
            async rows(lines, line, col, signal, numbered) {
                const scope = this.scope();
                const text = lines.join("\n");
                const query = slashQuery(lines, line, col);
                if (!scope || !query || !this.provider)
                    return [];
                const skills = (await untilAborted(this.provider.getSuggestions(["/skill:"], 0, 7, { signal }), signal))?.items ?? [];
                const cursor = this.getCursor();
                if (signal.aborted || scope !== this.scope() || text !== this.getText() || cursor.line !== line || cursor.col !== col)
                    return [];
                const identity = this.skillIdentity();
                return this.candidates(skills).filter(item => matchesQuery(item, query.term)).map((item, i) => {
                    const value = mentionText(item);
                    const row = { value, label: numbered ? `[${i + 1}] ${value}` : value,
                        get description() { return mentionDescription(item); } };
                    this.choices.set(row, { item, scope, text, line, col, start: query.start, skills, generation: metadata(), identity });
                    return row;
                });
            }
            setAutocompleteProvider(provider) {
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
                        if (this.single && options.force)
                            return { prefix: "/", items: [this.single] };
                        const original = () => untilAborted(provider.getSuggestions(lines, line, col, options), options.signal);
                        if (!active() || options.force)
                            return original();
                        const query = slashQuery(lines, line, col);
                        const leading = !line && /^\s+\//.test(lines[0].slice(0, col));
                        if (!query && leading) {
                            // Only route an actual file token to Pi. A stray @ anywhere in
                            // the text must not re-enable its trimStart slash command menu.
                            if (!/(?:^|[\s，、。！？；：（【「(=])@(?:"[^"]*|[^\s"]*)$/u.test(lines[0].slice(0, col)))
                                return null;
                            const file = await original();
                            return file?.prefix.startsWith("@") ? file : null;
                        }
                        if (!query)
                            return original();
                        // Only these two positions are automatically triggered by Pi.
                        if (!query.initial && !leading)
                            return null;
                        const native = query.initial ? await original() : null;
                        if (options.signal.aborted)
                            return null;
                        const rows = await this.rows(lines, line, col, options.signal, true).catch(() => []);
                        if (options.signal.aborted)
                            return null;
                        this.nativeRows = rows;
                        this.nativeText = lines.join("\n");
                        this.nativePending = false;
                        if (!rows.length)
                            return native;
                        return { prefix: native?.prefix ?? `/${query.term}`, items: [...(native?.items ?? []), ...rows] };
                    },
                    applyCompletion: (lines, line, col, row, prefix) => {
                        const choice = this.choices.get(row);
                        if (!choice)
                            return provider.applyCompletion(lines, line, col, row, prefix);
                        if (this.single === row)
                            this.finishSelection();
                        this.nativeRows = [];
                        this.appliedMention = true;
                        const unchanged = { lines, cursorLine: line, cursorCol: col };
                        if (choice.scope !== this.scope() || choice.line !== line || choice.col !== col || choice.text !== lines.join("\n"))
                            return unchanged;
                        const { item, start } = choice;
                        try {
                            if (item.kind === "skill" && (choice.generation !== metadata() || choice.identity !== this.skillIdentity()))
                                return unchanged;
                            if (!this.candidates(choice.skills).some(c => c.name === item.name && c.kind === item.kind &&
                                c.source === item.source && c.path === item.path))
                                return unchanged;
                        }
                        catch {
                            return unchanged;
                        }
                        const out = lines.slice();
                        const value = mentionText(item);
                        out[line] = lines[line].slice(0, start) + value + lines[line].slice(col);
                        return { lines: out, cursorLine: line, cursorCol: start + value.length };
                    },
                });
            }
            confirmAutocomplete() {
                this.appliedMention = false;
                const result = super.confirmAutocomplete();
                if (this.appliedMention && result === "submit") {
                    this.onChange?.(this.getText());
                    return "applied";
                }
                return result;
            }
            closeBody() {
                this.request?.abort();
                this.request = undefined;
                this.waiting = [];
                this.body = undefined;
                this.bodyHeight = 0;
            }
            setText(text) {
                this.finishSelection();
                this.nativeRows = [];
                this.nativePending = false;
                this.nativeText = undefined;
                this.closeBody();
                super.setText(text);
            }
            insertTextAtCursor(text) {
                this.finishSelection();
                this.nativeRows = [];
                this.nativePending = false;
                this.nativeText = undefined;
                this.closeBody();
                super.insertTextAtCursor(text);
            }
            // Ask Pi for one forced completion only *after* explicit selection.
            // This uses its normal undo snapshot and preserves paste markers/cursor.
            accept(row, data) {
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
            finishSelection() {
                const row = this.single;
                if (!row)
                    return;
                queueMicrotask(() => {
                    if (this.single !== row)
                        return;
                    this.single = undefined;
                    const keys = this.buffered.splice(0);
                    if (this.scope() === this.choices.get(row)?.scope)
                        for (const key of keys)
                            this.handleInput(key);
                });
            }
            get capturesViewportInput() {
                return !!this.body || super.capturesViewportInput;
            }
            handleInput(data) {
                if (this.single) {
                    this.buffered.push(data);
                    return;
                }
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
                    if (!this.onExtensionShortcut?.(data) && this.provider)
                        this.setAutocompleteProvider(this.provider);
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
                        if (this.onExtensionShortcut?.(data))
                            return;
                        if (cancel) {
                            const typed = this.waiting.filter(key => decodePrintableKey(key) !== undefined || /^[^\p{Cc}]+$/u.test(key));
                            this.closeBody();
                            for (const key of typed)
                                super.handleInput(key);
                        }
                        else if (choose) {
                            const row = this.body?.getSelectedItem();
                            if (row)
                                this.accept(row, data);
                        }
                        else
                            this.body?.handleInput(data);
                        return;
                    }
                }
                if (this.request && !this.body)
                    this.closeBody();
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
                if (!changed && line === before.line && col === before.col)
                    return;
                this.closeBody();
                const lines = this.getLines();
                const query = slashQuery(lines, line, col);
                if (!changed || !query) {
                    this.nativePending = false;
                    return;
                }
                if (query.initial || (!line && /^\s+\//.test(lines[0]))) {
                    const inserted = decodePrintableKey(data) ?? data;
                    const triggered = inserted === "/" || /^[a-zA-Z0-9._-]$/.test(inserted) || kb.matches(data, "tui.editor.deleteCharBackward");
                    this.nativePending = (super.isShowingAutocomplete() || triggered) && this.nativeText !== this.getText();
                    return;
                }
                const printable = decodePrintableKey(data) ?? data;
                if ([...printable].length !== 1 && !kb.matches(data, "tui.editor.deleteCharBackward"))
                    return;
                if (col > before.col && lines[line].slice(before.col, col) !== printable)
                    return;
                const request = this.request = new AbortController();
                const scope = this.scope();
                // Distinguish a genuinely empty query from an invalidated selection.
                // Only the former may replay a pending Enter as ordinary editor input.
                const previousOptions = metadata();
                const signature = () => JSON.stringify([
                    deps.roles().filter(r => matchesQuery({ ...r, kind: "role" }, query.term)),
                    this.skillIdentity(),
                ]);
                let expected;
                const promptBefore = ctx.getSystemPrompt();
                try {
                    expected = signature();
                }
                catch {
                    this.closeBody();
                    return;
                }
                void this.rows(lines, line, col, request.signal, false).catch(() => null).then(rows => {
                    if (request.signal.aborted)
                        return;
                    if (!rows || scope !== this.scope() || metadata() !== previousOptions) {
                        this.closeBody();
                        return;
                    }
                    if (this.waiting.length) {
                        try {
                            if (expected !== signature() || promptBefore !== ctx.getSystemPrompt()) {
                                this.closeBody();
                                return;
                            }
                        }
                        catch {
                            this.closeBody();
                            return;
                        }
                    }
                    const queued = this.waiting.splice(0);
                    if (!rows.length || super.isShowingAutocomplete())
                        this.closeBody();
                    else {
                        this.body = new SelectList(rows, this.getAutocompleteMaxVisible(), theme.selectList);
                        this.body.onSelect = row => this.accept(row, "\t");
                    }
                    for (const key of queued)
                        this.handleInput(key);
                    tui.requestRender();
                });
            }
            handleMouse(event) {
                if (this.single)
                    return { handled: true };
                const y = event.y - this.bodyTop;
                if (this.body && active() && y >= 0 && y < this.bodyHeight) {
                    return this.body.handleMouse({ ...event, y, height: this.bodyHeight });
                }
                const before = this.getCursor();
                const result = super.handleMouse(event);
                const after = this.getCursor();
                if (before.line !== after.line || before.col !== after.col)
                    this.closeBody();
                return result;
            }
            render(width) {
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
                if (!selected || width < 2)
                    return lines;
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
export function createContextualSlashMenu(pi) {
    let release;
    function dispose() {
        const current = release;
        release = undefined;
        current?.();
    }
    function install(ctx, deps) {
        dispose();
        if (ctx.mode !== "tui" || !ctx.hasUI || !deps.enabled())
            return;
        const ui = ctx.ui;
        if (!ui.getEditorComponent || !ui.setEditorComponent || ui.getEditorComponent()) {
            ui.notify(t("Forge mentions unavailable: incompatible or occupied editor.", "编辑器不兼容或已被占用，Forge 点名不可用。"), "warning");
            return;
        }
        const active = () => release === cleanup && ui.getEditorComponent() === factory && deps.enabled();
        // Session-start contexts have no getSystemPromptOptions in Pi 1.10.
        // Use bounded frontmatter checks only until structured options arrive.
        let options;
        let session;
        const factory = editorFactory(pi, ctx, deps, active, () => session === ctx.sessionManager.getSessionId() ? options : undefined);
        const unsubscribe = pi.on("before_agent_start", (event, current) => {
            if (!active() || current.cwd !== ctx.cwd || current.sessionManager.getSessionId() !== ctx.sessionManager.getSessionId())
                return;
            session = current.sessionManager.getSessionId();
            options = event.systemPromptOptions;
        });
        function cleanup() {
            unsubscribe?.();
            options = undefined;
            if (ui.getEditorComponent() === factory)
                ui.setEditorComponent(undefined);
        }
        release = cleanup;
        ui.setEditorComponent(factory);
    }
    return { install, dispose };
}
