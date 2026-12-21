import { getAgentConfig } from "../agent-types.js";
import { formatDuration, getDisplayName } from "./agent-format.js";
import { viewAgentConversation } from "./agent-viewer.js";
import { runRolePool } from "./role-config-ui.js";
import { displayRoleScope, listRoleTargets, resolveRoleEnvironment } from "../forge/pool/role-target.js";
import { t } from "../i18n.js";
import { notifyNativeTuiOnly, supportsCustomUi } from "./host-capability.js";
/**
 * Locate every role-file copy of a name across project and global dirs from
 * the host role environment (never by re-resolving through process.cwd for
 * an operation). Both copies are listed so the caller chooses the actual copy.
 */
export function findAgentFileCopies(name, env = resolveRoleEnvironment({})) {
    if (name.includes("..") || name.includes("/") || name.includes("\\"))
        return [];
    const copies = [];
    for (const target of listRoleTargets(env)) {
        if (target.roleName !== name || target.scope === "builtin" || !target.path)
            continue;
        copies.push({ path: target.path, location: target.scope === "project" ? "project" : "personal" });
    }
    return copies;
}
export async function showAllAgentsList(ctx, modelRegistry) {
    await runRolePool(ctx, modelRegistry);
}
// Retained internal helpers for legacy source-level imports; the unified Role
// Pool flow above is the only active entry and is target-keyed.
export function roleScopeDescription(scope) {
    return displayRoleScope(scope);
}
function filterAgents(names, query) {
    const q = query.trim().toLowerCase();
    if (!q)
        return names;
    return names.filter(name => {
        const cfg = getAgentConfig(name);
        return name.toLowerCase().includes(q) || (cfg?.description ?? "").toLowerCase().includes(q);
    });
}
void filterAgents;
export async function showRunningAgents(ctx, manager, agentActivity) {
    for (;;) {
        const agents = manager.listAgents();
        if (agents.length === 0) {
            ctx.ui.notify(t("No agents.", "没有代理。"), "info");
            return;
        }
        const rows = agents.map(a => {
            const dn = getDisplayName(a.type);
            const dur = formatDuration(a.startedAt ?? 0, a.completedAt);
            // Stable target key makes identical descriptions distinguishable and is
            // never parsed back from the display label.
            return {
                id: a.id,
                label: `${dn} (${a.description}) · ${a.toolUses} ${t("tools", "工具")} · ${a.status} · ${dur} · #${a.id}`,
            };
        });
        const options = rows.map(row => row.label);
        const choice = await ctx.ui.select(t("Running agents", "运行中的代理"), options);
        if (!choice)
            return;
        const chosen = rows.find(row => row.label === choice);
        if (!chosen)
            return;
        const record = typeof manager.getRecord === "function"
            ? manager.getRecord(chosen.id)
            : manager.listAgents().find(a => a.id === chosen.id);
        if (!record) {
            ctx.ui.notify(t("Selected agent no longer exists; list refreshed.", "所选代理已不存在；列表已刷新。"), "warning");
            continue;
        }
        if (!supportsCustomUi(ctx)) {
            notifyNativeTuiOnly(ctx, t("Full conversation and progress view", "完整对话与进度查看"));
            continue;
        }
        await viewAgentConversation(ctx, record, agentActivity);
    }
}
