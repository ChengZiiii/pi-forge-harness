/**
 * Host session controller for the single `todo` tool and the read-only
 * `pi-forge-todos` widget. The canonical snapshot always comes from the current
 * Pi branch; this class only caches a display copy and never writes sidecars.
 */
import { matchesKey } from "../ui/keys.js";
import { applyTodoAction, encodeTodoDetails, formatTodoListLines, formatTodoProgressLines, formatTodoResultText, isTodoAction, recoverTodoFromBranch, truncateTodoLine, } from "./index.js";
export const TODO_WIDGET_KEY = "pi-forge-todos";
export const TODO_WIDGET_PLACEMENT = "aboveEditor";
function sessionIdOf(ctx) {
    try {
        const id = ctx?.sessionManager?.getSessionId?.();
        return typeof id === "string" && id.length > 0 ? id : undefined;
    }
    catch {
        return undefined;
    }
}
function modeOf(ctx) {
    const mode = ctx?.mode;
    return typeof mode === "string" ? mode : undefined;
}
function uiNotify(ctx, message, level = "info") {
    try {
        ctx?.ui?.notify?.(message, level);
    }
    catch {
        /* optional UI channel */
    }
}
function readBranch(ctx) {
    const manager = ctx?.sessionManager;
    if (!manager || typeof manager.getBranch !== "function") {
        throw new Error("session branch reader unavailable");
    }
    return manager.getBranch();
}
function diagnosticSummary(recovery) {
    const diagnostics = Array.isArray(recovery.diagnostics) ? recovery.diagnostics : [];
    if (diagnostics.length === 0)
        return undefined;
    const codes = Array.from(new Set(diagnostics.map(d => d.code))).join(", ");
    return `Skipped ${diagnostics.length} invalid or failed todo record(s) (${codes}).`;
}
function widgetKeyLines(snapshot, width) {
    return formatTodoProgressLines(snapshot, {
        maxVisible: 3,
        ...(typeof width === "number" ? { maxWidth: width } : {}),
    });
}
function visibleLineWidth(text) {
    let width = 0;
    for (const ch of Array.from(text)) {
        const cp = ch.codePointAt(0) ?? 0;
        const wide = (cp >= 0x1100 && cp <= 0x115f) ||
            (cp >= 0x2e80 && cp <= 0xa4cf) ||
            (cp >= 0xac00 && cp <= 0xd7a3) ||
            (cp >= 0xf900 && cp <= 0xfaff) ||
            (cp >= 0xfe10 && cp <= 0xfe6f) ||
            (cp >= 0xff00 && cp <= 0xff60) ||
            (cp >= 0xffe0 && cp <= 0xffe6) ||
            (cp >= 0x1f300 && cp <= 0x1f64f) ||
            (cp >= 0x1f900 && cp <= 0x1f9ff) ||
            (cp >= 0x20000 && cp <= 0x3fffd);
        width += wide ? 2 : 1;
    }
    return width;
}
function tuiWidgetLines(snapshot, width) {
    const lines = widgetKeyLines(snapshot, width);
    if (!lines)
        return [];
    const hint = "/todos";
    const hintLine = truncateTodoLine(hint, Math.max(1, width));
    return [...lines, hintLine];
}
/** Read-only interactive `/todos` viewer with line scrolling and Esc exit. */
async function showInteractiveTodoList(ctx, lines) {
    const all = lines.slice();
    await ctx.ui.custom((tui, _theme, _kb, done) => {
        let offset = 0;
        const pageHeight = () => {
            const rows = Number(tui?.terminal?.rows);
            return Number.isFinite(rows) && rows > 1 ? Math.floor(rows) - 1 : 20;
        };
        const maxOffset = () => Math.max(0, all.length - pageHeight());
        const clamp = () => {
            offset = Math.min(Math.max(0, offset), maxOffset());
        };
        return {
            render(width) {
                const safeWidth = Number.isFinite(width) && width > 0 ? Math.floor(width) : 80;
                clamp();
                const height = pageHeight();
                const start = offset;
                const end = Math.min(all.length, start + height);
                const visible = all.slice(start, end).map(line => truncateTodoLine(line, safeWidth));
                const first = all.length === 0 ? 0 : start + 1;
                const fullFooter = `Lines ${first}-${end} of ${all.length} · ↑/↓ PgUp/PgDn · Esc close`;
                const compactFooter = `${first}-${end}/${all.length} · ↑↓ PgUp/PgDn · Esc close`;
                const footer = truncateTodoLine(visibleLineWidth(compactFooter) <= safeWidth ? compactFooter : fullFooter, safeWidth);
                return [...visible, footer];
            },
            handleInput(data) {
                if (matchesKey(data, "escape")) {
                    done(undefined);
                    return;
                }
                if (matchesKey(data, "up") || matchesKey(data, "k")) {
                    offset -= 1;
                }
                else if (matchesKey(data, "down") || matchesKey(data, "j")) {
                    offset += 1;
                }
                else if (matchesKey(data, "pageup")) {
                    offset -= pageHeight();
                }
                else if (matchesKey(data, "pagedown")) {
                    offset += pageHeight();
                }
                else if (matchesKey(data, "home")) {
                    offset = 0;
                }
                else if (matchesKey(data, "end")) {
                    offset = maxOffset();
                }
                else {
                    return;
                }
                clamp();
                try {
                    tui?.requestRender?.();
                }
                catch {
                    /* render best-effort */
                }
            },
            invalidate() {
                /* no cache */
            },
        };
    }, { overlay: true, overlayOptions: { width: "100%", maxHeight: "100%", anchor: "top-left", margin: 0 } });
}
export class TodoController {
    deps;
    bound;
    snapshot;
    blockedReason;
    conflictReason;
    dirty = false;
    generation = 0;
    // Per-widget-local state; clearing only ever touches TODO_WIDGET_KEY.
    widgetCtx;
    widgetActive = false;
    widgetIsFactory = false;
    widgetSnapshot;
    tuiRef;
    constructor(deps) {
        this.deps = deps;
    }
    setConflict(reason) {
        this.conflictReason = reason;
        if (reason) {
            this.withdrawWidget();
        }
    }
    getConflict() {
        return this.conflictReason;
    }
    getSnapshot() {
        return this.snapshot;
    }
    getBlockedReason() {
        return this.blockedReason;
    }
    /**
     * Pi creates a fresh extension context object per event, so widget ownership
     * is keyed by the live session/UI/mode rather than object reference.
     */
    sameWidgetOwner(ctx) {
        if (!this.widgetCtx)
            return false;
        return (sessionIdOf(this.widgetCtx) === sessionIdOf(ctx) &&
            this.widgetCtx?.ui === ctx?.ui &&
            modeOf(this.widgetCtx) === modeOf(ctx));
    }
    /** Bind to a session and restore the snapshot from its current branch. */
    bindSession(ctx, options = {}) {
        this.generation++;
        this.dirty = false;
        if (this.widgetCtx && !this.sameWidgetOwner(ctx)) {
            this.withdrawWidget();
        }
        const sessionId = sessionIdOf(ctx);
        const status = this.deps.status();
        if (!sessionId) {
            this.bound = undefined;
            this.snapshot = undefined;
            this.blockedReason = "session identity unavailable";
            this.withdrawWidget();
            return;
        }
        this.bound = { sessionId, epoch: status.epoch, generation: this.generation };
        const recovery = this.recover(ctx);
        this.applyRecovery(recovery);
        this.refreshWidget(ctx, recovery);
        if (options.notifyDiagnostics !== false) {
            const summary = diagnosticSummary(recovery);
            if (summary)
                uiNotify(ctx, `Forge todo history: ${summary}`, "warning");
        }
    }
    /** Re-read the current branch after visible commits, branch moves or compaction. */
    reconcile(ctx) {
        const sessionId = sessionIdOf(ctx);
        if (!sessionId)
            return;
        if (!this.bound || this.bound.sessionId !== sessionId)
            return;
        const generation = this.generation;
        const recovery = this.recover(ctx);
        if (generation !== this.generation)
            return;
        if (sessionIdOf(ctx) !== this.bound?.sessionId)
            return;
        this.applyRecovery(recovery);
        this.dirty = false;
        this.refreshWidget(ctx, recovery);
    }
    handleTurnEnd(event, ctx) {
        if (!this.dirty)
            return;
        const results = Array.isArray(event?.toolResults) ? event.toolResults : [];
        const hasForgeTodo = results.some((result) => {
            if (!result || result.toolName !== "todo" || result.isError === true)
                return false;
            const details = result.details;
            return Boolean(details && details.source === "pi-forge" && details.version === 1);
        });
        if (!hasForgeTodo)
            return;
        this.reconcile(ctx);
    }
    handleAgentSettled(ctx) {
        if (!this.dirty)
            return;
        this.reconcile(ctx);
    }
    shutdown(ctx) {
        this.generation++;
        this.withdrawWidget(ctx);
        this.widgetCtx = undefined;
        this.bound = undefined;
        this.snapshot = undefined;
        this.blockedReason = undefined;
        this.dirty = false;
    }
    executeTool(rawParams, ctx, signal) {
        const fail = (code, message) => {
            const action = rawParams?.action;
            const details = {
                source: "pi-forge",
                version: 1,
                ...(isTodoAction(action) ? { action } : {}),
                error: { code, message },
            };
            return { isError: true, text: `Todo failed: ${message}`, details };
        };
        if (signal?.aborted)
            return fail("aborted", "Operation aborted before commit");
        if (this.conflictReason)
            return fail("conflict", this.conflictReason);
        const sessionId = sessionIdOf(ctx);
        if (!sessionId)
            return fail("not_ready", "Session identity unavailable");
        if (!this.bound || this.bound.sessionId !== sessionId) {
            return fail("not_ready", "Todo session is not initialized for this session");
        }
        const epoch = this.bound.epoch;
        const allowed = this.checkToolAllowed(sessionId, epoch);
        if (!allowed.ok)
            return fail(allowed.code, allowed.message);
        // Always re-read the current branch: a prior blocked state may have been
        // repaired by a visible reload/branch move, and an unsupported snapshot
        // must report that specific reason instead of a generic blocked code.
        const recovery = this.recover(ctx);
        if (recovery.status !== "ok") {
            this.applyRecovery(recovery);
            this.refreshWidget(ctx, recovery);
            const message = recovery.status === "unsupported"
                ? "Todo history uses an unsupported pi-forge todo version; reload or upgrade pi-forge before changing the list."
                : "Todo history is unreadable; reload the session before changing the list.";
            return fail(recovery.status === "unsupported" ? "unsupported_version" : "unreadable_branch", message);
        }
        const result = applyTodoAction(recovery.snapshot, rawParams, signal ? { signal } : {});
        if (!result.ok) {
            return fail(result.error.code, result.error.message);
        }
        if (signal?.aborted)
            return fail("aborted", "Operation aborted before commit");
        const recheck = this.checkToolAllowed(sessionId, epoch);
        if (!recheck.ok)
            return fail(recheck.code, recheck.message);
        if (sessionIdOf(ctx) !== sessionId) {
            return fail("stale", "Session changed before commit");
        }
        this.snapshot = result.snapshot;
        this.blockedReason = undefined;
        this.dirty = true;
        const details = encodeTodoDetails(result.params, result.snapshot);
        return {
            isError: false,
            text: formatTodoResultText(result.params, result.snapshot),
            details,
        };
    }
    /** Read-only `/todos`: never mutates the list, mode, widget or session. */
    async handleCommand(ctx) {
        if (this.conflictReason) {
            uiNotify(ctx, `Forge todo unavailable: ${this.conflictReason}`, "warning");
            return;
        }
        const recovery = this.readForDisplay(ctx);
        let lines;
        let diagnosticNote;
        if (recovery.status === "ok") {
            lines = formatTodoListLines(recovery.snapshot);
            diagnosticNote = diagnosticSummary(recovery);
        }
        else if (recovery.status === "unsupported") {
            lines = [
                "Todo list unavailable: this branch uses an unsupported pi-forge todo history version.",
                "Reload or upgrade pi-forge before using /todos again.",
            ];
            diagnosticNote = diagnosticSummary(recovery);
        }
        else {
            lines = [
                "Todo list unavailable: the current session branch could not be read.",
                "Reload the session and try /todos again.",
            ];
            diagnosticNote = diagnosticSummary(recovery);
        }
        if (diagnosticNote)
            lines = [...lines, `Note: ${diagnosticNote}`];
        const mode = modeOf(ctx);
        if (mode === "print" || mode === "json")
            return;
        if (mode === "tui" && typeof ctx?.ui?.custom === "function") {
            try {
                await showInteractiveTodoList(ctx, lines);
                return;
            }
            catch {
                /* fall through to non-blocking text feedback */
            }
        }
        uiNotify(ctx, lines.join("\n"), "info");
    }
    readForDisplay(ctx) {
        const sessionId = sessionIdOf(ctx);
        if (!sessionId) {
            return {
                status: "unreadable",
                diagnostics: [{ code: "unreadable_branch", message: "Session identity unavailable" }],
            };
        }
        return this.recover(ctx);
    }
    recover(ctx) {
        return recoverTodoFromBranch(() => readBranch(ctx));
    }
    applyRecovery(recovery) {
        if (recovery.status === "ok") {
            this.snapshot = recovery.snapshot;
            this.blockedReason = undefined;
        }
        else if (recovery.status === "unsupported") {
            this.snapshot = undefined;
            this.blockedReason = "Todo history uses an unsupported pi-forge todo version; reload or upgrade pi-forge before using todo.";
        }
        else {
            this.snapshot = undefined;
            this.blockedReason = "Todo history is unreadable; reload the session before using todo.";
        }
    }
    checkToolAllowed(sessionId, epoch) {
        const status = this.deps.status();
        if (!status.sessionId || status.sessionId !== sessionId) {
            return { ok: false, code: "not_ready", message: "Forge runtime belongs to another session" };
        }
        if (!this.deps.isReady() || status.state !== "ready" || !status.ledgerOpen) {
            const reason = status.reason ? `: ${status.reason}` : "";
            return { ok: false, code: "not_ready", message: `Forge runtime not ready (${status.state}${reason})` };
        }
        if (status.epoch !== epoch || !this.deps.isCurrent(epoch)) {
            return { ok: false, code: "stale", message: "Forge runtime generation is stale" };
        }
        let mode;
        try {
            mode = this.deps.getMode(sessionId);
        }
        catch {
            return {
                ok: false,
                code: "corrupt_mode",
                message: "Explicit session mode record is corrupt; todo is blocked until the trusted user explicitly chooses a mode.",
            };
        }
        if (!mode || typeof mode.mode !== "string") {
            return {
                ok: false,
                code: "corrupt_mode",
                message: "Explicit session mode record is corrupt; todo is blocked until the trusted user explicitly chooses a mode.",
            };
        }
        if (mode.mode === "corrupt") {
            return {
                ok: false,
                code: "corrupt_mode",
                message: "Explicit session mode record is corrupt; todo is blocked until the trusted user explicitly chooses a mode.",
            };
        }
        if (mode.mode !== "normal") {
            return {
                ok: false,
                code: "plan_mode",
                message: "Plan Mode is read-only: todo (including list and get) is blocked until the trusted user exits Plan Mode.",
            };
        }
        return { ok: true };
    }
    refreshWidget(ctx, recovery) {
        if (this.conflictReason || !this.snapshot || recovery?.status === "unsupported" || recovery?.status === "unreadable") {
            if (this.widgetCtx === ctx || !this.widgetCtx)
                this.widgetCtx = ctx;
            this.withdrawWidget(ctx);
            return;
        }
        const snapshot = this.snapshot;
        const rpcLines = widgetKeyLines(snapshot);
        if (!rpcLines) {
            if (this.widgetCtx === ctx || !this.widgetCtx)
                this.widgetCtx = ctx;
            this.withdrawWidget(ctx);
            return;
        }
        const mode = modeOf(ctx);
        if (mode === "print" || mode === "json")
            return;
        const ui = ctx?.ui;
        if (!ui || typeof ui.setWidget !== "function")
            return;
        if (mode === "rpc" && ctx?.hasUI === false)
            return;
        if (this.widgetCtx && !this.sameWidgetOwner(ctx)) {
            this.withdrawWidget();
        }
        this.widgetCtx = ctx;
        try {
            if (mode === "tui") {
                this.widgetSnapshot = snapshot;
                if (!this.widgetActive || !this.widgetIsFactory) {
                    ui.setWidget(TODO_WIDGET_KEY, (tui) => {
                        this.tuiRef = tui;
                        return {
                            render: (renderWidth) => {
                                const requested = Number(renderWidth);
                                const terminalWidth = Number(tui?.terminal?.columns);
                                const width = Number.isFinite(requested) && requested > 0
                                    ? requested
                                    : Number.isFinite(terminalWidth) && terminalWidth > 0
                                        ? terminalWidth
                                        : 80;
                                const safeWidth = Math.floor(width);
                                return this.widgetSnapshot ? tuiWidgetLines(this.widgetSnapshot, safeWidth) : [];
                            },
                            invalidate() {
                                /* render reads the live snapshot */
                            },
                        };
                    }, { placement: TODO_WIDGET_PLACEMENT });
                    this.widgetActive = true;
                    this.widgetIsFactory = true;
                }
                else {
                    try {
                        this.tuiRef?.requestRender?.();
                    }
                    catch {
                        /* best-effort redraw */
                    }
                }
                return;
            }
            // RPC and other hosts that support the generic text-array widget. RPC
            // clears with `undefined`, never `[]`.
            ui.setWidget(TODO_WIDGET_KEY, rpcLines, { placement: TODO_WIDGET_PLACEMENT });
            this.widgetActive = true;
            this.widgetIsFactory = false;
        }
        catch {
            /* UI failure never blocks tool state */
        }
    }
    withdrawWidget(ctx) {
        const target = ctx ?? this.widgetCtx;
        if (!this.widgetActive) {
            this.tuiRef = undefined;
            this.widgetIsFactory = false;
            return;
        }
        try {
            const ui = target?.ui;
            if (ui && typeof ui.setWidget === "function") {
                ui.setWidget(TODO_WIDGET_KEY, undefined);
            }
        }
        catch {
            /* widget removal is best-effort */
        }
        this.widgetActive = false;
        this.widgetIsFactory = false;
        this.tuiRef = undefined;
        this.widgetSnapshot = undefined;
    }
}
