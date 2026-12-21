/** Host interaction capability checks shared by menu/list views. */

import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { t } from "../i18n.js";

export function hostMode(ctx: Pick<ExtensionCommandContext, "mode"> | { mode?: string }): string | undefined {
  const mode = (ctx as { mode?: unknown }).mode;
  return typeof mode === "string" ? mode : undefined;
}

/** True when the host explicitly reports a non-TUI mode (RPC/print/json). */
export function isExplicitNonTui(ctx: Pick<ExtensionCommandContext, "mode"> | { mode?: string }): boolean {
  const mode = hostMode(ctx);
  return mode === "rpc" || mode === "print" || mode === "json";
}

export function isNonInteractiveHost(ctx: Pick<ExtensionCommandContext, "mode" | "hasUI"> & { ui?: unknown }): boolean {
  const mode = hostMode(ctx);
  if (mode === "print" || mode === "json" || mode === "rpc") {
    // RPC still has standard select; print/json do not.
    if (mode === "print" || mode === "json") return true;
    return typeof (ctx as { ui?: { select?: unknown } }).ui?.select !== "function";
  }
  if (ctx.hasUI === false) return true;
  return typeof (ctx as { ui?: { select?: unknown } }).ui?.select !== "function";
}

/** Custom terminal components only exist when the host exposes the custom renderer. */
export function supportsCustomUi(ctx: Pick<ExtensionCommandContext, "mode"> & { ui?: any }): boolean {
  const mode = hostMode(ctx);
  if (mode === "rpc" || mode === "print" || mode === "json") return false;
  return typeof ctx.ui?.custom === "function";
}

export function notifyNativeTuiOnly(
  ctx: { ui?: { notify?: (message: string, level?: "error" | "info" | "warning") => void } },
  feature: string,
): void {
  const mode = (ctx as { mode?: string }).mode ?? "current";
  try {
    ctx.ui?.notify?.(
      t(
        `${feature} requires the native TUI (terminal custom components); the current ${mode} host cannot display it. Returned without changes. Use /agents from the native TUI.`,
        `${feature}需要原生 TUI（终端自定义组件）；当前 ${mode} 宿主无法显示，已返回且未修改。请在原生 TUI 中通过 /agents 使用。`,
      ),
      "warning",
    );
  } catch {
    /* feedback channel is optional */
  }
}
