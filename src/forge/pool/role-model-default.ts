import { t } from "../../i18n.js";
import { loadProjectSettings, loadSettings } from "../../settings.js";
import type { RoleEnvironment } from "./role-target.js";

/** Default for an unpinned role when the task has no explicit model. */
export function roleModelDefault(env: RoleEnvironment) {
  const host = loadSettings(env.cwd, env).subagentModel;
  const project = loadProjectSettings(env.cwd, env);
  const inherited = host && host !== "inherit" ? host : undefined;
  const origin = project.subagentModel !== undefined ? t("project", "项目") : t("global", "全局");
  const parent = t("inherit (parent)", "继承（父会话）");
  const source = inherited ? t(`subagent default (${origin})`, `子代理默认（${origin}）`) : parent;
  return { inherited, source };
}
