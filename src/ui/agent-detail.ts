import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { getAgentConfig } from "../agent-types.js";
import { borderLine, framedRow, getBoxChars, getThemeColors } from "./theme.js";
import { matchesKey } from "./tui-shim.js";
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
    return {
      render() {
        const th = getThemeColors();
        const box = getBoxChars();

        // Use a default width if terminal is not accessible or too small
        const terminalWidth = tui?.terminal?.columns;
        const safeWidth = terminalWidth ? Math.min(terminalWidth, Math.max(20, Math.floor(terminalWidth * 0.7))) : 60;
        const innerW = Math.max(1, safeWidth - 4);

        const lines: string[] = [];
        lines.push(borderLine(safeWidth, th, box, "top"));
        lines.push(framedRow(`${th.title}${t("PERMISSIONS & SCOPE", "权限与范围")}${th.reset}`, innerW, th, box));
        lines.push(borderLine(safeWidth, th, box, "mid"));

        lines.push(framedRow(`${th.dim}${t("Agent:", "代理：")}${th.reset} ${record.description || record.type} (${record.id})`, innerW, th, box));
        lines.push(framedRow(`${th.dim}${t("Status:", "状态：")}${th.reset} ${record.status}`, innerW, th, box));
        lines.push(framedRow(`${th.dim}${t("Isolation:", "隔离：")}${th.reset} ${isolation}`, innerW, th, box));
        lines.push(framedRow(`${th.dim}${t("Tools:", "工具：")}${th.reset} ${tools}`, innerW, th, box));
        lines.push(framedRow(`${th.dim}${t("Validation:", "校验：")}${th.reset} ${record.validated === true ? th.success : record.validated === false ? th.error : th.dim}${validation}${th.reset}`, innerW, th, box));

        if (record.outputFile) {
          lines.push(framedRow(`${th.dim}${t("Output file:", "输出文件：")}${th.reset} ${record.outputFile}`, innerW, th, box));
        }

        lines.push(framedRow("", innerW, th, box));
        lines.push(framedRow(`${th.dim}${t("Press [Esc] or [q] or [Enter] to close.", "按 [Esc]、[q] 或 [Enter] 关闭。")}${th.reset}`, innerW, th, box));
        lines.push(borderLine(safeWidth, th, box, "bottom"));

        return lines;
      },
      invalidate() {},
      handleInput(data: string) {
        if (matchesKey(data, "escape") || matchesKey(data, "q") || matchesKey(data, "enter") || matchesKey(data, "return")) {
          done(undefined);
        }
      },
    };
  }, { overlay: true, overlayOptions: { width: "70%" } });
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
