import { t } from "../../i18n.js";
import { renderCompactRow } from "./compact-row.js";
import { renderRunningCard } from "./running-card.js";
import { renderSectionTitle } from "./section-title.js";
import { renderSwarmSection } from "./swarm-section.js";
/**
 * Virtual scrolling window size — only render agents in this range around the viewport.
 * This keeps rendering O(viewport_height) regardless of total agent count.
 */
const VIRTUAL_WINDOW = 50;
function renderAgentSections(innerW, th, box, state, focus, baseLine = 0) {
    const solo = [];
    const running = [];
    const queued = [];
    const done = [];
    for (let i = 0; i < state.agents.length; i++) {
        const a = state.agents[i];
        if (!a.swarmId) {
            solo.push(a);
            if (a.status === "running")
                running.push(a);
            else if (a.status === "queued")
                queued.push(a);
            else
                done.push(a);
        }
    }
    const lines = [];
    const appendCompact = (label, records) => {
        if (records.length === 0)
            return;
        lines.push("");
        lines.push(renderSectionTitle(label, `${records.length}`, innerW, th, box));
        for (const rec of records) {
            focus.set(rec.id, baseLine + lines.length);
            lines.push(`  ${renderCompactRow(rec, innerW - 2, th, state)}`);
        }
    };
    if (running.length > 0) {
        lines.push("");
        lines.push(renderSectionTitle(t("▶ RUNNING", "▶ 运行中"), t(`${running.length} active`, `${running.length} 活跃`), innerW, th, box));
        for (const rec of running) {
            focus.set(rec.id, baseLine + lines.length + 1);
            lines.push(...renderRunningCard(rec, innerW, th, box, state));
        }
    }
    appendCompact(t("◔ QUEUED", "◔ 排队中"), queued);
    appendCompact(t("✓ DONE", "✓ 已完成"), done);
    return lines;
}
/**
 * Build dashboard body lines with optional virtual scrolling window.
 *
 * When total agent count exceeds VIRTUAL_WINDOW, only agents within a window
 * around the selected index are fully rendered. This keeps render time O(vh)
 * regardless of how many agents exist (50+ agents no longer block the event loop).
 *
 * @param innerW Inner width for content
 * @param th Dashboard theme
 * @param box Box drawing characters
 * @param state Render state (agents, selection, activity)
 * @returns DashboardBody with lines and focus map
 */
export function buildDashboardBodyLines(innerW, th, box, state) {
    const focusLineByAgentId = new Map();
    // --- Virtual scroll path: large agent lists use windowed rendering ---
    if (state.agents.length > VIRTUAL_WINDOW) {
        return buildVirtualBodyLines(innerW, th, box, state, focusLineByAgentId);
    }
    // --- Normal path: render all agents (fast for typical counts) ---
    const swarmLines = renderSwarmSection(innerW, th, box, state, focusLineByAgentId);
    const agentLines = renderAgentSections(innerW, th, box, state, focusLineByAgentId, swarmLines.length);
    return { lines: [...swarmLines, ...agentLines], focusLineByAgentId };
}
/**
 * Virtual-scrolled body rendering for large agent lists.
 *
 * Renders only agents within a window around the selected index:
 * - window_start = max(0, selectedIndex - VIRTUAL_WINDOW / 2)
 * - window_end = min(agents.length, selectedIndex + VIRTUAL_WINDOW / 2)
 *
 * Missing agents are represented by compact skeleton lines showing count.
 * This gives O(vh) rendering time even with hundreds of agents.
 */
function buildVirtualBodyLines(innerW, th, box, state, focusLineByAgentId) {
    const { agents, selectedIndex } = state;
    const total = agents.length;
    // Zero-allocation single-pass counting loop to establish window bounds
    // before extracting only the visible slice, rather than populating large intermediate categorized arrays.
    let runningCount = 0;
    let queuedCount = 0;
    let doneCount = 0;
    // For extreme performance optimization in hot-rendering loops, use Object.create(null)
    // for tracking sets or dictionaries to bypass prototype lookup and avoid allocation overhead.
    let swarmsCount = 0;
    const seenSwarms = Object.create(null);
    const displaySwarms = [];
    const SWARM_VIRTUAL_WINDOW = 10;
    for (let i = 0; i < total; i++) {
        const a = agents[i];
        if (!a.swarmId) {
            if (a.status === "running")
                runningCount++;
            else if (a.status === "queued")
                queuedCount++;
            else
                doneCount++;
        }
        else {
            if (!seenSwarms[a.swarmId]) {
                seenSwarms[a.swarmId] = true;
                swarmsCount++;
                if (displaySwarms.length < SWARM_VIRTUAL_WINDOW) {
                    displaySwarms.push(a);
                }
            }
        }
    }
    // Window around selected index
    const halfWindow = Math.floor(VIRTUAL_WINDOW / 2);
    const windowStart = Math.max(0, selectedIndex - halfWindow);
    const windowEnd = Math.min(total, selectedIndex + halfWindow);
    // Determine slice indices for each section
    const winRunStart = Math.max(0, windowStart);
    const winRunEnd = Math.min(runningCount, windowEnd);
    const winQStart = Math.max(0, windowStart);
    const winQEnd = Math.min(queuedCount, windowEnd);
    const doneOffset = selectedIndex - runningCount - queuedCount;
    const winDStart = doneOffset < 0
        ? Math.max(0, doneCount - VIRTUAL_WINDOW)
        : Math.max(0, doneOffset - halfWindow);
    const winDEnd = doneOffset < 0
        ? doneCount
        : Math.min(doneCount, doneOffset + halfWindow);
    // Extract slices using a single pass over the original array
    const runningSlice = [];
    const queuedSlice = [];
    const doneSlice = [];
    let rIdx = 0;
    let qIdx = 0;
    let dIdx = 0;
    for (let i = 0; i < total; i++) {
        const a = agents[i];
        if (!a.swarmId) {
            if (a.status === "running") {
                if (rIdx >= winRunStart && rIdx < winRunEnd)
                    runningSlice.push(a);
                rIdx++;
            }
            else if (a.status === "queued") {
                if (qIdx >= winQStart && qIdx < winQEnd)
                    queuedSlice.push(a);
                qIdx++;
            }
            else {
                if (dIdx >= winDStart && dIdx < winDEnd)
                    doneSlice.push(a);
                dIdx++;
            }
        }
    }
    const lines = [];
    // Swarm section
    const showAllSwarms = swarmsCount <= SWARM_VIRTUAL_WINDOW;
    if (swarmsCount > 0) {
        lines.push("");
        lines.push(renderSectionTitle(t("◆ SWARMS", "◆ 蜂群"), t(`${swarmsCount} swarms · ${total} agents`, `${swarmsCount} 个蜂群 · ${total} 个代理`), innerW, th, box));
        for (const first of displaySwarms) {
            focusLineByAgentId.set(first.id, lines.length);
            lines.push(`  ${renderCompactRow(first, innerW - 2, th, state)}`);
        }
        if (!showAllSwarms) {
            const more = swarmsCount - SWARM_VIRTUAL_WINDOW;
            lines.push(`  ${th.dim}${t(`+ ${more} more swarms`, `+ 还有 ${more} 个蜂群`)}${th.reset}`);
        }
        else if (swarmsCount > 5) {
            const more = swarmsCount - 5;
            lines.push(`  ${th.dim}${t(`+ ${more} more swarms`, `+ 还有 ${more} 个蜂群`)}${th.reset}`);
        }
    }
    // Running section
    if (runningCount > 0) {
        lines.push("");
        lines.push(renderSectionTitle(t("▶ RUNNING", "▶ 运行中"), t(`${runningCount} active`, `${runningCount} 活跃`), innerW, th, box));
        for (let i = 0; i < runningSlice.length; i++) {
            const rec = runningSlice[i];
            focusLineByAgentId.set(rec.id, lines.length + 1);
            lines.push(...renderRunningCard(rec, innerW, th, box, state));
        }
        if (winRunStart > 0) {
            lines.push(`  ${th.dim}${t(`+ ${winRunStart} earlier running agents`, `+ 前面还有 ${winRunStart} 个运行中的代理`)}${th.reset}`);
        }
        if (winRunEnd < runningCount) {
            const more = runningCount - winRunEnd;
            lines.push(`  ${th.dim}${t(`+ ${more} more running agents`, `+ 还有 ${more} 个运行中的代理`)}${th.reset}`);
        }
    }
    // Queued section
    if (queuedCount > 0) {
        lines.push("");
        lines.push(renderSectionTitle(t("◔ QUEUED", "◔ 排队中"), t(`${queuedCount} queued`, `${queuedCount} 排队`), innerW, th, box));
        for (let i = 0; i < queuedSlice.length; i++) {
            const rec = queuedSlice[i];
            focusLineByAgentId.set(rec.id, lines.length);
            lines.push(`  ${renderCompactRow(rec, innerW - 2, th, state)}`);
        }
        if (winQStart > 0) {
            lines.push(`  ${th.dim}${t(`+ ${winQStart} earlier queued`, `+ 前面还有 ${winQStart} 个排队中`)}${th.reset}`);
        }
        if (winQEnd < queuedCount) {
            const more = queuedCount - winQEnd;
            lines.push(`  ${th.dim}${t(`+ ${more} more queued`, `+ 还有 ${more} 个排队中`)}${th.reset}`);
        }
    }
    // Done section
    if (doneCount > 0) {
        lines.push("");
        lines.push(renderSectionTitle(t("✓ DONE", "✓ 已完成"), t(`${doneCount} finished`, `${doneCount} 已完成`), innerW, th, box));
        for (let i = 0; i < doneSlice.length; i++) {
            const rec = doneSlice[i];
            focusLineByAgentId.set(rec.id, lines.length);
            lines.push(`  ${renderCompactRow(rec, innerW - 2, th, state)}`);
        }
        if (winDStart > 0) {
            lines.push(`  ${th.dim}${t(`+ ${winDStart} earlier finished agents`, `+ 前面还有 ${winDStart} 个已完成的代理`)}${th.reset}`);
        }
        if (winDEnd < doneCount) {
            const more = doneCount - winDEnd;
            lines.push(`  ${th.dim}${t(`+ ${more} more finished agents`, `+ 还有 ${more} 个已完成的代理`)}${th.reset}`);
        }
    }
    // Virtual scroll indicator
    if (total > VIRTUAL_WINDOW) {
        lines.push("");
        lines.push(`  ${th.dim}◈ ${t(`${total} total agents — showing window around selection`, `共 ${total} 个代理 — 仅显示选区附近的窗口`)}${th.reset}`);
    }
    return { lines, focusLineByAgentId };
}
