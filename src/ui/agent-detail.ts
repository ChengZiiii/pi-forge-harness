import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { getAgentConfig } from "../agent-types.js";
import { matchesKey, wrapTextWithAnsi, truncateToWidth } from "./tui-shim.js";
import {
  listRoleTargets,
  resolveRoleEnvironment,
  resolveRoleTarget,
  type RoleTarget,
} from "../forge/pool/role-target.js";
import { openRoleTarget } from "./role-config-ui.js";
import { t } from "../i18n.js";

export async function showAgentPermissions(ctx: ExtensionCommandContext, record: import("../types.js").AgentRecord): Promise<void> {
  const cfg = getAgentConfig(record.type);
  const tools = cfg?.builtinToolNames?.join(", ") || t("(default)", "（默认）");

  const isolation = record.worktree ? t(`worktree (${record.worktree.branch})`, `工作树（${record.worktree.branch}）`) : t("shared", "共享");
  const validation = record.validated === false ? t("FAILED", "失败") : record.validated === true ? t("passed", "通过") : t("n/a", "不适用");

  await ctx.ui.custom((tui, _theme, _kb, done) => {
    let offset = 0, page = 1;
    const fields = [
      t("Agent: ", "代理：") + (record.description || record.type) + " (" + record.id + ")",
      t("Status: ", "状态：") + record.status,
      t("Isolation: ", "隔离：") + isolation,
      t("Tools: ", "工具：") + tools,
      t("Validation: ", "校验：") + validation,
    ];
    if (record.outputFile) fields.push(t("Output file: ", "输出文件：") + record.outputFile);
    return {
      render(width: number) {
        const body = fields.flatMap(field => field.split("\n").flatMap(line => wrapTextWithAnsi(line, width)));
        page = Math.max(1, tui.terminal.rows - 3);
        offset = Math.max(0, Math.min(offset, body.length - page));
        return [
          "── " + t("Permissions & scope", "权限与范围"),
          ...body.slice(offset, offset + page),
          "── " + (offset + 1) + "–" + Math.min(offset + page, body.length) + "/" + body.length,
          t("↑↓ scroll · Esc/q/Enter close", "↑↓ 滚动 · Esc/q/Enter 关闭"),
        ].map(line => truncateToWidth(line, width));
      },
      invalidate() {},
      handleInput(data: string) {
        if (matchesKey(data, "escape") || matchesKey(data, "q") || matchesKey(data, "enter") || matchesKey(data, "return")) {
          done(undefined);
          return;
        }
        if (matchesKey(data, "up")) offset--;
        else if (matchesKey(data, "down")) offset++;
        else if (matchesKey(data, "pageUp")) offset -= page;
        else if (matchesKey(data, "pageDown")) offset += page;
        else return;
        tui.requestRender();
      },
    };
  });
}

export async function showAgentDetail(
  ctx: ExtensionCommandContext,
  name: string,
  fileOverride?: { path: string; location: "project" | "personal" },
): Promise<void> {
  const env = resolveRoleEnvironment(ctx);
  let target: RoleTarget | undefined;
  if (fileOverride) {
    const scope = fileOverride.location === "project" ? "project" : "global";
    target = resolveRoleTarget(env, name, scope, { path: fileOverride.path });
  } else {
    const targets = listRoleTargets(env).filter(
      (entry) => entry.roleName.toLowerCase() === name.toLowerCase(),
    );
    target = targets.find((entry) => entry.scope === "project" && entry.exists)
      ?? targets.find((entry) => entry.scope === "global" && entry.exists)
      ?? targets.find((entry) => entry.scope === "builtin");
  }
  if (!target) {
    ctx.ui.notify(t(`Agent config not found for "${name}".`, `未找到代理配置「${name}」。`), "warning");
    return;
  }
  if (target.issue) {
    ctx.ui.notify(t(`Role copy unavailable: ${target.issue}`, `角色副本不可用：${target.issue}`), "warning");
    return;
  }
  const result = await openRoleTarget(ctx, env, target, ctx.modelRegistry);
  if (result.nextTarget) {
    await openRoleTarget(ctx, resolveRoleEnvironment(ctx), result.nextTarget, ctx.modelRegistry);
  }
}
