/**
 * progress.ts — Slow AI command progress for TUI and RPC hosts.
 *
 * A call is invisible until it has run for one second; from then on the
 * summary refreshes at most once per second and is withdrawn immediately
 * when the call stops. State lives in per-session hosts (project + session
 * id), so several Pi hosts in one process never clear each other's calls.
 * Only sanitized labels, relative scope and elapsed/deadline values are
 * rendered; commands, arguments, environment and raw output never reach the
 * shared widget. Every UI interaction is best-effort and non-blocking:
 * failures are swallowed and never affect the launched command or its result.
 */
import { forgeSearchEnabled } from "../tools/index.js";
import { t } from "../../i18n.js";
import { visibleWidth } from "../../ui/tui-shim.js";
export const PROGRESS_WIDGET_KEY = "pi-forge-shell-progress";
export const PROGRESS_WIDGET_PLACEMENT = "aboveEditor";
export const SLOW_CALL_THRESHOLD_MS = 1000;
export const PROGRESS_REFRESH_MS = 1000;
const MAX_VISIBLE_ENTRIES = 5;
const MAX_SCOPE_WIDTH = 48;
const MAX_WORKER_WIDTH = 24;
const ANSI_RE = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001b\\))/g;
const CONTROL_RE = /[\u0000-\u001f\u007f]/g;
const SAFE_WORKER_RE = /^[\p{L}\p{N}\p{M} _-]+$/u;
function noopHandle() {
    return { output: () => { }, stop: () => { } };
}
function stripUnsafeText(raw) {
    return raw.replace(ANSI_RE, "").replace(CONTROL_RE, " ").replace(/\s+/g, " ").trim();
}
function truncatePlain(text, maxWidth) {
    if (maxWidth <= 0)
        return "";
    if (visibleWidth(text) <= maxWidth)
        return text;
    if (maxWidth === 1)
        return "…";
    const budget = maxWidth - 1;
    let out = "";
    let used = 0;
    for (const ch of Array.from(text)) {
        const width = visibleWidth(ch);
        if (used + width > budget)
            break;
        out += ch;
        used += width;
    }
    return `${out}…`;
}
function isWindowsAbsolute(path) {
    return /^[A-Za-z]:\//.test(path);
}
function isAbsoluteScope(path) {
    return path.startsWith("/") || isWindowsAbsolute(path) || path.startsWith("~/") || path === "~";
}
function normalizePathForCompare(path) {
    return isWindowsAbsolute(path) ? path.toLowerCase() : path;
}
function sessionIdOf(ctx) {
    try {
        const id = ctx?.sessionManager?.getSessionId?.();
        return typeof id === "string" && id.length > 0 ? id : undefined;
    }
    catch {
        return undefined;
    }
}
/** Convert a scope into a display-safe relative path; never expose absolute paths. */
export function sanitizeProgressScope(raw, cwd) {
    if (typeof raw !== "string")
        return undefined;
    const stripped = stripUnsafeText(raw);
    if (!stripped)
        return undefined;
    const normalized = stripped.replace(/\\/g, "/");
    const cwdText = typeof cwd === "string" ? stripUnsafeText(cwd).replace(/\\/g, "/").replace(/\/+$/, "") : "";
    if (cwdText) {
        const baseCompare = normalizePathForCompare(cwdText);
        const textCompare = normalizePathForCompare(normalized);
        if (textCompare === baseCompare)
            return ".";
        const prefix = baseCompare.endsWith("/") ? baseCompare : `${baseCompare}/`;
        if (textCompare.startsWith(prefix)) {
            return truncatePlain(normalized.slice(prefix.length) || ".", MAX_SCOPE_WIDTH);
        }
    }
    if (isAbsoluteScope(normalized))
        return undefined;
    return truncatePlain(normalized.replace(/^\.\/+/, "") || ".", MAX_SCOPE_WIDTH);
}
/** Sanitize a worker attempt label for shared display (never used as identity). */
export function sanitizeProgressWorker(raw) {
    if (typeof raw !== "string")
        return t("Worker", "子代理");
    // Reject control characters and terminal escapes instead of normalizing them away.
    if (/[\u0000-\u001f\u007f\u001b]/.test(raw))
        return t("Worker", "子代理");
    const trimmed = raw.trim();
    if (!trimmed || !SAFE_WORKER_RE.test(trimmed))
        return t("Worker", "子代理");
    return truncatePlain(trimmed, MAX_WORKER_WIDTH);
}
function formatKind(kind) {
    if (kind === "search")
        return t("Search", "搜索");
    if (kind === "build")
        return t("Build/test", "构建/测试");
    return t("Command", "命令");
}
function formatDeadline(seconds) {
    if (!Number.isFinite(seconds) || seconds <= 0)
        return "?";
    return t(`${Math.round(seconds * 10) / 10}s`, `${Math.round(seconds * 10) / 10} 秒`);
}
/** Concrete cancel affordance: how to stop this call from where it runs. */
function cancelHint(background) {
    return background
        ? t("stop: /agents → run manager", "停止：/agents → 运行管理")
        : t("cancel: TUI Esc / RPC client cancel", "取消：TUI Esc / RPC 客户端取消");
}
/** Render safe summary lines for active slow calls (English default, Chinese opt-in). */
export function renderProgressLines(entries, now) {
    if (!entries || entries.length === 0)
        return undefined;
    const sorted = [...entries].sort((a, b) => {
        const at = Number.isFinite(a.startedAt) ? a.startedAt : Number.POSITIVE_INFINITY;
        const bt = Number.isFinite(b.startedAt) ? b.startedAt : Number.POSITIVE_INFINITY;
        return at !== bt ? at - bt : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    const lines = [];
    for (const entry of sorted.slice(0, MAX_VISIBLE_ENTRIES)) {
        const elapsed = Number.isFinite(entry.startedAt) && Number.isFinite(now)
            ? Math.max(0, Math.floor((now - entry.startedAt) / 1000))
            : 0;
        const progress = entry.outputSeen ? t("output received", "已有输出") : t("no output yet", "暂无输出");
        const segments = [formatKind(entry.kind)];
        const scope = sanitizeProgressScope(entry.scope);
        if (scope)
            segments.push(scope);
        segments.push(`${elapsed} / ${formatDeadline(entry.seconds)}`, progress);
        lines.push(segments.join(" · "));
        const workerLabel = typeof entry.worker === "string" && entry.worker.trim() ? sanitizeProgressWorker(entry.worker) : "";
        const workerGeneric = t("Worker", "子代理");
        const actor = workerLabel ? (workerLabel === workerGeneric ? workerGeneric : `${workerGeneric} ${workerLabel}`) : t("Main session", "主会话");
        const placement = entry.background ? t("background", "后台") : t("foreground", "前台");
        lines.push([actor, placement, cancelHint(entry.background === true)].join(" · "));
    }
    const hidden = sorted.length - MAX_VISIBLE_ENTRIES;
    if (hidden > 0)
        lines.push(t(`${hidden} more running`, `另有 ${hidden} 项进行中`));
    return lines;
}
function resolveRenderWidth(tui, requested) {
    const requestedNumber = Number(requested);
    const columns = Number(tui?.terminal?.columns);
    const width = Number.isFinite(requestedNumber) && requestedNumber > 0
        ? requestedNumber
        : Number.isFinite(columns) && columns > 0 ? columns : 80;
    return Math.max(0, Math.floor(width));
}
/**
 * One host owns every call of one displayable session (project + session id).
 * Nothing is shared across hosts: timers, entries and tool handles are all
 * instance state, so a shutdown on one host cannot touch another.
 */
class HostProgress {
    ownerKey;
    now;
    toolHandles = new Map();
    closed = false;
    generation = 0;
    entries = new Map();
    binding;
    constructor(ownerKey, now = () => Date.now()) {
        this.ownerKey = ownerKey;
        this.now = now;
    }
    captureTarget(ctx) {
        try {
            if (!ctx || typeof ctx !== "object")
                return undefined;
            const mode = ctx.mode;
            if (mode === "print" || mode === "json" || ctx.hasUI === false)
                return undefined;
            const ui = ctx.ui;
            if (!ui || typeof ui.setWidget !== "function")
                return undefined;
            return { ui, mode: mode === "tui" ? "tui" : "rpc" };
        }
        catch {
            return undefined;
        }
    }
    start(ctx, info) {
        try {
            if (this.closed)
                return noopHandle();
            const target = this.captureTarget(ctx);
            if (!target || !info || typeof info !== "object")
                return noopHandle();
            const id = typeof info.id === "string" ? info.id.trim() : "";
            if (!id)
                return noopHandle();
            const workerRaw = typeof info.worker === "string" ? info.worker.trim() : "";
            const key = `${workerRaw}\u0000${id}`;
            const existing = this.entries.get(key);
            if (existing && !existing.stopped)
                return this.handleFor(existing);
            const entry = {
                key,
                id,
                workerRaw,
                kind: info.kind === "search" || info.kind === "build" ? info.kind : "ordinary",
                seconds: typeof info.seconds === "number" && Number.isFinite(info.seconds) && info.seconds > 0 ? info.seconds : 0,
                scope: sanitizeProgressScope(info.scope, ctx?.cwd),
                background: info.background === true,
                startedAt: this.now(),
                outputSeen: false,
                visible: false,
                stopped: false,
            };
            this.ensureBinding(target);
            this.entries.set(key, entry);
            this.ensureRevealTimer();
            return this.handleFor(entry);
        }
        catch {
            return noopHandle();
        }
    }
    /** Bind or refresh the display channel; withdraw when nothing is visible. */
    bind(ctx) {
        try {
            if (this.closed)
                return;
            const target = this.captureTarget(ctx);
            if (!target)
                return;
            this.ensureBinding(target);
            if (this.visible().length > 0) {
                this.requestRender(true);
                this.ensureTick();
            }
            else {
                this.withdraw();
            }
        }
        catch {
            /* binding must never block the host */
        }
    }
    shutdown() {
        this.closed = true;
        this.generation++;
        this.withdraw();
        this.binding = undefined;
        for (const entry of this.entries.values())
            entry.stopped = true;
        this.entries.clear();
        this.toolHandles.clear();
    }
    /** True when this host's active UI channel is the given UI object. */
    ownsUi(ui) {
        return this.binding !== undefined && this.binding.ui === ui;
    }
    isIdle() {
        if (this.entries.size > 0 || this.closed)
            return false;
        const binding = this.binding;
        return !binding || (!binding.displayed && !binding.tuiFactoryActive && !binding.revealTimer && !binding.tickTimer && !binding.renderTimer);
    }
    handleFor(entry) {
        return {
            output: () => {
                try {
                    if (entry.stopped || entry.outputSeen)
                        return;
                    entry.outputSeen = true;
                    if (entry.visible && this.binding)
                        this.requestRender(false);
                }
                catch {
                    /* never throw through a handle */
                }
            },
            stop: () => {
                try {
                    this.stopEntry(entry);
                }
                catch {
                    /* never throw through a handle */
                }
            },
        };
    }
    ensureBinding(target) {
        const existing = this.binding;
        if (existing && existing.ui === target.ui) {
            existing.mode = target.mode;
            return;
        }
        if (existing)
            this.withdraw();
        claimUi(this, target.ui);
        this.binding = {
            ui: target.ui,
            mode: target.mode,
            generation: ++this.generation,
            displayed: false,
            tuiFactoryActive: false,
            tuiRef: undefined,
            revealTimer: undefined,
            tickTimer: undefined,
            renderTimer: undefined,
            lastRenderAt: undefined,
            lastKey: undefined,
        };
        this.ensureRevealTimer();
    }
    isLive(binding) {
        return !this.closed && this.binding === binding && binding.generation === this.generation;
    }
    ensureRevealTimer() {
        const binding = this.binding;
        if (!binding || !this.isLive(binding))
            return;
        let nextAt;
        for (const entry of this.entries.values()) {
            if (entry.stopped || entry.visible)
                continue;
            const due = entry.startedAt + SLOW_CALL_THRESHOLD_MS;
            if (nextAt === undefined || due < nextAt)
                nextAt = due;
        }
        if (nextAt === undefined) {
            if (binding.revealTimer) {
                clearTimeout(binding.revealTimer);
                binding.revealTimer = undefined;
            }
            return;
        }
        if (binding.revealTimer)
            return;
        binding.revealTimer = setTimeout(() => {
            binding.revealTimer = undefined;
            this.onRevealTimer(binding);
        }, Math.max(0, nextAt - this.now()));
        binding.revealTimer.unref?.();
    }
    revealDue(now) {
        let revealed = false;
        for (const entry of this.entries.values()) {
            if (entry.stopped || entry.visible)
                continue;
            if (entry.startedAt + SLOW_CALL_THRESHOLD_MS <= now) {
                entry.visible = true;
                revealed = true;
            }
        }
        return revealed;
    }
    onRevealTimer(binding) {
        if (!this.isLive(binding))
            return;
        if (this.revealDue(this.now())) {
            this.requestRender(false);
            this.ensureTick();
        }
        this.ensureRevealTimer();
    }
    requestRender(force) {
        const binding = this.binding;
        if (!binding || !this.isLive(binding))
            return;
        const now = this.now();
        if (force) {
            if (binding.renderTimer) {
                clearTimeout(binding.renderTimer);
                binding.renderTimer = undefined;
            }
            this.render(binding, now);
            return;
        }
        if (binding.lastRenderAt === undefined || now - binding.lastRenderAt >= PROGRESS_REFRESH_MS) {
            this.render(binding, now);
            return;
        }
        if (binding.renderTimer)
            return;
        binding.renderTimer = setTimeout(() => {
            binding.renderTimer = undefined;
            if (this.isLive(binding))
                this.render(binding, this.now());
        }, Math.max(0, PROGRESS_REFRESH_MS - (now - binding.lastRenderAt)));
        binding.renderTimer.unref?.();
    }
    ensureTick() {
        const binding = this.binding;
        if (!binding || !this.isLive(binding) || binding.tickTimer)
            return;
        if (this.visible().length === 0)
            return;
        binding.tickTimer = setTimeout(() => {
            binding.tickTimer = undefined;
            if (!this.isLive(binding))
                return;
            this.revealDue(this.now());
            if (this.visible().length === 0) {
                this.withdraw();
                return;
            }
            this.requestRender(false);
            this.ensureTick();
        }, PROGRESS_REFRESH_MS);
        binding.tickTimer.unref?.();
    }
    /** Entries already shown (past the one-second threshold). */
    visible() {
        const list = [];
        for (const entry of this.entries.values()) {
            if (!entry.stopped && entry.visible)
                list.push(entry);
        }
        return list;
    }
    lines(now) {
        const visible = this.visible();
        if (visible.length === 0)
            return undefined;
        return renderProgressLines(visible.map((entry) => ({
            id: entry.id,
            kind: entry.kind,
            seconds: entry.seconds,
            worker: entry.workerRaw || undefined,
            scope: entry.scope,
            background: entry.background,
            startedAt: entry.startedAt,
            outputSeen: entry.outputSeen,
        })), now);
    }
    render(binding, now) {
        if (!this.isLive(binding))
            return;
        if (binding.renderTimer) {
            clearTimeout(binding.renderTimer);
            binding.renderTimer = undefined;
        }
        const lines = this.lines(now);
        if (!lines) {
            this.withdraw();
            return;
        }
        binding.lastRenderAt = now;
        const key = lines.join("\n");
        if (binding.mode === "tui") {
            if (!binding.tuiFactoryActive) {
                try {
                    binding.ui.setWidget(PROGRESS_WIDGET_KEY, (tui) => {
                        binding.tuiRef = tui;
                        return {
                            render: (renderWidth) => {
                                const width = resolveRenderWidth(tui, renderWidth);
                                if (width <= 0)
                                    return [];
                                const current = this.lines(this.now());
                                return current ? current.map(line => truncatePlain(line, width)) : [];
                            },
                            invalidate() {
                                /* render reads the live entry snapshot */
                            },
                        };
                    }, { placement: PROGRESS_WIDGET_PLACEMENT });
                    binding.tuiFactoryActive = true;
                    binding.displayed = true;
                    binding.lastKey = key;
                }
                catch {
                    /* registration failure is retried on the next cycle */
                }
                return;
            }
            if (binding.lastKey === key)
                return;
            binding.lastKey = key;
            try {
                binding.tuiRef?.requestRender?.();
            }
            catch {
                /* best-effort redraw */
            }
            return;
        }
        if (binding.displayed && binding.lastKey === key)
            return;
        try {
            // RPC and other text-array hosts clear with undefined, never [].
            binding.ui.setWidget(PROGRESS_WIDGET_KEY, [...lines], { placement: PROGRESS_WIDGET_PLACEMENT });
            binding.displayed = true;
            binding.lastKey = key;
        }
        catch {
            /* UI failure never blocks the call; retry on the next tick */
        }
    }
    stopEntry(entry) {
        if (entry.stopped)
            return;
        entry.stopped = true;
        if (this.entries.get(entry.key) === entry)
            this.entries.delete(entry.key);
        if (this.binding && this.visible().length > 0) {
            this.requestRender(true);
            this.ensureTick();
        }
        else {
            this.withdraw();
        }
        if (this.binding) {
            if (this.binding.revealTimer) {
                clearTimeout(this.binding.revealTimer);
                this.binding.revealTimer = undefined;
            }
            this.ensureRevealTimer();
        }
        pruneHost(this.ownerKey);
    }
    withdraw() {
        const binding = this.binding;
        if (!binding)
            return;
        for (const timer of [binding.revealTimer, binding.tickTimer, binding.renderTimer]) {
            if (timer)
                clearTimeout(timer);
        }
        binding.revealTimer = binding.tickTimer = binding.renderTimer = undefined;
        const wasDisplayed = binding.displayed || binding.tuiFactoryActive;
        binding.displayed = false;
        binding.tuiFactoryActive = false;
        binding.tuiRef = undefined;
        binding.lastKey = undefined;
        binding.lastRenderAt = undefined;
        if (wasDisplayed) {
            try {
                binding.ui.setWidget(PROGRESS_WIDGET_KEY, undefined);
            }
            catch {
                /* withdrawal is best-effort */
            }
        }
    }
}
/** Hosts by project+session identity; each owns its entries, timers and handles. */
const hosts = new Map();
let boundPis = new WeakSet();
function ownerKeyOf(ctx) {
    try {
        if (!ctx || typeof ctx !== "object")
            return undefined;
        if (ctx.mode === "print" || ctx.mode === "json" || ctx.hasUI === false)
            return undefined;
        if (!ctx.ui || typeof ctx.ui.setWidget !== "function")
            return undefined;
        const raw = typeof ctx.cwd === "string" ? ctx.cwd.trim() : "";
        if (!raw)
            return undefined;
        const project = raw.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
        const sessionId = sessionIdOf(ctx);
        if (!sessionId)
            return undefined;
        return `${isWindowsAbsolute(project) ? project.toLowerCase() : project}\u0000${sessionId}`;
    }
    catch {
        return undefined;
    }
}
function hostFor(ctx) {
    const key = ownerKeyOf(ctx);
    if (!key)
        return undefined;
    const existing = hosts.get(key);
    if (existing && !existing.isIdle())
        return existing;
    const host = new HostProgress(key);
    hosts.set(key, host);
    return host;
}
function pruneHost(key) {
    const host = hosts.get(key);
    if (host && host.isIdle())
        hosts.delete(key);
}
/**
 * One physical widget slot per UI object: when a host claims a UI already
 * used by another host, the previous display is withdrawn through its own
 * channel first, so two sessions never fight over the same widget key.
 */
function claimUi(claimant, ui) {
    for (const [key, host] of hosts) {
        if (host !== claimant && host.ownsUi(ui)) {
            host.shutdown();
            hosts.delete(key);
        }
    }
}
export function startProgress(ctx, info) {
    try {
        return hostFor(ctx)?.start(ctx, info) ?? noopHandle();
    }
    catch {
        return noopHandle();
    }
}
/**
 * Bind main-session grep/find tool events once from extension-main. Handlers
 * are synchronous, guarded, scoped to the event's own session host, and never
 * throw into the host. Forge search off means native tools run: no Forge
 * budget exists, so nothing is displayed for them.
 */
export function bindProgress(pi) {
    try {
        if (!pi || (typeof pi !== "object" && typeof pi !== "function"))
            return;
        if (boundPis.has(pi))
            return;
        boundPis.add(pi);
        const on = pi.on;
        if (typeof on !== "function")
            return;
        const register = (event, handler) => {
            try {
                on.call(pi, event, (evt, ctx) => {
                    try {
                        handler(evt, ctx);
                    }
                    catch {
                        /* progress must never block tool execution */
                    }
                });
            }
            catch {
                /* older/mock hosts may not support every lifecycle event */
            }
        };
        const releaseHost = (ctx) => {
            const key = ownerKeyOf(ctx);
            if (key === undefined)
                return;
            hosts.get(key)?.shutdown();
            hosts.delete(key);
        };
        const handleOf = (ctx, id) => {
            if (!id)
                return undefined;
            const host = hosts.get(ownerKeyOf(ctx) ?? "");
            return host?.toolHandles.get(id);
        };
        register("session_start", (_event, ctx) => hostFor(ctx)?.bind(ctx));
        register("session_before_switch", (_event, ctx) => releaseHost(ctx));
        register("session_shutdown", (_event, ctx) => releaseHost(ctx));
        register("tool_execution_start", (event, ctx) => {
            if (!event || (event.toolName !== "grep" && event.toolName !== "find"))
                return;
            if (!forgeSearchEnabled())
                return;
            const id = typeof event.toolCallId === "string" ? event.toolCallId.trim() : "";
            if (!id)
                return;
            const host = hostFor(ctx);
            if (!host)
                return;
            host.toolHandles.get(id)?.stop();
            host.toolHandles.set(id, host.start(ctx, {
                id,
                kind: "search",
                seconds: 30,
                scope: event.args && typeof event.args === "object" && typeof event.args.path === "string" ? event.args.path : undefined,
            }));
        });
        register("tool_execution_update", (event, ctx) => {
            handleOf(ctx, typeof event?.toolCallId === "string" ? event.toolCallId : "")?.output();
        });
        register("tool_execution_end", (event, ctx) => {
            const id = typeof event?.toolCallId === "string" ? event.toolCallId : "";
            const host = hosts.get(ownerKeyOf(ctx) ?? "");
            const handle = host?.toolHandles.get(id);
            if (!handle || !host)
                return;
            host.toolHandles.delete(id);
            handle.stop();
            pruneHost(ownerKeyOf(ctx) ?? "");
        });
    }
    catch {
        /* binding is best-effort */
    }
}
/** Test-only reset; production code never calls this. */
export function __resetProgressForTests() {
    for (const host of hosts.values())
        host.shutdown();
    hosts.clear();
    boundPis = new WeakSet();
}
