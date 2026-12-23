/**
 * background-ui.ts — Runtime management view for approved background commands.
 *
 * Reached from /agents → Runs → Background commands. Every read and stop is
 * scoped to the calling session's own tasks; other sessions' task ids are not
 * visible or operable. Rows and details show safe summaries, bounded output
 * tails and verified status only (never full commands, env or raw output).
 */

import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { t } from "../../i18n.js";
import {
  formatBackgroundTaskDetails,
  getBackgroundTask,
  listBackgroundTasks,
  stopBackgroundTask,
  type BackgroundTaskView,
} from "./background.js";
import type { BackgroundManagerPort } from "./background-contract.js";

function elapsedText(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

function statusText(view: BackgroundTaskView): string {
  if (view.status === "error" && view.reason === "timeout") return t("timed out", "已超时");
  if (view.status === "stopping") return t("stopping (stop requested; root exit not yet observed)", "停止中（已请求停止；尚未观察到根进程退出）");
  if (view.status === "unknown") return t("unknown (root exit not observed)", "未知（未观察到根进程退出）");
  if (view.status === "lost") return t("lost", "已丢失");
  if (view.status === "stopped" && view.reason) return `${t("stopped", "已停止")} (${view.reason})`;
  return view.status;
}

function rowLabel(view: BackgroundTaskView): string {
  const base = `#${view.id} · ${view.commandSummary} · ${view.scope} · ${elapsedText(view.elapsedMs)} / ${view.seconds}s · ${statusText(view)}`;
  return base.replace(/[\r\n]+/g, " ");
}

export async function showBackgroundCommandsMenu(
  ctx: ExtensionCommandContext,
  manager: BackgroundManagerPort,
): Promise<void> {
  for (;;) {
    const tasks = listBackgroundTasks(ctx, manager);
    if (tasks.length === 0) {
      ctx.ui.notify(
        t("No background commands for this session.", "当前会话没有后台命令。"),
        "info",
      );
      return;
    }
    let capacityLine = "";
    try {
      const capacity = typeof manager.getBackgroundCapacity === "function" ? manager.getBackgroundCapacity() : undefined;
      if (capacity) {
        capacityLine = t(
          `Shared background slots: ${capacity.active}/${capacity.max} active`,
          `共享后台席位：${capacity.active}/${capacity.max} 使用中`,
        );
      }
    } catch {
      capacityLine = "";
    }
    const rows = tasks.map(view => ({ id: view.id, label: rowLabel(view) }));
    const backLabel = t("Back", "返回");
    const title = [
      t("Background commands", "后台命令"),
      t("Select a task to view its bounded output or request a stop; lifecycle tracks the root task only.", "选择任务查看有界输出或请求停止；生命周期仅跟踪根任务。"),
      ...(capacityLine ? [capacityLine] : []),
    ].join("\n");
    const choice = await ctx.ui.select(title, [...rows.map(row => row.label), backLabel]);
    if (!choice || choice === backLabel) return;
    const row = rows.find(entry => entry.label === choice);
    if (!row) continue;

    for (;;) {
      const fresh = getBackgroundTask(ctx, manager, row.id);
      if (!fresh) {
        ctx.ui.notify(
          t(`Background task #${row.id} is no longer available for this session.`, `后台任务 #${row.id} 在当前会话中已不可用。`),
          "warning",
        );
        break;
      }
      const viewLabel = t("View output & status", "查看输出与状态");
      const stopLabel = t("Stop task", "停止任务");
      const taskBackLabel = t("Back", "返回");
      const taskTitle = [
        t(`Background task #${fresh.id}`, `后台任务 #${fresh.id}`),
        `${fresh.commandSummary} · ${fresh.scope} · ${elapsedText(fresh.elapsedMs)} / ${fresh.seconds}s · ${statusText(fresh)}`,
        ...(fresh.occupancyRetained
          ? [t("The shared background seat could not be released.", "共享后台席位未能释放。")]
          : []),
        ...(fresh.stopRequested
          ? [t(
              `Stop requested; root exit observed: ${fresh.rootExitObserved ? "yes" : "no"}. This is not a whole-tree stop proof.`,
              `已请求停止；已观察到根进程退出：${fresh.rootExitObserved ? "是" : "否"}。这不是整树停写证明。`,
            )]
          : []),
      ].join("\n");
      const action = await ctx.ui.select(taskTitle, [viewLabel, stopLabel, taskBackLabel]);
      if (!action || action === taskBackLabel) break;
      if (action === viewLabel) {
        const text = formatBackgroundTaskDetails(fresh);
        const titleText = t(`Background task #${fresh.id}`, `后台任务 #${fresh.id}`);
        if (typeof ctx.ui.editor === "function") await ctx.ui.editor(titleText, text);
        else ctx.ui.notify(`${titleText}\n${text}`, "info");
        continue;
      }
      if (action === stopLabel) {
        const result = stopBackgroundTask(ctx, manager, fresh.id);
        if (result.ok) {
          ctx.ui.notify(
            t(
              `Stop requested for background task #${fresh.id}; waiting for observed root exit. This does not claim all descendants stopped.`,
              `已请求停止后台任务 #${fresh.id}；正在等待观察到根进程退出。这不表示所有后代已停止。`,
            ),
            "info",
          );
        } else {
          ctx.ui.notify(
            t(
              `Cannot stop background task #${fresh.id}: ${result.reason ?? "unavailable"}.`,
              `无法停止后台任务 #${fresh.id}：${result.reason ?? "不可用"}。`,
            ),
            "warning",
          );
        }
        continue;
      }
    }
  }
}
