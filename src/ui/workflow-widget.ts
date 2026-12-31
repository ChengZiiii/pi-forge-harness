import { disposeWorkflowInspector } from "./workflow-inspector.js";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { WorkflowState } from "../forge/workflows/workflow-types.js";
import { projectWorkflowWidget } from "../forge/workflows/workflow-widget.js";
import { getLanguage } from "../i18n.js";

const KEY = "pi-forge-workflows";
const options = { placement: "aboveEditor" } as const;

/** Owned exclusively by extension-main, never by the Worker runtime. */
export class WorkflowWidget {
  // A failed withdrawal can outlive the binding (notably on a shared RPC client).
  private pendingClear = false;
  private release?: () => void;

  dispose(): void {
    disposeWorkflowInspector();
    const release = this.release;
    this.release = undefined;
    release?.();
  }

  bind(ctx: ExtensionContext, read: () => WorkflowState[], subscribe: (refresh: () => void) => () => void,
    readWorkers: () => import("../types.js").AgentRecord[] = () => []): void {
    this.dispose();
    try {
      if (ctx.hasUI !== true || (ctx.mode !== "tui" && ctx.mode !== "rpc")) return;
      const { mode, ui } = ctx;
      if (typeof ui?.setWidget !== "function") return;
      const session = ctx.sessionManager.getSessionId();
      if (!session) return;

      let states: WorkflowState[] = [];
      let workers: import("../types.js").AgentRecord[] = [];
      let signature = "";
      let queued = false;
      let unsubscribe: (() => void) | undefined;
      let timer: ReturnType<typeof setInterval> | undefined;
      const clear = () => {
        if (!signature && !this.pendingClear) return;
        try {
          ui.setWidget(KEY, undefined, options);
          this.pendingClear = false;
        } catch { this.pendingClear = true; }
        signature = "";
      };
      const release = () => {
        clearInterval(timer);
        try { unsubscribe?.(); } catch { /* retired callbacks are fenced below */ }
        states = [];
        clear();
      };
      this.release = release;
      const current = () => this.release === release && ctx.sessionManager.getSessionId() === session;
      const paint = () => {
        try {
          if (!current()) return;
          const now = Date.now();
          const language = getLanguage();
          const { lines, ticking } = projectWorkflowWidget(states, session, now, language, undefined, workers);
          if (!lines.length || !ticking) {
            clearInterval(timer);
            timer = undefined;
          } else if (!timer) {
            timer = setInterval(paint, 1000);
            timer.unref?.();
          }
          if (!lines.length) return clear();
          const next = JSON.stringify(lines);
          if (signature === next) return;
          if (mode === "rpc") {
            ui.setWidget(KEY, lines, options);
          } else {
            ui.setWidget(KEY, (_tui, theme) => ({
              render(width) {
                try {
                  if (!current() || width < 1) return [];
                  return projectWorkflowWidget(states, session, now, language, width, workers).lines
                    .map(line => theme?.fg?.("accent", line) ?? line);
                } catch { return []; }
              },
              invalidate() {},
            }), options);
          }
          this.pendingClear = false;
          signature = next;
        } catch { /* optional display; never surface raw errors */ }
      };
      const refresh = () => {
        queued = false;
        try {
          if (!current()) return;
          states = read();
          workers = readWorkers();
        } catch { states = []; }
        paint();
      };
      if (this.pendingClear) clear();
      unsubscribe = subscribe(() => {
        if (this.release !== release || queued) return;
        queued = true;
        queueMicrotask(refresh);
      });
      refresh();
    } catch { this.dispose(); }
  }
}
