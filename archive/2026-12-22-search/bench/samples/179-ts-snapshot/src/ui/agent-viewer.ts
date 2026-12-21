import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { AgentRecord } from "../types.js";
import type { AgentActivity } from "./agent-ui-types.js";
import { t } from "../i18n.js";

export async function viewAgentConversation(
  ctx: ExtensionCommandContext,
  record: AgentRecord,
  agentActivity: Map<string, AgentActivity>,
): Promise<void> {
  if (!record.session) {
    ctx.ui.notify(t(`Agent is ${record.status === "queued" ? "queued" : "expired"} — no session available.`, `代理${record.status === "queued" ? "仍在排队" : "已过期"} — 没有可用会话。`), "info");
    return;
  }

  const { ConversationViewer, VIEWPORT_HEIGHT_PCT } = await import("./conversation-viewer.js");
  const session = record.session;
  const activity = agentActivity.get(record.id);

  await ctx.ui.custom<undefined>(
    (tui, theme, _keybindings, done) => {
      return new ConversationViewer(tui as any, session, record, activity, theme, done);
    },
    {
      overlay: true,
      overlayOptions: { anchor: "center", width: "90%", maxHeight: `${VIEWPORT_HEIGHT_PCT}%` },
    },
  );
}
