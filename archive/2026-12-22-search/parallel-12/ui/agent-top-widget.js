/**
 * agent-top-widget.ts — Persistent AGENT TOP strip above the editor.
 *
 * Registers a Pi `setWidget` above the editor and only paints while agents are
 * running/queued (plus a short linger for finished ones). The session chat
 * stays fully usable underneath.
 *
 * The adaptive tick stays alive whenever a UI context is bound so settings
 * toggles are picked up on the next tick without a registry-level refresh hook.
 */
import { isShowAgentTopWidget } from "../agent-registry.js";
import { getLanguage } from "../i18n.js";
import { AdaptiveTick } from "./adaptive-tick.js";
import { getAgentTopEntries, renderTopTable, sortEntries, } from "./agent-top-renderer.js";
import { ERROR_STATUSES } from "./agent-widget-renderer.js";
import { buildSnapshotHash } from "./snapshot-hash.js";
import { getThemeColors } from "./theme.js";
const ACTIVE_REFRESH_MS = 200;
const IDLE_REFRESH_MS = 1000;
const WIDGET_KEY = "agent-top";
/** Max agent rows in the above-editor strip (keeps the session readable). */
const WIDGET_PAGE_SIZE = 5;
const ERROR_LINGER_TURNS = 2;
/** Fixed default sort for the strip (interactive re-sort lives in dashboard `t`). */
const SORT_KEY = "tokens";
const SORT_ASC = false;
export class AgentTopWidget {
    manager;
    agentActivity;
    closed = false;
    uiCtx;
    widgetRegistered = false;
    tui;
    dirty = true;
    snapshotHash = 0;
    lastLanguage = getLanguage();
    finishedTurnAge = new Map();
    tick;
    constructor(manager, agentActivity) {
        this.manager = manager;
        this.agentActivity = agentActivity;
        this.tick = new AdaptiveTick(() => Boolean(this.uiCtx) && !this.closed, () => this.update(), ACTIVE_REFRESH_MS);
    }
    setUICtx(ctx) {
        if (ctx !== this.uiCtx) {
            if (this.uiCtx) {
                this.uiCtx.setWidget(WIDGET_KEY, undefined);
            }
            this.uiCtx = ctx;
            this.widgetRegistered = false;
            this.tui = undefined;
            this.dirty = true;
        }
    }
    ensureTimer() {
        this.tick.ensure(ACTIVE_REFRESH_MS);
    }
    onTurnStart() {
        for (const [id, age] of this.finishedTurnAge) {
            this.finishedTurnAge.set(id, age + 1);
        }
        this.dirty = true;
        this.update();
    }
    markFinished(agentId) {
        if (!this.finishedTurnAge.has(agentId)) {
            this.finishedTurnAge.set(agentId, 0);
        }
    }
    /** Immediate redraw (e.g. menu toggle). Prefer this over registry callbacks. */
    forceRefresh() {
        this.dirty = true;
        this.update();
    }
    shouldShowFinished(agentId, status) {
        const age = this.finishedTurnAge.get(agentId) ?? 0;
        const maxAge = ERROR_STATUSES.has(status) ? ERROR_LINGER_TURNS : 1;
        return age < maxAge;
    }
    visibleAgents(all) {
        const out = [];
        for (let i = 0; i < all.length; i++) {
            const agent = all[i];
            if (agent.status === "running" || agent.status === "queued") {
                out.push(agent);
                continue;
            }
            if (agent.completedAt && this.shouldShowFinished(agent.id, agent.status)) {
                out.push(agent);
            }
        }
        return out;
    }
    clearWidget() {
        if (this.widgetRegistered && this.uiCtx) {
            this.uiCtx.setWidget(WIDGET_KEY, undefined);
        }
        this.widgetRegistered = false;
        this.tui = undefined;
    }
    update() {
        if (this.closed || !this.uiCtx)
            return;
        // Keep the idle tick alive while UI is bound so toggles / new agents are
        // observed without a cross-layer refresh handler in agent-registry.
        this.tick.setIntervalMs(IDLE_REFRESH_MS);
        this.tick.ensure();
        if (!isShowAgentTopWidget()) {
            this.clearWidget();
            return;
        }
        const currentLanguage = getLanguage();
        if (currentLanguage !== this.lastLanguage) {
            this.lastLanguage = currentLanguage;
            this.dirty = true;
        }
        const allAgents = this.manager.listAgents();
        const agents = this.visibleAgents(allAgents);
        const hasActive = agents.some((a) => a.status === "running" || a.status === "queued");
        const ids = new Set(allAgents.map((a) => a.id));
        for (const [id] of this.finishedTurnAge) {
            if (!ids.has(id))
                this.finishedTurnAge.delete(id);
        }
        if (agents.length === 0) {
            this.clearWidget();
            return;
        }
        this.tick.setIntervalMs(hasActive ? ACTIVE_REFRESH_MS : IDLE_REFRESH_MS);
        const nextHash = buildSnapshotHash(agents);
        if (nextHash !== this.snapshotHash) {
            this.snapshotHash = nextHash;
            this.dirty = true;
        }
        // Animate while active even if structure is unchanged.
        if (!this.dirty && hasActive)
            this.dirty = true;
        if (!this.dirty && this.widgetRegistered)
            return;
        if (this.widgetRegistered) {
            this.tui?.requestRender();
            this.dirty = false;
            return;
        }
        this.uiCtx.setWidget(WIDGET_KEY, (tui, _theme) => {
            this.tui = tui;
            return {
                render: () => this.render(tui.terminal.columns),
                invalidate: () => {
                    this.widgetRegistered = false;
                    this.tui = undefined;
                    this.dirty = true;
                },
            };
        }, { placement: "aboveEditor" });
        this.widgetRegistered = true;
        this.dirty = false;
    }
    render(columns) {
        const agents = this.visibleAgents(this.manager.listAgents());
        const entries = sortEntries(getAgentTopEntries(agents, this.agentActivity), SORT_KEY, SORT_ASC);
        return renderTopTable(entries, SORT_KEY, SORT_ASC, 0, WIDGET_PAGE_SIZE, getThemeColors(), Math.max(40, columns), { mode: "widget" });
    }
    dispose() {
        this.closed = true;
        this.tick.stop();
        this.clearWidget();
    }
}
