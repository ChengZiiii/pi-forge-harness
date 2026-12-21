/**
 * live-widgets.ts — Fan-out for all above-editor agent surfaces.
 *
 * Call sites must update every live surface together. Scattering
 * `widget.X(); topWidget.X();` pairs across index/tools is how half-updated
 * UI and missed markFinished bugs appear — this type deletes that class of
 * mistake.
 */
export class LiveWidgets {
    tree;
    top;
    workers;
    constructor(
    /** Tree / activity strip (`setWidget("agents")`). */
    tree, 
    /** Persistent AGENT TOP strip (`setWidget("agent-top")`). */
    top, 
    /** RPC-only plain-text worker summary (`setWidget("pi-forge-workers")`). */
    workers) {
        this.tree = tree;
        this.top = top;
        this.workers = workers;
    }
    setUICtx(ctx) {
        this.tree.setUICtx(ctx);
        this.top.setUICtx(ctx);
    }
    ensureTimer() {
        this.tree.ensureTimer();
        this.top.ensureTimer();
    }
    onTurnStart() {
        this.tree.onTurnStart();
        this.top.onTurnStart();
        this.workers?.update();
    }
    markFinished(agentId) {
        this.tree.markFinished(agentId);
        this.top.markFinished(agentId);
        this.workers?.update();
    }
    update() {
        this.tree.update();
        this.top.update();
        this.workers?.update();
    }
    /**
     * Spawn-burst coalescing lives on the tree widget only (top strip is
     * tick-driven and does not need the 16ms debounce path).
     */
    debouncedUpdate() {
        this.tree.debouncedUpdate();
    }
    /** Bind UI context, start timers, and paint once. */
    bind(ctx) {
        this.setUICtx(ctx);
        this.ensureTimer();
        this.update();
    }
    /**
     * Session-context bind used by extension-main: keeps tree/top behavior and
     * lets the RPC worker summary decide from the full host context (mode,
     * hasUI, project/session identity, UI channel).
     */
    bindWithContext(ctx) {
        this.workers?.bind(ctx);
        let uiCtx;
        try {
            const raw = ctx?.ui;
            if (raw && typeof raw === "object")
                uiCtx = raw;
        }
        catch {
            uiCtx = undefined;
        }
        if (!uiCtx)
            return;
        this.setUICtx(uiCtx);
        this.ensureTimer();
        this.update();
    }
    dispose() {
        this.tree.dispose();
        this.top.dispose();
        this.workers?.dispose();
    }
}
