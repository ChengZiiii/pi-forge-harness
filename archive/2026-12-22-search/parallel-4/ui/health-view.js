/**
 * health-view.ts — TUI overlay for the `/agents → Health check` command.
 *
 * Renders a `HealthReport` as a read-only scrollable text buffer using
 * `ctx.ui.editor(...)`. The editor is the same primitive used by
 * "View execution tree" and the prompt-compression comparison view, so
 * the rendering cost is one offscreen buffer and keybindings come for
 * free (Esc/Enter to close).
 */
import { t } from "../i18n.js";
import { buildHealthReport, formatHealthReport } from "../health-report.js";
/**
 * Open the health-check overlay. Builds a fresh report (cheap) and
 * surfaces it as a read-only editor buffer. When the editor closes the
 * caller is free to re-open the menu.
 */
export async function showHealth(ctx, deps) {
    const report = buildHealthReport(deps);
    const text = formatHealthReport(report);
    await ctx.ui.editor(t("Health check", "健康检查"), text);
    return report;
}
