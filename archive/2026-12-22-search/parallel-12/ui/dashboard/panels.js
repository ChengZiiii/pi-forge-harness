import { t } from "../../i18n.js";
import { borderLine, framedRow } from "../theme.js";
import { visibleWidth } from "../tui-shim.js";
import { activityText, agentStats, getDisplayName, localizedStatus } from "./helpers.js";
import { renderTurnProgress } from "./progress.js";
// ── Detail Panel ────────────────────────────────────────────────────────────
export function renderDashboardDetailPanel(width, th, box, state, manager) {
    const innerW = Math.max(1, width - 4);
    const rec = state.agents[state.selectedIndex];
    const title = rec
        ? `◆ ${getDisplayName(rec.type)} · ${t("Details", "详情")}`
        : `◆ ${t("Details", "详情")}`;
    const lines = [];
    lines.push(borderLine(width, th, box, "mid"));
    lines.push(framedRow(`${th.title}${title}${th.reset}`, innerW, th, box));
    if (!rec) {
        lines.push(framedRow(`${th.dim}${t("No agent selected", "未选择代理")}${th.reset}`, innerW, th, box));
        return lines;
    }
    const activity = state.agentActivity.get(rec.id);
    const statusText = localizedStatus(rec.status);
    const statusStr = rec.status === "running" ? `${th.accent}● ${statusText}${th.reset}`
        : rec.status === "completed" ? `${th.success}✓ ${statusText}${th.reset}`
            : rec.status === "error" || rec.status === "aborted" ? `${th.error}✗ ${statusText}${th.reset}`
                : `${th.dim}${statusText}${th.reset}`;
    const metaLine1 = `${statusStr}  ${th.dim}${agentStats(rec, activity)}${th.reset}`;
    lines.push(framedRow(metaLine1, innerW, th, box));
    // Turn progress bar in detail panel
    if (activity?.maxTurns && rec.status === "running") {
        const progress = renderTurnProgress(activity.turnCount, activity.maxTurns, 20, th);
        lines.push(framedRow(`  ${progress}`, innerW, th, box));
    }
    const details = [];
    if (rec.description)
        details.push(`${th.muted}${rec.description}${th.reset}`);
    if (rec.worktree)
        details.push(`${th.dim}${t("worktree:", "工作树：")} ${rec.worktree.branch}${th.reset}`);
    if (rec.swarmId) {
        let count = 0;
        for (let i = 0; i < state.agents.length; i++) {
            if (state.agents[i].swarmId === rec.swarmId)
                count++;
        }
        details.push(`${th.dim}${t("swarm:", "蜂群：")} ${rec.swarmId} (${t(`${count} members`, `${count} 个成员`)})${th.reset}`);
    }
    if (rec.groupId)
        details.push(`${th.dim}${t("group:", "组：")} ${rec.groupId}${th.reset}`);
    if (rec.joinMode)
        details.push(`${th.dim}${t("mode:", "模式：")} ${rec.joinMode}${th.reset}`);
    if (rec.validationResults) {
        details.push(rec.validated === false
            ? `${th.error}${t("validation: FAILED", "校验：失败")}${th.reset}`
            : `${th.success}${t("validation: passed", "校验：通过")}${th.reset}`);
    }
    if (rec.outputFile)
        details.push(`${th.dim}${t("output:", "输出：")} ${rec.outputFile}${th.reset}`);
    // Invocation details (thinking level, model, isolation)
    const inv = rec.invocation;
    if (inv) {
        const invokeParts = [];
        if (inv.thinking)
            invokeParts.push(`${th.accent}🧠 ${inv.thinking}${th.reset}`);
        if (inv.modelName)
            invokeParts.push(`${th.dim}${t("model:", "模型：")} ${inv.modelName}${th.reset}`);
        if (inv.isolated || inv.isolation) {
            const worktreeLabel = inv.isolation === "worktree" ? t(" (worktree)", "（工作树）") : "";
            invokeParts.push(`${th.dim}${t("isolated", "隔离")}${worktreeLabel}${th.reset}`);
        }
        if (invokeParts.length > 0) {
            details.push(invokeParts.join(`  ${th.border}│${th.reset}  `));
        }
    }
    if (details.length > 0) {
        lines.push(framedRow(details.join(`  ${th.border}│${th.reset}  `), innerW, th, box));
    }
    // Session usage section
    if (manager) {
        const usage = manager.getSessionUsage();
        const maxAgents = manager.getSessionMaxSpawns();
        const maxTurns = manager.getSessionMaxTurns();
        if (maxAgents > 0 || maxTurns > 0) {
            const usageParts = [];
            if (maxAgents > 0) {
                const pct = Math.round((usage.spawnedAgents / maxAgents) * 100);
                const color = pct >= 90 ? th.error : pct >= 75 ? th.dim : th.accent;
                usageParts.push(`${color}⬡ ${t("agents:", "代理：")} ${usage.spawnedAgents}/${maxAgents} (${pct}%)${th.reset}`);
            }
            if (maxTurns > 0) {
                const pct = Math.round((usage.totalTurns / maxTurns) * 100);
                const color = pct >= 90 ? th.error : pct >= 75 ? th.dim : th.dim;
                usageParts.push(`${color}⟳ ${t("turns:", "轮次：")} ${usage.totalTurns}/${maxTurns} (${pct}%)${th.reset}`);
            }
            if (usageParts.length > 0) {
                lines.push(framedRow(`${th.dim}${t("session:", "会话：")}  ${usageParts.join(`  ${th.border}│${th.reset}  `)}${th.reset}`, innerW, th, box));
            }
        }
    }
    const act = activityText(rec, activity);
    if (act)
        lines.push(framedRow(`${th.dim}└ ${act}${th.reset}`, innerW, th, box));
    return lines;
}
// ── Footer ──────────────────────────────────────────────────────────────────
export function renderDashboardFooter(width, th, box, agentActivity) {
    const innerW = Math.max(1, width - 4);
    const primary = t("↑↓/jk navigate  ·  space select  ·  enter view  ·  s steer  ·  Shift+K kill", "↑↓/jk 导航  ·  space 选择  ·  enter 查看  ·  s 引导  ·  Shift+K 终止");
    const secondary = t("y tree  ·  z sch  ·  p perms  ·  w swarm  ·  r refresh  ·  /:cmd  ·  ? help  ·  q/esc close", "y 执行树  ·  z 定时  ·  p 权限  ·  w 蜂群  ·  r 刷新  ·  /:命令  ·  ? 帮助  ·  q/esc 关闭");
    const both = `${primary}  ·  ${secondary}`;
    const footerText = both.length <= innerW ? both : primary;
    // Activity heatmap: show a compact bar of recent agent activity.
    // Each segment represents ~30 seconds of activity, colored by intensity.
    // Only shown when there is activity to visualize.
    const heatmapLines = [];
    if (agentActivity && agentActivity.size > 0) {
        const now = Date.now();
        const WINDOW_MS = 5 * 60_000; // 5-minute heatmap window
        const SEGMENT_MS = 30_000; // each segment = 30 seconds
        const SEGMENT_COUNT = 12; // show 12 segments (6 minutes total)
        const buckets = new Array(SEGMENT_COUNT).fill(0);
        let activeCount = 0;
        for (const [, act] of agentActivity) {
            if (!act.lastSeenMs)
                continue;
            const age = now - act.lastSeenMs;
            if (age > WINDOW_MS)
                continue;
            activeCount++;
            const bucketIdx = Math.min(SEGMENT_COUNT - 1, Math.floor((WINDOW_MS - age) / SEGMENT_MS));
            buckets[bucketIdx]++;
        }
        if (activeCount > 0) {
            const maxBucket = Math.max(1, ...buckets);
            // Unicode block chars for 4-level heat intensity
            const blocks = ["░", "▒", "▓", "█"];
            const heatBar = buckets.map((count) => {
                const level = count === 0 ? 0 : count < maxBucket * 0.33 ? 1 : count < maxBucket * 0.66 ? 2 : 3;
                return `${th.dim}${blocks[level]}${th.reset}`;
            }).join("");
            const activeLabel = `${th.accent}◉ ${t(`${activeCount} active`, `${activeCount} 活跃`)}${th.reset}`;
            const heatLabel = `${th.dim}${t("heat:", "热度：")}${th.reset} ${heatBar}`;
            const sep = "  ";
            const label = activeLabel + sep + heatLabel;
            heatmapLines.push(framedRow(label, innerW, th, box));
        }
    }
    return [
        borderLine(width, th, box, "mid"),
        ...heatmapLines,
        framedRow(`${th.dim}${footerText}${th.reset}`, innerW, th, box),
        borderLine(width, th, box, "bottom"),
    ];
}
// ── Help Screen ─────────────────────────────────────────────────────────────
export function renderDashboardHelp(innerW, th, box) {
    const key = (k, desc) => {
        const pad = " ".repeat(Math.max(1, 22 - k.length));
        return `  ${th.highlight}${k}${th.reset}${th.dim}${pad}${desc}${th.reset}`;
    };
    const section = (label) => `  ${th.title}${label}${th.reset}`;
    const helpLines = [
        section(t("Navigation", "导航")),
        key("↑ / k", t("Move selection up", "向上移动选择")),
        key("↓ / j", t("Move selection down", "向下移动选择")),
        key("PgUp / Shift+↑", t("Page up", "向上翻页")),
        key("PgDn / Shift+↓", t("Page down", "向下翻页")),
        key("Home / End / g / G", t("Jump to first/last", "跳到首个/末尾")),
        "",
        section(t("Top View Sort Keys", "Top 视图排序键")),
        key("t / r / d / u / l / n", t("Sort by tokens / turns / duration / tools / lastSeen / name", "按令牌 / 轮次 / 时长 / 工具 / 最近活跃 / 名称排序")),
        key("← / →", t("Page through agents", "翻页浏览代理")),
        "",
        section(t("Actions", "操作")),
        key("Enter", t("View full conversation", "查看完整对话")),
        key("Space", t("Toggle multi-select", "切换多选")),
        key("Shift+K", t("Kill selected (or current)", "终止所选（或当前）")),
        key("s", t("Steer selected agent", "引导所选代理")),
        key("p", t("Show permissions & scope", "显示权限与范围")),
        key("t", t("Toggle top/resource view", "切换 top/资源视图")),
        key("y", t("Toggle execution tree view", "切换执行树视图")),
        key("z", t("Toggle scheduled jobs view", "切换定时任务视图")),
        key("w", t("Create swarm from selection", "从所选创建蜂群")),
        "",
        section(t("General", "通用")),
        key("r", t("Force refresh", "强制刷新")),
        key("?:/perf", t("Toggle help / perf panel", "切换帮助 / 性能面板")),
        key("/perf widget", t("Show widget render metrics", "显示挂件渲染指标")),
        key("/perf dashboard", t("Show dashboard render metrics", "显示仪表盘渲染指标")),
        key("/perf reset", t("Reset performance counters", "重置性能计数器")),
        key("q / Esc", t("Close dashboard", "关闭仪表盘")),
    ];
    return helpLines.map(h => framedRow(h ? h : "", innerW, th, box));
}
// ── Render Performance Metrics ────────────────────────────────────────────
export function renderDashboardPerf(innerW, th, box, metrics, source = "dashboard") {
    const key = (k, v) => {
        const pad = " ".repeat(Math.max(1, 24 - k.length));
        return `  ${th.muted}${k}${th.reset}${pad}${v}${th.reset}`;
    };
    const section = (label) => `  ${th.title}▸ ${label}${th.reset}`;
    const fmt = (n, unit = "") => n < 10 ? `${n.toFixed(2)}${unit}` : n < 1000 ? `${Math.round(n * 100) / 100}${unit}` : `${Math.round(n)}${unit}`;
    const elapsedMins = Math.floor(metrics.elapsedMs / 60000);
    const elapsedSecs = Math.floor((metrics.elapsedMs % 60000) / 1000);
    const elapsedStr = elapsedMins > 0
        ? `${elapsedMins}m ${elapsedSecs}s`
        : `${elapsedSecs}s`;
    const sourceLabel = source === "widget"
        ? `${th.highlight}⌂ ${t("widget", "挂件")}${th.reset}`
        : `${th.accent}⬡ ${t("dashboard", "仪表盘")}${th.reset}`;
    const switchHint = source === "widget"
        ? `${th.dim}[${th.highlight}/perf${th.reset}${th.dim}] ${t("dashboard", "仪表盘")}${th.reset}`
        : `${th.dim}[${th.highlight}/perf widget${th.reset}${th.dim}] ${t("widget metrics", "挂件指标")}${th.reset}`;
    const lines = [
        `  ${th.title}◈ ${t("Render Metrics", "渲染指标")} ▸ ${sourceLabel}${th.reset}`,
        "",
        section(t("Render Duration", "渲染耗时")),
        key(t("last", "最近"), `${fmt(metrics.lastMs, "ms")}`),
        key(t("mean", "平均"), `${fmt(metrics.meanMs, "ms")}`),
        key(t("min", "最小"), `${fmt(metrics.minMs, "ms")}`),
        key(t("max", "最大"), `${fmt(metrics.maxMs, "ms")}`),
        "",
        section(t("Debounce Effectiveness", "防抖效果")),
        key(t("requested renders", "请求渲染次数"), `${metrics.requestedRenderCount}`),
        key(t("actual renders", "实际渲染次数"), `${metrics.renderCount}`),
        key(t("skipped (debounced)", "跳过（已防抖）"), `${metrics.skippedRenderCount}`),
        key(t("request/actual ratio", "请求/实际比例"), `${metrics.requestToActualRatio}x`),
        "",
        section(t("Agent Context", "代理上下文")),
        key(t("agent samples", "代理采样数"), `${metrics.activeAgentCount}`),
        key(t("mean agents/render", "平均代理数/次渲染"), `${fmt(metrics.activeAgentMean)}`),
        key(t("min agents", "最小代理数"), `${metrics.activeAgentMin}`),
        key(t("max agents", "最大代理数"), `${metrics.activeAgentMax}`),
        "",
        section(t("Timing", "时序")),
        ...(metrics.timeToFirstVisibleMs > 0
            ? [key(t("time to first visible", "首次可见耗时"), `${fmt(metrics.timeToFirstVisibleMs, "ms")}`)]
            : []),
        key(t("renders/sec", "渲染/秒"), `${fmt(metrics.rendersPerSecond)}`),
        key(t("renders/min", "渲染/分"), `${fmt(metrics.rendersPerMinute)}`),
        key(t("elapsed", "已用时间"), elapsedStr),
        "",
        `  ${th.dim}[${th.highlight}/perf reset${th.reset}${th.dim}] ${th.reset}${switchHint}  ${th.dim}[${th.highlight}q/esc${th.reset}${th.dim}] ${t("close", "关闭")}${th.reset}`,
    ];
    return lines.map(h => framedRow(h ? h : "", innerW, th, box));
}
// ── Empty State ─────────────────────────────────────────────────────────────
export function renderDashboardEmpty(innerW, th, box) {
    const icon = " ◈ ";
    const msg = t("No agents in this session", "此会话没有代理");
    const hint = t("Spawn some with the Agent tool or /agents → Create", "使用 Agent 工具或 /agents → Create 启动一些代理");
    const iconPad = " ".repeat(Math.max(0, Math.floor((innerW - visibleWidth(icon + msg)) / 2)));
    const hintPad = " ".repeat(Math.max(0, Math.floor((innerW - visibleWidth(hint)) / 2)));
    return [
        framedRow("", innerW, th, box),
        framedRow("", innerW, th, box),
        framedRow(`${iconPad}${th.title}${icon}${msg}${th.reset}`, innerW, th, box),
        framedRow(`${hintPad}${th.dim}${hint}${th.reset}`, innerW, th, box),
        framedRow("", innerW, th, box),
        framedRow("", innerW, th, box),
    ];
}
