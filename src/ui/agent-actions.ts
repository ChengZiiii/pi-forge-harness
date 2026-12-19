import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { AgentConfig } from "../types.js";
import {
  findBuiltinRole,
  listRoleTargets,
  resolveRoleEnvironment,
  resolveRoleTarget,
  type RoleEnvironment,
  type RoleTarget,
} from "../forge/pool/role-target.js";
import { createEjectDraft } from "../forge/pool/role-draft.js";
import {
  prepareBuiltinDisablePlan,
  prepareEnableDisablePlan,
  previewAndSubmitFilePlan,
} from "./role-operations.js";
import { runRoleConfigurator, openRoleTarget, showReceiptMenu } from "./role-config-ui.js";

function existingFileTargets(env: RoleEnvironment, name: string): RoleTarget[] {
  return listRoleTargets(env).filter(
    (target) =>
      target.scope !== "builtin" &&
      target.roleName.toLowerCase() === name.toLowerCase() &&
      target.exists &&
      !target.issue,
  );
}

/** Eject a built-in definition into an editable override draft (safe store). */
export async function ejectAgent(
  ctx: ExtensionCommandContext,
  name: string,
  _cfg?: AgentConfig,
): Promise<void> {
  const env = resolveRoleEnvironment(ctx);
  const builtin = findBuiltinRole(name);
  if (!builtin) {
    ctx.ui.notify(`Built-in role "${name}" was not found.`, "warning");
    return;
  }
  const wanted = await ctx.ui.select("Choose location", [
    ...(env.projectTrusted ? ["Project (.pi/agents/)"] : []),
    `Global (${env.globalAgentsDir})`,
  ]);
  if (!wanted) return;
  const scope = wanted.startsWith("Project") ? "project" : "global";
  if (scope === "project" && !env.projectTrusted) {
    ctx.ui.notify("Project is not trusted; cannot eject into project scope.", "warning");
    return;
  }
  const builtinTarget = resolveRoleTarget(env, builtin.name, "builtin");
  const draft = createEjectDraft(env, builtinTarget);
  draft.env = env;
  draft.scope = scope;
  draft.target = resolveRoleTarget(env, builtin.name, scope);
  await runRoleConfigurator(ctx, draft, ctx.modelRegistry);
}

async function quickToggle(ctx: ExtensionCommandContext, name: string, enabled: boolean): Promise<void> {
  const env = resolveRoleEnvironment(ctx);
  const files = existingFileTargets(env, name);
  let prepared: Awaited<ReturnType<typeof prepareEnableDisablePlan>>;
  if (files.length > 0) {
    const target = files.find((t) => t.scope === "project") ?? files[0]!;
    prepared = await prepareEnableDisablePlan({ env, target, enabled, modelRegistry: ctx.modelRegistry });
  } else if (enabled) {
    ctx.ui.notify(`${name} has no role file; nothing to enable.`, "info");
    return;
  } else {
    const builtin = findBuiltinRole(name);
    if (!builtin) {
      ctx.ui.notify(`Role "${name}" was not found.`, "warning");
      return;
    }
    let scope: "project" | "global" = env.projectTrusted ? "project" : "global";
    if (env.projectTrusted) {
      const location = await ctx.ui.select("Choose location", [
        "Project (.pi/agents/)",
        `Global (${env.globalAgentsDir})`,
      ]);
      if (!location) return;
      scope = location.startsWith("Project") ? "project" : "global";
    }
    const stub = await prepareBuiltinDisablePlan({
      env,
      roleName: builtin.name,
      scope,
      modelRegistry: ctx.modelRegistry,
    });
    if (stub.error || !stub.plan) {
      ctx.ui.notify(stub.error ?? "Cannot prepare disable stub.", "warning");
      return;
    }
    await finishFilePlan(ctx, stub.plan, enabled ? "Enable" : "Disable");
    return;
  }
  if (prepared.error) {
    ctx.ui.notify(prepared.error, "warning");
    return;
  }
  if (prepared.noop || !prepared.plan) {
    ctx.ui.notify(`${name} is already ${enabled ? "enabled" : "disabled"} (no write).`, "info");
    return;
  }
  await finishFilePlan(ctx, prepared.plan, enabled ? "Enable" : "Disable");
}

async function finishFilePlan(
  ctx: ExtensionCommandContext,
  plan: Parameters<typeof previewAndSubmitFilePlan>[0]["plan"],
  label: string,
): Promise<void> {
  const outcome = await previewAndSubmitFilePlan({
    ctx,
    plan,
    modelRegistry: ctx.modelRegistry,
    currentEnv: () => resolveRoleEnvironment(ctx),
  });
  if (!outcome) return;
  if (!outcome.ok) {
    ctx.ui.notify(`${label} rejected — no file written: ${outcome.error.message}`, "warning");
    return;
  }
  const menu = await showReceiptMenu(ctx, outcome.receipt, () => resolveRoleEnvironment(ctx), ctx.modelRegistry);
  if (menu.action === "view") {
    await openRoleTarget(ctx, resolveRoleEnvironment(ctx), menu.target, ctx.modelRegistry);
  } else if (menu.action === "edit") {
    const env = resolveRoleEnvironment(ctx);
    const target = resolveRoleTarget(env, menu.receipt.roleName, menu.receipt.scope, {
      ...(menu.receipt.path ? { path: menu.receipt.path } : {}),
    });
    if (target.exists) await openRoleTarget(ctx, env, target, ctx.modelRegistry);
  }
}

/** Disable a role via structured document update or protected built-in stub. */
export async function disableAgent(ctx: ExtensionCommandContext, name: string): Promise<void> {
  await quickToggle(ctx, name, false);
}

/** Enable a role via structured document update (deleting only pure disabled stubs). */
export async function enableAgent(ctx: ExtensionCommandContext, name: string): Promise<void> {
  await quickToggle(ctx, name, true);
}
