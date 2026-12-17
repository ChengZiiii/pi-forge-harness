import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { AgentManager } from "../agent-manager.js";
import { getAgentConfig, getAllTypes } from "../agent-types.js";
import type { ModelRegistry } from "../model-resolver.js";
import { getModelLabel, personalAgentsDir, projectAgentsDir } from "./agent-file-helpers.js";
import { formatDuration, getDisplayName } from "./agent-format.js";
import type { AgentActivity } from "./agent-ui-types.js";
import { viewAgentConversation } from "./agent-viewer.js";

/**
 * Locate every role-file copy of a name across project and global dirs. Both
 * copies are listed so the user picks the actual file to edit instead of the
 * UI silently choosing the shadowing one (project wins at load time).
 */
export function findAgentFileCopies(name: string): Array<{ path: string; location: "project" | "personal" }> {
  if (name.includes("..") || name.includes("/") || name.includes("\\")) return [];
  const copies: Array<{ path: string; location: "project" | "personal" }> = [];
  for (const [dir, location] of [[projectAgentsDir(), "project"], [personalAgentsDir(), "personal"]] as const) {
    const path = join(dir, `${name}.md`);
    if (existsSync(path)) copies.push({ path, location });
  }
  return copies;
}

/** Filter entries by a query (case-insensitive substring on name + description). */
function filterAgents(names: string[], query: string): string[] {
  const q = query.trim().toLowerCase();
  if (!q) return names;
  return names.filter(name => {
    const cfg = getAgentConfig(name);
    return name.toLowerCase().includes(q) || (cfg?.description ?? "").toLowerCase().includes(q);
  });
}

export async function showAllAgentsList(ctx: ExtensionCommandContext, modelRegistry?: ModelRegistry): Promise<void> {
  const allNames = getAllTypes();

  // Search state survives the edit/detail round trip so refresh keeps the
  // query and the previously selected role selected.
  let query = "";
  let selectedName: string | undefined;

  for (;;) {
    if (allNames.length === 0) {
      ctx.ui.notify("No agents.", "info");
      return;
    }

    // Source indicators: defaults unmarked, custom agents get • (project) or ◦ (global)
    // Disabled agents get ✕ prefix
    const sourceIndicator = (cfg: import("../types.js").AgentConfig | undefined) => {
      const disabled = cfg?.enabled === false;
      if (cfg?.source === "project") return disabled ? "✕• " : "•  ";
      if (cfg?.source === "global") return disabled ? "✕◦ " : "◦  ";
      if (disabled) return "✕  ";
      return "   ";
    };

    const filtered = filterAgents(allNames, query);
    if (filtered.length === 0 && query.trim()) {
      const action = await ctx.ui.select(
        `No roles match "${query.trim()}"`,
        ["Search again", `Clear search${selectedName ? " and reopen" : ""}`, "Back"],
      );
      if (!action || action === "Back") return;
      if (action === "Search again") {
        const next = await ctx.ui.input("Search roles (name or description substring)", query);
        if (next === undefined) return;
        query = next;
        continue;
      }
      query = "";
      continue;
    }

    const entries = filtered.map(name => {
      const cfg = getAgentConfig(name);
      const disabled = cfg?.enabled === false;
      const model = getModelLabel(name, modelRegistry);
      const indicator = sourceIndicator(cfg);
      const prefix = `${indicator}${name} · ${model} · thinking: ${cfg?.thinking ?? "inherit"} · tools: ${cfg?.builtinToolNames?.join(",") || "none"}`;
      const desc = disabled ? "(disabled)" : (cfg?.description ?? name);
      return { name, prefix, desc };
    });
    const maxPrefix = Math.max(...entries.map(e => e.prefix.length));

    const hasCustom = filtered.some(n => { const c = getAgentConfig(n); return c && !c.isDefault && c.enabled !== false; });
    const hasDisabled = filtered.some(n => getAgentConfig(n)?.enabled === false);
    const legendParts: string[] = [];
    if (hasCustom) legendParts.push("• = project  ◦ = global");
    if (hasDisabled) legendParts.push("✕ = disabled");
    const legend = legendParts.length ? `\n${legendParts.join("  ")}` : "";

    const options = entries.map(({ prefix, desc }) =>
      `${prefix.padEnd(maxPrefix)} — ${desc}`,
    );
    if (legend) options.push(legend);

    // Preselect the previously chosen role so the cursor lands on it.
    const preselect = selectedName ? entries.findIndex(e => e.name === selectedName) : -1;
    if (preselect >= 0) {
      const selected = options[preselect];
      options.splice(preselect, 1);
      options.unshift(selected);
    }

    const title = query.trim() ? `Agent types (search: "${query.trim()}")` : "Agent types";
    const choice = await ctx.ui.select(title, options);
    if (!choice) return;

    const agentName = choice.split(" · ")[0].replace(/^[•◦✕\s]+/, "").trim();
    if (query.trim() && choice === options[options.length - 1] && legend) {
      // Selecting the legend row is not a role; treat as refine request.
      const next = await ctx.ui.input("Search roles (name or description substring)", query);
      if (next === undefined) return;
      query = next;
      continue;
    }
    if (!getAgentConfig(agentName)) return;
    selectedName = agentName;
    await showAgentEntry(ctx, agentName, modelRegistry);
    // Loop continues: the list re-renders with query + selection intact.
  }
}

/** Detail menu for one role, including explicit source switch when both copies exist. */
async function showAgentEntry(ctx: ExtensionCommandContext, name: string, modelRegistry?: ModelRegistry): Promise<void> {
  const cfg = getAgentConfig(name);
  if (!cfg) return;
  const { showAgentDetail } = await import("./agent-detail.js");
  const copies = findAgentFileCopies(name);
  if (copies.length === 2) {
    const shadowed = copies.find(c => c.location === "personal");
    const answer = await ctx.ui.select(
      `${name} exists in both project and global`,
      [
        `Edit project copy (${copies.find(c => c.location === "project")!.path})`,
        `Edit global copy (${shadowed?.path ?? copies[1].path})`,
        "Back",
      ],
    );
    if (!answer || answer === "Back") return;
    const target = answer.startsWith("Edit project") ? copies.find(c => c.location === "project") : shadowed ?? copies[1];
    if (!target) return;
    await showAgentDetail(ctx, name, target);
    return;
  }
  await showAgentDetail(ctx, name);
}

export async function showRunningAgents(
  ctx: ExtensionCommandContext,
  manager: AgentManager,
  agentActivity: Map<string, AgentActivity>,
): Promise<void> {
  const agents = manager.listAgents();
  if (agents.length === 0) {
    ctx.ui.notify("No agents.", "info");
    return;
  }

  const options = agents.map(a => {
    const dn = getDisplayName(a.type);
    const dur = formatDuration(a.startedAt ?? 0, a.completedAt);
    return `${dn} (${a.description}) · ${a.toolUses} tools · ${a.status} · ${dur}`;
  });

  const choice = await ctx.ui.select("Running agents", options);
  if (!choice) return;

  // Find the selected agent by matching the option index
  const idx = options.indexOf(choice);
  if (idx < 0) return;
  const record = agents[idx];

  await viewAgentConversation(ctx, record, agentActivity);
  // Back-navigation: re-show the list
  await showRunningAgents(ctx, manager, agentActivity);
}
