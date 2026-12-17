import type { ExtensionAPI, ExtensionContext, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { userInstallHint } from "./driver-resolve.js";
import { probeContractAsync, type ContractResult } from "./contract.js";
import { verifyDriverIdentity, resolveTrustedDriver, type TrustedDriverResolution, type TrustedResolveInput } from "./trusted-resolve.js";
import { ComputerSession, type SessionDeps } from "./session.js";
import { SharedDriver } from "./shared-driver.js";
import { makeComputerTool, makeStatusTool, type Action, type InputReceipt } from "./tool.js";
import { DesktopLock } from "./lock.js";
import { resolveProjectTrust } from "../../project-trust.js";

export type DesktopOptions = {
  /** Test-injected contract. Still requires explicit `enable()`; never probed at registration. */
  contract?: ContractResult;
  sessionDeps?: SessionDeps;
  lockPath?: string;
  now?: () => number;
  probe?: (cmd: string, signal: AbortSignal, timeoutMs?: number) => Promise<ContractResult>;
  timeoutMs?: number;
  resolveInput?: TrustedResolveInput;
};

export type DesktopState = "disabled" | "enabling" | "ready" | "failed" | "closed";

export interface DesktopController {
  state(): DesktopState;
  enabled(): boolean;
  status(): { state: DesktopState; enabled: boolean; reason: string; resolved: string | null; version: string | null; probed: boolean };
  enable(ctx: ExtensionContext, options?: { signal?: AbortSignal }): Promise<{ ok: boolean; reason?: string }>;
  disable(): void;
  shutdown(): Promise<void>;
}

const reads = new Set<Action>(["capture", "zoom", "verify", "wait", "list_apps", "list_windows"]);

function skillPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const root of [resolve(here, "../../../.."), resolve(here, "../../..")]) {
    const path = join(root, "skills", "computer-use");
    if (existsSync(join(path, "SKILL.md"))) return path;
  }
  return join(here, "missing-computer-use-skill");
}

function output(value: string | { output: string; attachments?: { url: string; mime?: string }[] }) {
  const result = typeof value === "string" ? { output: value } : value;
  const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [{ type: "text", text: result.output }];
  for (const attachment of result.attachments ?? []) {
    const m = /^data:([^;,]+);base64,([\s\S]+)$/.exec(attachment.url);
    if (m) content.push({ type: "image", mimeType: m[1], data: m[2] });
  }
  return { content, details: {} };
}

/**
 * Register as part of the containing Pi extension, never as a second executor.
 * Registration is inert: no resolver, probe, child process, or DesktopLock runs
 * until a trusted interactive `enable()`.
 */
export function registerDesktop(pi: ExtensionAPI, options: DesktopOptions = {}): DesktopController {
  const serverDisabled = process.env.PI_FORGE_DESKTOP_ENABLED === "0";
  let currentState: DesktopState = "disabled";
  let reason = serverDisabled
    ? "desktop disabled by PI_FORGE_DESKTOP_ENABLED=0"
    : "desktop is not enabled; not probed. Run /forge-desktop enable in a trusted project.";
  let probed = false;
  let resolvedCmd: string | null = null;
  let driverVersion: string | null = null;
  let resolution: Extract<TrustedDriverResolution, { ok: true }> | undefined;
  let contract: ContractResult | undefined;
  let shared: SharedDriver | null = null;
  let lock: DesktopLock | null = null;
  let fallback: ComputerSession | null = null;
  let computerRegistered = false;
  let ended = false;
  let pendingEnable: Promise<{ ok: boolean; reason?: string }> | null = null;
  let pendingAbort: AbortController | undefined;
  const epochs = new WeakMap<ComputerSession, number>();

  const closeResources = () => {
    const s = shared;
    shared = null;
    const l = lock;
    lock = null;
    fallback = null;
    try { s?.close(); } catch { /* best-effort */ }
    try { l?.close(); } catch { /* best-effort */ }
  };

  const degradeDesktop = (nextReason: string) => {
    closeResources();
    currentState = "failed";
    reason = nextReason;
  };

  const readStatusPayload = async (sessionId: string | undefined): Promise<string> => {
    if (currentState !== "ready" || !contract) {
      return JSON.stringify({
        ready: false,
        enabled: currentState === "ready",
        probed,
        state: currentState,
        driver: resolvedCmd,
        version: driverVersion,
        contract: { min: "0.28.0", testedAgainst: "0.28.2" },
        session: sessionId ?? "per Pi session",
        problem: reason,
        remediation: serverDisabled
          ? "Unset PI_FORGE_DESKTOP_ENABLED=0 and restart Pi to allow optional desktop use."
          : "Run /forge-desktop enable in a trusted project with interactive UI. No driver was probed while disabled.",
      }, null, 2);
    }
    const status = makeStatusTool({
      ready: contract.ready && lock !== null,
      reason: contract.ready ? "" : contract.reason,
      resolved: resolvedCmd,
      version: driverVersion,
      installHint: userInstallHint(),
      sessionId: "per Pi session",
      ...(shared ? { healthFetch: () => shared!.health() } : {}),
    });
    const result = await status.execute({}, { sessionID: sessionId, ask: async () => { throw new Error("not available"); } });
    return typeof result === "string" ? result : JSON.stringify(result);
  };

  pi.on("resources_discover", async () => ({ skillPaths: [skillPath()] }));
  pi.registerTool({
    name: "computer_status",
    label: "Computer status",
    description: "Desktop readiness and enable state. Registration never probes the driver; enable explicitly with /forge-desktop enable in a trusted project.",
    parameters: Type.Object({}),
    execute: async (_id, _args, _signal, _update, ctx) => output(await readStatusPayload(ctx.sessionManager.getSessionId())),
  });

  const registerComputerTool = () => {
    if (computerRegistered) return;
    computerRegistered = true;
    pi.registerTool({
      name: "computer",
      label: "Computer",
      defaultActive: false,
      description: makeComputerTool({ session: fallback!, driverVersion: () => driverVersion }).description,
      parameters: Type.Object(makeComputerTool({ session: fallback!, driverVersion: () => driverVersion }).args),
      execute: async (id, args, signal, _update, ctx: ExtensionToolContext) => {
        if (ended || currentState !== "ready" || !shared || !lock || !fallback || !contract) {
          return output(JSON.stringify({ ok: false, action: args.action, error: `desktop is not ready: ${reason}` }));
        }
        if (resolution) {
          const identity = verifyDriverIdentity(resolution, options.resolveInput);
          if (!identity.ok) {
            degradeDesktop(`desktop driver authorization invalid: ${identity.reason}; run /forge-desktop enable again`);
            return output(JSON.stringify({ ok: false, action: args.action, error: reason }));
          }
        }
        const activeShared = shared;
        const activeLock = lock;
        const activeFallback = fallback;
        const activeContract = contract;
        const computer = makeComputerTool({
          session: activeFallback,
          sessionFor: id => activeShared.owner(id),
          driverVersion: () => driverVersion,
          operation: async <T>(session: ComputerSession, action: Action, work: () => Promise<T>, valid: () => boolean, receipt: () => InputReceipt | undefined): Promise<T> => {
            if (ended || currentState !== "ready") throw new Error("desktop is not ready");
            const lease = activeLock.acquire();
            let safe = true;
            try {
              if (!reads.has(action) && action !== "focus_app" && action !== "launch_app") {
                if (epochs.get(session) !== lease.epoch) { session.invalidateTarget(); throw new Error("stale_target: desktop changed since capture; capture again"); }
                const target = session.sticky;
                if (!target?.pid || target.windowId === undefined) throw new Error("no captured window target");
                const windows = await session.call("list_windows", {}, 10000);
                const rows = (windows.structured as { windows?: Array<{ pid?: number; window_id?: number }> } | undefined)?.windows;
                if (windows.isError || !Array.isArray(rows) || !rows.some(row => row.pid === target.pid && row.window_id === target.windowId)) { session.invalidateTarget(); throw new Error("stale_target: window identity cannot be confirmed"); }
              }
              if (!valid()) throw new Error("approval expired, cancelled or session changed before dispatch");
              // Reads and waits have no external side effects: a failed read must
              // not leave a permanent unresolved input claim/lock.
              safe = reads.has(action);
              const result = await work();
              // Only the internal structured receipt can establish a completed input.
              const proof = receipt();
              const settled = proof && proof.action === action && proof.ok === true && (proof.decision === "done" || (proof.decision === "verify_fresh_state" && proof.recognized));
              if (!reads.has(action) && !settled) {
                throw new Error("desktop input result uncertain or failed; claim retained. Desktop operations including capture are blocked; reconcile independently before any manual recovery. Do not retry input.");
              }
              safe = true;
              return result;
            } finally {
              if (safe) {
                const epoch = activeLock.release(lease.token);
                if (action === "capture" || action === "zoom") epochs.set(session, epoch);
                else if (!reads.has(action) && epochs.has(session)) epochs.set(session, epoch);
              }
            }
          },
        });
        const owner = ctx.sessionManager.getSessionId();
        const now = options.now ?? Date.now;
        const started = now();
        const deadline = started + 60000;
        const safePreview = (value: unknown): string => {
          const text = typeof value === "string" ? value : JSON.stringify(value ?? "");
          const clipped = text.length > 80 ? `${text.slice(0, 80)}…` : text;
          return /(pass(word)?|secret|token|api[_-]?key|credential)/i.test(clipped) ? "[redacted sensitive text]" : clipped;
        };
        const ask = async (request: { permission: string; metadata: Record<string, unknown> }) => {
          if (ended || currentState !== "ready" || signal?.aborted || !ctx.hasUI || !ctx.isProjectTrusted()) throw new Error("trusted interactive approval unavailable");
          const target = typeof args.window_id === "number" || typeof args.pid === "number" || typeof args.app === "string"
            ? `app=${String(args.app ?? "captured target")} pid=${String(args.pid ?? "captured")} window=${String(args.window_id ?? "captured")}`
            : "current captured target (see recent capture)";
          const detail = [
            `Action: ${String(request.metadata.action)}`,
            `Target: ${target}`,
            args.element_index !== undefined ? `Element: ${String(args.element_index)}` : "",
            args.x !== undefined || args.y !== undefined ? `Coordinates: (${String(args.x ?? "")}, ${String(args.y ?? "")})` : "",
            args.keys !== undefined || args.key !== undefined ? `Keys: ${safePreview(args.keys ?? args.key)}` : "",
            args.text !== undefined ? `Text preview: ${safePreview(args.text)}` : "",
            args.value !== undefined ? `Value preview: ${safePreview(args.value)}` : "",
            `Foreground: ${args.raise === true || args.delivery_mode === "foreground" || (args.action === "launch_app" && args.start_minimized === false) ? "yes (brings app to front)" : "no"}`,
            "Scope: this single action only; expires after 60 seconds or on cancel/session change.",
          ].filter(Boolean).join("\n");
          const granted = await ctx.ui.confirm(`Desktop permission: ${request.permission}`, detail, { timeout: 60000 });
          if (!granted || signal?.aborted || ended || currentState !== "ready" || now() - started > 60000 || owner !== ctx.sessionManager.getSessionId()) throw new Error("denied, expired, cancelled or session changed");
        };
        return output(await computer.execute(args, { sessionID: owner, messageID: id, abort: signal, ask, valid: () => !ended && currentState === "ready" && !signal?.aborted && owner === ctx.sessionManager.getSessionId() && (reads.has(args.action as Action) || now() <= deadline), computerGate: true } as never));
      },
    });
  };

  const doEnable = async (ctx: ExtensionContext, enableOptions: { signal?: AbortSignal } = {}): Promise<{ ok: boolean; reason?: string }> => {
    if (ended) return { ok: false, reason: "desktop controller is closed" };
    if (serverDisabled) return { ok: false, reason: "desktop disabled by PI_FORGE_DESKTOP_ENABLED=0" };
    if (currentState === "ready") return { ok: true };
    if (!resolveProjectTrust(ctx)) return { ok: false, reason: "desktop can only be enabled in a trusted project" };
    if (ctx.hasUI !== true) return { ok: false, reason: "desktop enable requires trusted interactive UI" };
    currentState = "enabling";
    reason = "probing desktop driver";
    const abort = new AbortController();
    pendingAbort = abort;
    const onExternalAbort = () => abort.abort();
    if (enableOptions.signal?.aborted) abort.abort();
    else enableOptions.signal?.addEventListener("abort", onExternalAbort, { once: true });
    try {
      let nextContract: ContractResult;
      let nextResolution: typeof resolution;
      if (options.contract) {
        nextContract = options.contract;
        probed = true;
      } else {
        const resolved = resolveTrustedDriver(options.resolveInput ?? {});
        if (!resolved.ok) {
          probed = true;
          currentState = "failed";
          reason = resolved.reason;
          return { ok: false, reason };
        }
        nextResolution = resolved;
        if (resolved.requiresConfirmation) {
          const approved = await ctx.ui.confirm(
            "Enable desktop driver from a non-standard location?",
            `Driver: ${resolved.cmd}\nSource: ${resolved.source}\nReal path: ${resolved.identity.realPath}\nThis location is outside the standard installer directories. Enable this exact binary?`,
          );
          if (!approved) {
            probed = false;
            currentState = "failed";
            reason = "non-standard desktop driver location was not confirmed; not probed";
            return { ok: false, reason };
          }
        }
        const probe = options.probe ?? ((cmd: string, signal: AbortSignal, timeoutMs?: number) => probeContractAsync(cmd, { signal, timeoutMs }));
        nextContract = await probe(resolved.cmd, abort.signal, options.timeoutMs);
        probed = true;
        if (ended || abort.signal.aborted) {
          currentState = ended ? "closed" : "failed";
          reason = ended ? "desktop controller closed during enable" : "desktop enable cancelled";
          return { ok: false, reason };
        }
        const identity = verifyDriverIdentity(resolved, options.resolveInput);
        if (!identity.ok) {
          currentState = "failed";
          reason = `desktop driver identity changed during enable: ${identity.reason}`;
          return { ok: false, reason };
        }
      }
      if (!nextContract.ready || !nextContract.mcpInvocation) {
        currentState = "failed";
        reason = nextContract.reason || "driver does not satisfy the desktop contract";
        resolvedCmd = nextContract.resolved;
        driverVersion = nextContract.version;
        return { ok: false, reason };
      }
      const invocation = nextContract.mcpInvocation;
      const nextShared = new SharedDriver(invocation, options.sessionDeps);
      nextShared.useLegacyEvents();
      let nextLock: DesktopLock;
      try {
        nextLock = new DesktopLock(options.lockPath ?? join(homedir(), ".pi", "forge", "v1", "desktop.sqlite"));
      } catch (error) {
        try { nextShared.close(); } catch { /* best-effort */ }
        currentState = "failed";
        reason = `desktop coordination unavailable: ${String(error)}`;
        return { ok: false, reason };
      }
      if (ended) {
        try { nextShared.close(); } catch { /* best-effort */ }
        try { nextLock.close(); } catch { /* best-effort */ }
        currentState = "closed";
        reason = "desktop controller closed during enable";
        return { ok: false, reason };
      }
      shared = nextShared;
      lock = nextLock;
      fallback = new ComputerSession(invocation, randomUUID(), options.sessionDeps);
      contract = nextContract;
      resolution = nextResolution;
      resolvedCmd = nextContract.resolved;
      driverVersion = nextContract.version;
      reason = "";
      registerComputerTool();
      // The tool is registered with defaultActive=false; activate it through the
      // public API so the host declares it to the model after enable.
      try {
        const api = pi as unknown as { setActiveTools?: (names: string[]) => void; getActiveTools?: () => string[] };
        const active = api.getActiveTools?.() ?? [];
        if (!active.includes("computer")) api.setActiveTools?.([...active, "computer"]);
      } catch { /* host may reject during enable */ }
      currentState = "ready";
      probed = true;
      return { ok: true };
    } catch (error) {
      closeResources();
      currentState = "failed";
      reason = `desktop enable failed: ${error instanceof Error ? error.message : String(error)}`;
      return { ok: false, reason };
    } finally {
      pendingAbort = undefined;
      enableOptions.signal?.removeEventListener("abort", onExternalAbort);
    }
  };

  const enable = (ctx: ExtensionContext, enableOptions: { signal?: AbortSignal } = {}): Promise<{ ok: boolean; reason?: string }> => {
    if (pendingEnable) return pendingEnable;
    if (currentState === "ready") return Promise.resolve({ ok: true });
    pendingEnable = doEnable(ctx, enableOptions).finally(() => { pendingEnable = null; });
    return pendingEnable;
  };

  const disable = () => {
    pendingAbort?.abort();
    closeResources();
    if (!ended) {
      currentState = "disabled";
      reason = "desktop disabled by user; not probed. Run /forge-desktop enable to re-authorize.";
    }
  };

  const shutdown = async () => {
    ended = true;
    pendingAbort?.abort();
    try { await pendingEnable; } catch { /* ignore */ }
    closeResources();
    currentState = "closed";
    reason = "desktop controller closed";
  };

  const controller: DesktopController = {
    state: () => currentState,
    enabled: () => currentState === "ready",
    status: () => ({ state: currentState, enabled: currentState === "ready", reason, resolved: resolvedCmd, version: driverVersion, probed }),
    enable,
    disable,
    shutdown,
  };

  const registerCommand = (pi as unknown as { registerCommand?: (name: string, def: { description: string; handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }) => void }).registerCommand;
  if (typeof registerCommand === "function") {
    registerCommand.call(pi, "forge-desktop", {
      description: "Desktop enablement: /forge-desktop status | enable | disable",
      handler: async (args: string, ctx: ExtensionContext) => {
        const action = (args || "").trim().split(/\s+/)[0] || "status";
        try {
          if (action === "enable") {
            const result = await enable(ctx);
            ctx.ui?.notify?.(result.ok ? "Desktop enabled" : `Desktop not enabled: ${result.reason}`, result.ok ? "info" : "warning");
          } else if (action === "disable") {
            disable();
            ctx.ui?.notify?.("Desktop disabled", "info");
          } else if (action === "status") {
            ctx.ui?.notify?.(await readStatusPayload(ctx.sessionManager.getSessionId()), "info");
          } else {
            ctx.ui?.notify?.("Usage: /forge-desktop status | enable | disable", "warning");
          }
        } catch (error) {
          ctx.ui?.notify?.(error instanceof Error ? error.message : String(error), "error");
        }
      },
    });
  }

  pi.on("session_shutdown", async () => { await shutdown(); });
  pi.on("session_before_switch", async (_event, ctx) => { shared?.manager.handleDeleted({ sessionID: ctx.sessionManager.getSessionId(), seq: 0 }); });
  return controller;
}
