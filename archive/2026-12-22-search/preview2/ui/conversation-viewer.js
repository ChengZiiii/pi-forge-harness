/**
 * conversation-viewer.ts — Live conversation overlay for viewing agent sessions.
 *
 * Displays a scrollable, live-updating view of an agent's conversation.
 * Subscribes to session events for real-time streaming updates.
 */
import { getUiStyle } from "../agent-registry.js";
import { extractText } from "../context.js";
import { getLanguage, t } from "../i18n.js";
import { getLifetimeTotal, getSessionContextPercent } from "../usage.js";
import { buildInvocationTags, describeActivity, formatDuration, formatSessionTokens, getDisplayName, getPromptModeLabel } from "./agent-format.js";
import { getTimeSpinnerFrame } from "./animation.js";
import { activeTheme, fastTruncate, getBoxChars, padAndTruncate } from "./theme.js";
import { matchesKey, visibleWidth, wrapTextWithAnsi } from "./tui-shim.js";
function isBashExecution(msg) {
    return typeof msg === "object" && msg !== null && msg.role === "bashExecution";
}
/** Base lines consumed by chrome: top border + header + header sep + footer sep + footer + bottom border. */
const CHROME_LINES_BASE = 6;
const MIN_VIEWPORT = 3;
/** Height ceiling shared by the overlay's `maxHeight` and the viewer's internal viewport cap. */
export const VIEWPORT_HEIGHT_PCT = 70;
const RUNNING_LABEL_EN = "Hermes is working:";
const RUNNING_LABEL_ZH = "Hermes 正在工作：";
function runningLabel() {
    return t(RUNNING_LABEL_EN, RUNNING_LABEL_ZH);
}
/** Match both language forms so cached running lines survive a language switch. */
function hasRunningLabel(line) {
    return line.includes(RUNNING_LABEL_EN) || line.includes(RUNNING_LABEL_ZH);
}
export class ConversationViewer {
    tui;
    session;
    record;
    activity;
    theme;
    done;
    scrollOffset = 0;
    autoScroll = true;
    unsubscribe;
    lastInnerW = 0;
    closed = false;
    // ── Performance: debounced render ──
    /** Timestamp of the last actual render for rate limiting. */
    lastRenderTime = 0;
    /** True while a microtask render is pending. */
    renderPending = false;
    /** Coalesce timer handle for scheduling a render after rate-limit window. */
    coalesceTimer = null;
    /** Minimum gap between consecutive renders (60 fps cap). */
    static MIN_RENDER_GAP_MS = 16;
    // ── Performance: incremental content cache ──
    /** Cached content lines from the last buildContentLines() call. */
    cachedContentLines = [];
    /** Number of messages processed into cachedContentLines. */
    cachedMessageCount = 0;
    /** Width used when building cachedContentLines (invalidates on resize). */
    cachedWidth = 0;
    /** UI language used when building cachedContentLines (invalidates on language switch). */
    cachedLanguage;
    constructor(tui, session, record, activity, theme, done) {
        this.tui = tui;
        this.session = session;
        this.record = record;
        this.activity = activity;
        this.theme = theme;
        this.done = done;
        this.unsubscribe = session.subscribe(() => {
            if (this.closed)
                return;
            this.requestRender();
        });
    }
    /**
     * Debounced render request with rate limiting.
     * Coalesces rapid session events into a single render via queueMicrotask.
     * Falls back to setTimeout when rate-limited to ensure the final state
     * is always rendered, even if session events stop during a rate-limit window.
     * Never renders more than ~60fps.
     */
    requestRender() {
        if (this.closed)
            return;
        const now = Date.now();
        const elapsed = now - this.lastRenderTime;
        // Rate limit: if we rendered within the last MIN_RENDER_GAP_MS,
        // schedule a coalesced render after the window expires.
        if (this.lastRenderTime > 0 && elapsed < ConversationViewer.MIN_RENDER_GAP_MS) {
            if (!this.coalesceTimer && !this.renderPending) {
                this.coalesceTimer = setTimeout(() => {
                    this.coalesceTimer = null;
                    this.lastRenderTime = 0; // force allow
                    this.requestRender();
                }, ConversationViewer.MIN_RENDER_GAP_MS - elapsed);
            }
            return;
        }
        // Avoid stacking multiple microtasks during synchronous event bursts.
        if (this.renderPending)
            return;
        this.renderPending = true;
        queueMicrotask(() => {
            this.renderPending = false;
            if (this.closed)
                return;
            this.lastRenderTime = Date.now();
            this.tui.requestRender();
        });
    }
    handleInput(data) {
        if (matchesKey(data, "escape") || matchesKey(data, "q")) {
            this.closed = true;
            this.done(undefined);
            return;
        }
        const totalLines = this.buildContentLinesCached(this.lastInnerW).length;
        const viewportHeight = this.viewportHeight();
        const maxScroll = Math.max(0, totalLines - viewportHeight);
        if (matchesKey(data, "up") || matchesKey(data, "k")) {
            this.scrollOffset = Math.max(0, this.scrollOffset - 1);
            this.autoScroll = this.scrollOffset >= maxScroll;
        }
        else if (matchesKey(data, "down") || matchesKey(data, "j")) {
            this.scrollOffset = Math.min(maxScroll, this.scrollOffset + 1);
            this.autoScroll = this.scrollOffset >= maxScroll;
        }
        else if (matchesKey(data, "pageUp") || matchesKey(data, "shift+up")) {
            this.scrollOffset = Math.max(0, this.scrollOffset - viewportHeight);
            this.autoScroll = false;
        }
        else if (matchesKey(data, "pageDown") || matchesKey(data, "shift+down")) {
            this.scrollOffset = Math.min(maxScroll, this.scrollOffset + viewportHeight);
            this.autoScroll = this.scrollOffset >= maxScroll;
        }
        else if (matchesKey(data, "home")) {
            this.scrollOffset = 0;
            this.autoScroll = false;
        }
        else if (matchesKey(data, "end")) {
            this.scrollOffset = maxScroll;
            this.autoScroll = true;
        }
    }
    render(width) {
        if (width < 6)
            return []; // too narrow for any meaningful rendering
        const th = activeTheme(this.theme);
        const box = getBoxChars();
        const activeUiStyle = getUiStyle();
        const innerW = width - 4; // border + padding
        this.lastInnerW = innerW;
        const lines = [];
        const row = (content) => {
            const body = padAndTruncate(content, innerW);
            if (activeUiStyle === "plain") {
                return `  ${body}  `;
            }
            return `${th.fg("border", box.l)} ${body} ${th.fg("border", box.r)}`;
        };
        let hrTop = "";
        let hrBot = "";
        let hrMid = "";
        if (activeUiStyle === "plain") {
            hrTop = "-".repeat(width);
            hrBot = "-".repeat(width);
            hrMid = "-".repeat(innerW + 4);
        }
        else {
            hrTop = th.fg("border", `${box.tl}${box.h.repeat(width - 2)}${box.tr}`);
            hrBot = th.fg("border", `${box.bl}${box.h.repeat(width - 2)}${box.br}`);
            hrMid = row(th.fg("dim", box.h.repeat(innerW)));
        }
        // Header
        lines.push(hrTop);
        const name = getDisplayName(this.record.type);
        const modeLabel = getPromptModeLabel(this.record.type);
        const modeTag = modeLabel ? ` ${th.fg("dim", `(${modeLabel})`)}` : "";
        const statusIcon = this.record.status === "running"
            ? th.fg("accent", "●")
            : this.record.status === "completed"
                ? th.fg("success", "✓")
                : this.record.status === "error"
                    ? th.fg("error", "✗")
                    : th.fg("dim", "○");
        const duration = formatDuration(this.record.startedAt ?? 0, this.record.completedAt);
        const headerParts = [duration];
        const toolUses = this.activity?.toolUses ?? this.record.toolUses;
        if (toolUses > 0)
            headerParts.unshift(t(`${toolUses} tool${toolUses === 1 ? "" : "s"}`, `${toolUses} 次工具`));
        const tokens = getLifetimeTotal(this.activity?.lifetimeUsage);
        if (tokens > 0) {
            const percent = getSessionContextPercent(this.activity?.session);
            headerParts.push(formatSessionTokens(tokens, percent, th, this.record.compactionCount));
        }
        lines.push(row(`${statusIcon} ${th.bold(name)}${modeTag}  ${th.fg("muted", this.record.description)} ${th.fg("dim", "·")} ${th.fg("dim", headerParts.join(" · "))}`));
        const invocationLine = this.invocationLine();
        if (invocationLine)
            lines.push(row(invocationLine));
        lines.push(hrMid);
        // Content area — incremental cache: only rebuild when messages change or width changes
        const contentLines = this.buildContentLinesCached(innerW);
        const viewportHeight = this.viewportHeight();
        const maxScroll = Math.max(0, contentLines.length - viewportHeight);
        if (this.autoScroll) {
            this.scrollOffset = maxScroll;
        }
        const visibleStart = Math.min(this.scrollOffset, maxScroll);
        const visible = contentLines.slice(visibleStart, visibleStart + viewportHeight);
        for (let i = 0; i < viewportHeight; i++) {
            lines.push(row(visible[i] ?? ""));
        }
        // Footer
        lines.push(hrMid);
        const scrollPct = contentLines.length <= viewportHeight
            ? "100%"
            : `${Math.round(((visibleStart + viewportHeight) / contentLines.length) * 100)}%`;
        const footerLeft = th.fg("dim", `${contentLines.length} ${t("lines", "行")} · ${scrollPct}`);
        const footerRight = th.fg("dim", t("↑↓ scroll · PgUp/PgDn or Shift+↑↓ · Esc close", "↑↓ 滚动 · PgUp/PgDn 或 Shift+↑↓ · Esc 关闭"));
        const footerGap = Math.max(1, innerW - visibleWidth(footerLeft) - visibleWidth(footerRight));
        lines.push(row(footerLeft + " ".repeat(footerGap) + footerRight));
        lines.push(hrBot);
        return lines;
    }
    invalidate() {
        // Clear content cache on theme/style change
        this.cachedContentLines = [];
        this.cachedMessageCount = 0;
        this.cachedWidth = 0;
        this.cachedLanguage = undefined;
    }
    dispose() {
        this.closed = true;
        if (this.coalesceTimer) {
            clearTimeout(this.coalesceTimer);
            this.coalesceTimer = null;
        }
        if (this.unsubscribe) {
            this.unsubscribe();
            this.unsubscribe = undefined;
        }
        this.cachedContentLines = [];
        this.cachedMessageCount = 0;
        this.cachedLanguage = undefined;
    }
    // ---- Private ----
    /**
     * Incremental content cache: only processes NEW messages since last render.
     * Falls back to full rebuild when width changes or cache is empty.
     */
    buildContentLinesCached(width) {
        if (width <= 0)
            return [];
        const messages = this.session.messages;
        const msgCount = messages.length;
        const language = getLanguage();
        // Full rebuild needed: width/language changed, cache empty, or messages were removed
        if (width !== this.cachedWidth
            || language !== this.cachedLanguage
            || this.cachedContentLines.length === 0
            || msgCount < this.cachedMessageCount) {
            this.cachedContentLines = this.buildContentLines(width);
            this.cachedMessageCount = msgCount;
            this.cachedWidth = width;
            this.cachedLanguage = language;
            return this.cachedContentLines;
        }
        // Incremental: only process new messages and append to cache
        if (msgCount === this.cachedMessageCount) {
            // No new messages — just update the spinner line at the end if running
            this.cachedContentLines = this.updateRunningLine(this.cachedContentLines, width);
            return this.cachedContentLines;
        }
        // Remove the old running line (last line) if it exists, before appending new content
        const cached = this.cachedContentLines;
        const lastLine = cached.length > 0 ? cached[cached.length - 1] : "";
        const hasOldRunningLine = hasRunningLabel(lastLine);
        const base = hasOldRunningLine ? cached.slice(0, -1) : cached;
        // Process only new messages (from cachedMessageCount to msgCount)
        const activeUiStyle = getUiStyle();
        const th = activeTheme(this.theme);
        const newLines = [];
        // Track separator state like the original buildContentLines loop.
        // Only add a blank separator line if the previous message actually produced output.
        let needsSeparator = base.length > 0;
        for (let i = this.cachedMessageCount; i < msgCount; i++) {
            const msg = messages[i];
            const linesBefore = newLines.length;
            if (needsSeparator) {
                newLines.push("");
            }
            this.renderMessage(msg, width, activeUiStyle, th, newLines);
            // If renderMessage added content, future messages need a separator.
            // If it was skipped (empty/unknown), remove the phantom separator.
            if (newLines.length === linesBefore + 1 && needsSeparator) {
                // Only the separator was added — message produced no content. Remove it.
                newLines.pop();
            }
            else if (newLines.length > linesBefore) {
                needsSeparator = true;
            }
        }
        // Apply truncation to new lines
        const truncatedNew = newLines.map(l => fastTruncate(l, width));
        const updatedLines = [...base, ...truncatedNew];
        this.cachedContentLines = updatedLines;
        this.cachedMessageCount = msgCount;
        this.cachedWidth = width;
        // Append running line for active agents
        this.cachedContentLines = this.updateRunningLine(this.cachedContentLines, width);
        return this.cachedContentLines;
    }
    /**
     * Update only the running spinner line at the end (cheap: no message re-processing).
     */
    updateRunningLine(lines, width) {
        if (this.record.status !== "running" || !this.activity)
            return lines;
        const activeUiStyle = getUiStyle();
        const spinnerFrame = getTimeSpinnerFrame();
        const act = describeActivity(this.activity.activeTools, this.activity.responseText);
        const label = runningLabel();
        let runningLineStr = `  \x1b[38;2;255;165;0m${spinnerFrame}\x1b[0m \x1b[38;2;168;100;255m${label}\x1b[0m \x1b[3m${act}\x1b[0m`;
        if (activeUiStyle === "retro") {
            runningLineStr = `  \x1b[33m${spinnerFrame}\x1b[0m \x1b[35;1m${label}\x1b[0m \x1b[3m${act}\x1b[0m`;
        }
        else if (activeUiStyle === "plain") {
            runningLineStr = `  ${spinnerFrame} ${label} ${act}`;
        }
        // Check if last line is the running line (matches a known running label)
        const last = lines.length > 0 ? lines[lines.length - 1] : "";
        const isRunningLine = hasRunningLabel(last);
        const newLine = fastTruncate(runningLineStr, width);
        if (isRunningLine) {
            // Replace in-place — avoid array copy
            lines[lines.length - 1] = newLine;
            return lines;
        }
        // No running line yet — append with separator for visual consistency
        return [...lines, "", newLine];
    }
    /**
     * Render a single message into the output lines array.
     * Extracted from buildContentLines for incremental reuse.
     */
    renderMessage(msg, width, activeUiStyle, th, lines) {
        if (msg.role === "user") {
            const text = typeof msg.content === "string"
                ? msg.content
                : extractText(msg.content);
            if (!text.trim())
                return;
            let header = ` \x1b[48;2;0;100;160;38;2;255;255;255;1m 👤 ${t("USER", "用户")} \x1b[0m`;
            let border = " \x1b[38;2;0;160;220m│\x1b[0m";
            if (activeUiStyle === "retro") {
                header = ` \x1b[44;37;1m 👤 ${t("USER", "用户")} \x1b[0m`;
                border = " \x1b[36m|\x1b[0m";
            }
            else if (activeUiStyle === "plain") {
                header = ` 👤 ${t("USER", "用户")} `;
                border = " |";
            }
            lines.push(header);
            for (const line of wrapTextWithAnsi(text.trim(), width - 3)) {
                lines.push(`${border} ${line}`);
            }
        }
        else if (msg.role === "assistant") {
            const textParts = [];
            const toolCalls = [];
            for (const c of msg.content) {
                if (c.type === "text" && c.text)
                    textParts.push(c.text);
                else if (c.type === "toolCall") {
                    toolCalls.push(c.name ?? c.toolName ?? t("unknown", "未知"));
                }
            }
            let header = " \x1b[48;2;100;50;180;38;2;255;255;255;1m 🤖 HERMES \x1b[0m";
            let border = " \x1b[38;2;150;80;220m│\x1b[0m";
            if (activeUiStyle === "retro") {
                header = " \x1b[45;37;1m 🤖 HERMES \x1b[0m";
                border = " \x1b[35m|\x1b[0m";
            }
            else if (activeUiStyle === "plain") {
                header = " 🤖 HERMES ";
                border = " |";
            }
            lines.push(header);
            if (textParts.length > 0) {
                for (const line of wrapTextWithAnsi(textParts.join("\n").trim(), width - 3)) {
                    lines.push(`${border} ${line}`);
                }
            }
            for (const name of toolCalls) {
                let callLine = ` \x1b[38;2;150;80;220m│\x1b[0m   \x1b[38;2;220;120;0m${t(`⚡ [Tool Invoke: ${name}]`, `⚡ [工具调用：${name}]`)}\x1b[0m`;
                if (activeUiStyle === "retro") {
                    callLine = ` \x1b[35m|\x1b[0m   \x1b[33m${t(`⚡ [Tool Invoke: ${name}]`, `⚡ [工具调用：${name}]`)}\x1b[0m`;
                }
                else if (activeUiStyle === "plain") {
                    callLine = ` |   ${t(`⚡ [Tool Invoke: ${name}]`, `⚡ [工具调用：${name}]`)}`;
                }
                lines.push(callLine);
            }
        }
        else if (msg.role === "toolResult") {
            const text = extractText(msg.content);
            const truncated = text.length > 800 ? `${text.slice(0, 800)}\n${t("... (truncated)", "…（已截断）")}` : text;
            const trimmedTruncated = truncated.trim();
            if (!trimmedTruncated)
                return;
            const innerW = width - 6;
            if (innerW > 10) {
                const headerText = t(" 🔧 Tool Result ", " 🔧 工具结果 ");
                const dashCount = Math.max(2, innerW - visibleWidth(headerText) - 2);
                const box = getBoxChars();
                let topBorder = `\x1b[38;2;220;120;0m${box.tl}${box.h}${box.h}${headerText}${box.h.repeat(dashCount)}${box.tr}\x1b[0m`;
                let bottomBorder = `\x1b[38;2;220;120;0m${box.bl}${box.h.repeat(innerW + 2)}${box.br}\x1b[0m`;
                let leftBorder = "\x1b[38;2;220;120;0m│\x1b[0m";
                let rightBorder = "\x1b[38;2;220;120;0m│\x1b[0m";
                if (activeUiStyle === "retro") {
                    topBorder = `\x1b[33m${box.tl}${box.h}${box.h}${headerText}${box.h.repeat(dashCount)}${box.tr}\x1b[0m`;
                    bottomBorder = `\x1b[33m${box.bl}${box.h.repeat(innerW + 2)}${box.br}\x1b[0m`;
                    leftBorder = "\x1b[33m|\x1b[0m";
                    rightBorder = "\x1b[33m|\x1b[0m";
                }
                else if (activeUiStyle === "plain") {
                    topBorder = `${box.tl}${box.h}${box.h}${headerText}${box.h.repeat(dashCount)}${box.tr}`;
                    bottomBorder = `${box.bl}${box.h.repeat(innerW + 2)}${box.br}`;
                    leftBorder = "|";
                    rightBorder = "|";
                }
                lines.push(`   ${topBorder}`);
                for (const line of wrapTextWithAnsi(trimmedTruncated, innerW)) {
                    const paddedLine = line + " ".repeat(Math.max(0, innerW - visibleWidth(line)));
                    lines.push(`   ${leftBorder} ${paddedLine} ${rightBorder}`);
                }
                lines.push(`   ${bottomBorder}`);
            }
            else {
                lines.push(th.fg("warning", t("[Result]", "[结果]")));
                for (const line of wrapTextWithAnsi(trimmedTruncated, width)) {
                    lines.push(th.fg("dim", line));
                }
            }
        }
        else if (isBashExecution(msg)) {
            const bash = msg;
            const command = bash.command || "";
            const output = bash.output || "";
            const innerW = width - 6;
            if (innerW > 10) {
                const headerText = t(" 💻 Bash Command ", " 💻 Bash 命令 ");
                const dashCount = Math.max(2, innerW - visibleWidth(headerText) - 2);
                let topBorder = `\x1b[38;2;0;160;220m╭──${headerText}${"─".repeat(dashCount)}╮\x1b[0m`;
                let bottomBorder = `\x1b[38;2;0;160;220m╰${"─".repeat(innerW + 2)}╯\x1b[0m`;
                let leftBorder = "\x1b[38;2;0;160;220m│\x1b[0m";
                let rightBorder = "\x1b[38;2;0;160;220m│\x1b[0m";
                let midBorder = `\x1b[38;2;0;160;220m├${"─".repeat(innerW + 2)}┤\x1b[0m`;
                let cmdPrefix = "\x1b[1m$ ";
                let cmdSuffix = "\x1b[0m";
                let outPrefix = "\x1b[2m";
                let outSuffix = "\x1b[0m";
                if (activeUiStyle === "retro") {
                    topBorder = `\x1b[36m+--${headerText}${"-".repeat(dashCount)}+\x1b[0m`;
                    bottomBorder = `\x1b[36m+${"-".repeat(innerW + 2)}+\x1b[0m`;
                    leftBorder = "\x1b[36m|\x1b[0m";
                    rightBorder = "\x1b[36m|\x1b[0m";
                    midBorder = `\x1b[36m+${"-".repeat(innerW + 2)}+\x1b[0m`;
                }
                else if (activeUiStyle === "plain") {
                    topBorder = `+--${headerText}${"-".repeat(dashCount)}+`;
                    bottomBorder = `+${"-".repeat(innerW + 2)}+`;
                    leftBorder = "|";
                    rightBorder = "|";
                    midBorder = `+${"-".repeat(innerW + 2)}+`;
                    cmdPrefix = "$ ";
                    cmdSuffix = "";
                    outPrefix = "";
                    outSuffix = "";
                }
                lines.push(`   ${topBorder}`);
                const cmdLineStr = `${cmdPrefix}${command.slice(0, innerW - 2)}${cmdSuffix}`;
                lines.push(`   ${leftBorder} ${cmdLineStr}${" ".repeat(Math.max(0, innerW - visibleWidth(`${cmdPrefix}${command.slice(0, innerW - 2)}${cmdSuffix}`)))} ${rightBorder}`);
                if (output.trim()) {
                    lines.push(`   ${midBorder}`);
                    const outTrunc = output.length > 800 ? `${output.slice(0, 800)}\n${t("... (truncated)", "…（已截断）")}` : output;
                    for (const line of wrapTextWithAnsi(outTrunc.trim(), innerW)) {
                        const paddedLine = line + " ".repeat(Math.max(0, innerW - visibleWidth(line)));
                        lines.push(`   ${leftBorder} ${outPrefix}${paddedLine}${outSuffix} ${rightBorder}`);
                    }
                }
                lines.push(`   ${bottomBorder}`);
            }
            else {
                lines.push(th.fg("accent", `$ ${command}`));
                const trimmedOutput = output.trim();
                if (trimmedOutput) {
                    for (const line of wrapTextWithAnsi(trimmedOutput, width)) {
                        lines.push(th.fg("dim", line));
                    }
                }
            }
        }
        else {
            return;
        }
    }
    viewportHeight() {
        // Cap mirrors the overlay's maxHeight — otherwise the viewer would render
        // more lines than the overlay shows and clip the footer.
        const maxRows = Math.floor((this.tui.terminal.rows * VIEWPORT_HEIGHT_PCT) / 100);
        return Math.max(MIN_VIEWPORT, maxRows - this.chromeLines());
    }
    chromeLines() {
        return CHROME_LINES_BASE + (this.invocationLine() ? 1 : 0);
    }
    invocationLine() {
        const activeUiStyle = getUiStyle();
        const th = activeTheme(this.theme);
        const { modelName, tags } = buildInvocationTags(this.record.invocation);
        const parts = modelName ? [modelName, ...tags] : tags;
        if (parts.length === 0)
            return undefined;
        const arrow = activeUiStyle === "plain" ? "-> " : "  ↳ ";
        return th.fg("dim", `${arrow}${parts.join(" · ")}`);
    }
    buildContentLines(width) {
        if (width <= 0)
            return [];
        const activeUiStyle = getUiStyle();
        const th = activeTheme(this.theme);
        const messages = this.session.messages;
        const lines = [];
        if (messages.length === 0) {
            lines.push(th.fg("dim", t("(waiting for first message...)", "（等待首条消息…）")));
            return lines;
        }
        let needsSeparator = false;
        for (const msg of messages) {
            if (needsSeparator) {
                lines.push("");
            }
            if (msg.role === "user") {
                const text = typeof msg.content === "string"
                    ? msg.content
                    : extractText(msg.content);
                if (!text.trim())
                    continue;
                let header = ` \x1b[48;2;0;100;160;38;2;255;255;255;1m 👤 ${t("USER", "用户")} \x1b[0m`;
                let border = " \x1b[38;2;0;160;220m│\x1b[0m";
                if (activeUiStyle === "retro") {
                    header = ` \x1b[44;37;1m 👤 ${t("USER", "用户")} \x1b[0m`;
                    border = " \x1b[36m|\x1b[0m";
                }
                else if (activeUiStyle === "plain") {
                    header = ` 👤 ${t("USER", "用户")} `;
                    border = " |";
                }
                lines.push(header);
                for (const line of wrapTextWithAnsi(text.trim(), width - 3)) {
                    lines.push(`${border} ${line}`);
                }
            }
            else if (msg.role === "assistant") {
                const textParts = [];
                const toolCalls = [];
                for (const c of msg.content) {
                    if (c.type === "text" && c.text)
                        textParts.push(c.text);
                    else if (c.type === "toolCall") {
                        toolCalls.push(c.name ?? c.toolName ?? t("unknown", "未知"));
                    }
                }
                let header = " \x1b[48;2;100;50;180;38;2;255;255;255;1m 🤖 HERMES \x1b[0m";
                let border = " \x1b[38;2;150;80;220m│\x1b[0m";
                if (activeUiStyle === "retro") {
                    header = " \x1b[45;37;1m 🤖 HERMES \x1b[0m";
                    border = " \x1b[35m|\x1b[0m";
                }
                else if (activeUiStyle === "plain") {
                    header = " 🤖 HERMES ";
                    border = " |";
                }
                lines.push(header);
                if (textParts.length > 0) {
                    for (const line of wrapTextWithAnsi(textParts.join("\n").trim(), width - 3)) {
                        lines.push(`${border} ${line}`);
                    }
                }
                for (const name of toolCalls) {
                    let callLine = ` \x1b[38;2;150;80;220m│\x1b[0m   \x1b[38;2;220;120;0m${t(`⚡ [Tool Invoke: ${name}]`, `⚡ [工具调用：${name}]`)}\x1b[0m`;
                    if (activeUiStyle === "retro") {
                        callLine = ` \x1b[35m|\x1b[0m   \x1b[33m${t(`⚡ [Tool Invoke: ${name}]`, `⚡ [工具调用：${name}]`)}\x1b[0m`;
                    }
                    else if (activeUiStyle === "plain") {
                        callLine = ` |   ${t(`⚡ [Tool Invoke: ${name}]`, `⚡ [工具调用：${name}]`)}`;
                    }
                    lines.push(callLine);
                }
            }
            else if (msg.role === "toolResult") {
                const text = extractText(msg.content);
                const truncated = text.length > 800 ? `${text.slice(0, 800)}\n${t("... (truncated)", "…（已截断）")}` : text;
                const trimmedTruncated = truncated.trim();
                if (!trimmedTruncated)
                    continue;
                const innerW = width - 6;
                if (innerW > 10) {
                    const headerText = t(" 🔧 Tool Result ", " 🔧 工具结果 ");
                    const dashCount = Math.max(2, innerW - visibleWidth(headerText) - 2);
                    const box = getBoxChars();
                    let topBorder = `\x1b[38;2;220;120;0m${box.tl}${box.h}${box.h}${headerText}${box.h.repeat(dashCount)}${box.tr}\x1b[0m`;
                    let bottomBorder = `\x1b[38;2;220;120;0m${box.bl}${box.h.repeat(innerW + 2)}${box.br}\x1b[0m`;
                    let leftBorder = "\x1b[38;2;220;120;0m│\x1b[0m";
                    let rightBorder = "\x1b[38;2;220;120;0m│\x1b[0m";
                    if (activeUiStyle === "retro") {
                        topBorder = `\x1b[33m${box.tl}${box.h}${box.h}${headerText}${box.h.repeat(dashCount)}${box.tr}\x1b[0m`;
                        bottomBorder = `\x1b[33m${box.bl}${box.h.repeat(innerW + 2)}${box.br}\x1b[0m`;
                        leftBorder = "\x1b[33m|\x1b[0m";
                        rightBorder = "\x1b[33m|\x1b[0m";
                    }
                    else if (activeUiStyle === "plain") {
                        topBorder = `${box.tl}${box.h}${box.h}${headerText}${box.h.repeat(dashCount)}${box.tr}`;
                        bottomBorder = `${box.bl}${box.h.repeat(innerW + 2)}${box.br}`;
                        leftBorder = "|";
                        rightBorder = "|";
                    }
                    lines.push(`   ${topBorder}`);
                    for (const line of wrapTextWithAnsi(trimmedTruncated, innerW)) {
                        const paddedLine = line + " ".repeat(Math.max(0, innerW - visibleWidth(line)));
                        lines.push(`   ${leftBorder} ${paddedLine} ${rightBorder}`);
                    }
                    lines.push(`   ${bottomBorder}`);
                }
                else {
                    lines.push(th.fg("warning", t("[Result]", "[结果]")));
                    for (const line of wrapTextWithAnsi(trimmedTruncated, width)) {
                        lines.push(th.fg("dim", line));
                    }
                }
            }
            else if (isBashExecution(msg)) {
                const bash = msg;
                const command = bash.command || "";
                const output = bash.output || "";
                const innerW = width - 6;
                if (innerW > 10) {
                    const headerText = t(" 💻 Bash Command ", " 💻 Bash 命令 ");
                    const dashCount = Math.max(2, innerW - visibleWidth(headerText) - 2);
                    let topBorder = `\x1b[38;2;0;160;220m╭──${headerText}${"─".repeat(dashCount)}╮\x1b[0m`;
                    let bottomBorder = `\x1b[38;2;0;160;220m╰${"─".repeat(innerW + 2)}╯\x1b[0m`;
                    let leftBorder = "\x1b[38;2;0;160;220m│\x1b[0m";
                    let rightBorder = "\x1b[38;2;0;160;220m│\x1b[0m";
                    let midBorder = `\x1b[38;2;0;160;220m├${"─".repeat(innerW + 2)}┤\x1b[0m`;
                    let cmdPrefix = "\x1b[1m$ ";
                    let cmdSuffix = "\x1b[0m";
                    let outPrefix = "\x1b[2m";
                    let outSuffix = "\x1b[0m";
                    if (activeUiStyle === "retro") {
                        topBorder = `\x1b[36m+--${headerText}${"-".repeat(dashCount)}+\x1b[0m`;
                        bottomBorder = `\x1b[36m+${"-".repeat(innerW + 2)}+\x1b[0m`;
                        leftBorder = "\x1b[36m|\x1b[0m";
                        rightBorder = "\x1b[36m|\x1b[0m";
                        midBorder = `\x1b[36m+${"-".repeat(innerW + 2)}+\x1b[0m`;
                    }
                    else if (activeUiStyle === "plain") {
                        topBorder = `+--${headerText}${"-".repeat(dashCount)}+`;
                        bottomBorder = `+${"-".repeat(innerW + 2)}+`;
                        leftBorder = "|";
                        rightBorder = "|";
                        midBorder = `+${"-".repeat(innerW + 2)}+`;
                        cmdPrefix = "$ ";
                        cmdSuffix = "";
                        outPrefix = "";
                        outSuffix = "";
                    }
                    lines.push(`   ${topBorder}`);
                    const cmdLineStr = `${cmdPrefix}${command.slice(0, innerW - 2)}${cmdSuffix}`;
                    lines.push(`   ${leftBorder} ${cmdLineStr}${" ".repeat(Math.max(0, innerW - visibleWidth(`${cmdPrefix}${command.slice(0, innerW - 2)}${cmdSuffix}`)))} ${rightBorder}`);
                    if (output.trim()) {
                        lines.push(`   ${midBorder}`);
                        const outTrunc = output.length > 800 ? `${output.slice(0, 800)}\n${t("... (truncated)", "…（已截断）")}` : output;
                        for (const line of wrapTextWithAnsi(outTrunc.trim(), innerW)) {
                            const paddedLine = line + " ".repeat(Math.max(0, innerW - visibleWidth(line)));
                            lines.push(`   ${leftBorder} ${outPrefix}${paddedLine}${outSuffix} ${rightBorder}`);
                        }
                    }
                    lines.push(`   ${bottomBorder}`);
                }
                else {
                    lines.push(th.fg("accent", `$ ${command}`));
                    const trimmedOutput = output.trim();
                    if (trimmedOutput) {
                        for (const line of wrapTextWithAnsi(trimmedOutput, width)) {
                            lines.push(th.fg("dim", line));
                        }
                    }
                }
            }
            else {
                continue;
            }
            needsSeparator = true;
        }
        if (this.record.status === "running" && this.activity) {
            const spinnerFrame = getTimeSpinnerFrame();
            const act = describeActivity(this.activity.activeTools, this.activity.responseText);
            lines.push("");
            const label = runningLabel();
            let runningLineStr = `  \x1b[38;2;255;165;0m${spinnerFrame}\x1b[0m \x1b[38;2;168;100;255m${label}\x1b[0m \x1b[3m${act}\x1b[0m`;
            if (activeUiStyle === "retro") {
                runningLineStr = `  \x1b[33m${spinnerFrame}\x1b[0m \x1b[35;1m${label}\x1b[0m \x1b[3m${act}\x1b[0m`;
            }
            else if (activeUiStyle === "plain") {
                runningLineStr = `  ${spinnerFrame} ${label} ${act}`;
            }
            lines.push(fastTruncate(runningLineStr, width));
        }
        return lines.map(l => fastTruncate(l, width));
    }
}
