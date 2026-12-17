import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { reloadCustomAgents } from "../../agent-registry.js";
import { showAllAgentsList } from "../../ui/agent-list-views.js";
import { showManualWizard } from "../../ui/agent-wizards.js";
import { personalAgentsDir, projectAgentsDir } from "../../ui/agent-file-helpers.js";

/** Register the pool's interactive management entry point; workers load no extensions. */
export function registerPool(pi: ExtensionAPI): void {
  pi.registerCommand("forge-pool", {
    description: "View, edit, create and reload worker roles",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) return;
      for (;;) {
        const action = await ctx.ui.select("Worker Pool", ["View and edit roles", "Create project role", "Create global role", "Reload roles", "Back"]);
        if (!action || action === "Back") return;
        try {
          if (action === "View and edit roles") await showAllAgentsList(ctx, ctx.modelRegistry);
          else if (action === "Create project role") await showManualWizard(ctx, projectAgentsDir());
          else if (action === "Create global role") await showManualWizard(ctx, personalAgentsDir());
          else if (action === "Reload roles") {
            await reloadCustomAgents();
            ctx.ui.notify("Worker roles reloaded (project overrides global)", "info");
          }
        } catch (error) {
          ctx.ui.notify(`Worker Pool: ${error instanceof Error ? error.message : String(error)}`, "error");
        }
      }
    },
  });
}
