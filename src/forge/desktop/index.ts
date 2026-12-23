import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync, realpathSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { userInstallHint } from "./driver-resolve.js";
import { probeContractAsync, type ContractResult, type McpInvocation } from "./contract.js";
import { verifyDriverIdentity, resolveTrustedDriver, type TrustedDriverResolution, type TrustedResolveInput } from "./trusted-resolve.js";
import { ComputerSession, type SessionDeps } from "./session.js";
import { SharedDriver } from "./shared-driver.js";
import { COMPUTER_TOOL_DESCRIPTION, STATUS_TOOL_DESCRIPTION, computerToolArgs, makeComputerTool, validateComputerAction, type Action, type InputReceipt } from "./tool.js";
import { blockedKeyReason, blockedTypeReason } from "./safety.js";
import { DesktopLock } from "./lock.js";
import { resolvePermission } from "../permission-mode.js";

export type DesktopOptions = {
  /** Test-injected contract. Trusted resolution and identity binding still run. */
  contract?: ContractResult;
  sessionDeps?: SessionDeps;
  lockPath?: string;
  now?: () => number;
  probe?: (cmd: string, signal: AbortSignal, timeoutMs?: number) => Promise<ContractResult>;
  timeoutMs?: number;
  resolveInput?: TrustedResolveInput;
  /** Host mode lookup (e.g. Forge Plan Mode). Absent means normal. */
  getSessionMode?: (sessionId: string) => string | undefined;
  /** Global computer-use feature switch lookup (defaults to true when omitted in tests). */
  isEnabled?: () => boolean;
  /** Owning session's current permission mode, when the host can provide it. */
  getPermission?: (sessionId: string, project: string | undefined) => { mode: string; legacy: boolean };
};

export type DesktopState = "idle" | "disabled" | "preparing" | "ready" | "failed" | "closed";

export interface DesktopConfirmRequest {
  kind: "path" | "permission";
  permission: string;
  title: string;
  detail: string;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface DesktopBinding {
  kind: "main" | "worker";
  mainSessionId: string;
  /** Per runtime session/attempt identity used for the driver's isolated ComputerSession. */
  driverSessionId: string;
  /** Trusted project root bound to the session (diagnostic identity). */
  root?: string;
  /** Safe human label for driver path confirmations (worker role/id; absent for main). */
  label?: string;
  checkEligible(): { ok: true } | { ok: false; reason: string };
  confirm(request: DesktopConfirmRequest): Promise<boolean>;
}

export interface DesktopToolDefinition {
  name: string;
  label: string;
  description: string;
  parameters: ReturnType<typeof Type.Object>;
  execute(toolCallId: string, params: Record<string, unknown>, signal: AbortSignal | undefined, onUpdate: unknown, ctx: unknown): Promise<{ content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>; details: Record<string, unknown> }>;
}

export interface DesktopToolSet {
  computer_status: DesktopToolDefinition;
  computer: DesktopToolDefinition;
}

export interface DesktopController {
  state(): DesktopState;
  status(sessionId?: string): { state: DesktopState; enabled: boolean; settingEnabled: boolean; reason: string; resolved: string | null; version: string | null; probed: boolean };
  shutdown(): Promise<void>;
  /** Build identity-bound tool definitions for a qualified subagent session. */
  createToolsForBinding(binding: DesktopBinding): DesktopToolSet;
  /** Release one stopped/completed worker driver session without touching siblings or main. */
  releaseDriverSession(driverSessionId: string): void;
}

export function desktopServerDisabled(): boolean {
  return process.env.PI_FORGE_DESKTOP_ENABLED === "0";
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

function jsonFailure(action: unknown, error: string): string {
  return JSON.stringify({ ok: false, action, error });
}

function raceWithCancel<T>(promise: Promise<T>, signal: AbortSignal | undefined, timeoutMs: number, fallback: T): Promise<T> {
  if (signal?.aborted) return Promise.resolve(fallback);
  return new Promise<T>((resolvePromise) => {
    let settled = false;
    const finish = (value: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolvePromise(value);
    };
    const onAbort = () => finish(fallback);
    const timer = setTimeout(() => finish(fallback), Math.max(1, timeoutMs));
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => finish(value),
      () => finish(fallback),
    );
  });
}

function pathForPlatform(platform: NodeJS.Platform) {
  if (platform === "win32") {
    return {
      isAbsolute: (p: string) => /^([A-Za-z]:[\\/]|\\\\)/.test(p),
      normalize: (p: string) => normalize(p.replace(/\//g, "\\")).replace(/\\+$/, "").toLowerCase(),
    };
  }
  return { isAbsolute, normalize: (p: string) => normalize(p).replace(/\/+$/, "") };
}

/**
 * Register as part of the containing Pi extension, never as a second executor.
 * Tool declarations are static and inert: no resolver, probe, child process,
 * lock, or confirmation runs at registration or status time.
 */
export function registerDesktop(pi: ExtensionAPI, options: DesktopOptions = {}): DesktopController {
  const serverDisabled = desktopServerDisabled();
  let currentState: DesktopState = serverDisabled ? "disabled" : "idle";
  let reason = serverDisabled
    ? "desktop disabled by PI_FORGE_DESKTOP_ENABLED=0; not probed"
    : "desktop idle; prepared on the first qualified computer request. Load the computer-use skill first.";
  let probed = false;
  let resolvedCmd: string | null = null;
  let driverVersion: string | null = null;
  let resolution: Extract<TrustedDriverResolution, { ok: true }> | undefined;
  let contract: ContractResult | undefined;
  let boundInvocation: McpInvocation | undefined;
  let shared: SharedDriver | null = null;
  let lock: DesktopLock | null = null;
  let fallback: ComputerSession | null = null;
  let ended = false;
  let generation = 0;
  const epochs = new WeakMap<ComputerSession, number>();
  const sessionDriverKeys = new Map<string, Set<string>>();
  const clock = options.now ?? Date.now;
  const platformPaths = pathForPlatform(options.resolveInput?.platform ?? process.platform);
  const normalizeRoot = (root: string | undefined): string => {
    if (!root) return "";
    try { return platformPaths.normalize(resolve(root)); } catch { return ""; }
  };

  const settingEnabled = (): boolean => (options.isEnabled ? options.isEnabled() : true);
  const featureDisabledReason = (): string | null => {
    if (serverDisabled) return "desktop disabled by PI_FORGE_DESKTOP_ENABLED=0; not probed";
    if (!settingEnabled()) return "computer use is disabled in settings; enable it in /agents -> Settings -> Computer use";
    return null;
  };

  type Preparation = { promise: Promise<{ ok: boolean; reason?: string }>; abort: AbortController; waiters: number; generation: number };
  let preparation: Preparation | null = null;

  const pendingResourceCloses = new Set<Promise<void>>();
  const closeResources = (): Promise<void> => {
    const s = shared;
    shared = null;
    const l = lock;
    lock = null;
    fallback = null;
    const closing = (async () => {
      if (s) {
        try {
          await Promise.race([s.close(), new Promise<void>((r) => { const t = setTimeout(r, 10_000); t.unref?.(); })]);
        } catch { /* best-effort */ }
      }
      try { l?.close(); } catch { /* best-effort */ }
    })();
    pendingResourceCloses.add(closing);
    void closing.finally(() => { pendingResourceCloses.delete(closing); });
    return closing;
  };

  const degradeDesktop = (nextReason: string) => {
    currentState = "failed";
    reason = nextReason;
    void closeResources();
  };

  const remediationFor = (state: DesktopState): string => {
    if (state === "disabled") return "Unset PI_FORGE_DESKTOP_ENABLED=0 and restart Pi to allow optional desktop use.";
    if (state === "idle") return "Enable Computer use in /agents -> Settings, then load the computer-use skill and call computer when a real desktop task needs it; no per-session or per-action approval is needed. Preparation happens on demand.";
    if (state === "preparing") return "Desktop driver preparation is in progress and can be cancelled by stopping the request or changing sessions.";
    if (state === "ready") return "";
    if (state === "closed") return "This session's desktop controller is closed; start a new session or restart Pi to use desktop again.";
    return `Fix the problem above, then issue a new qualified computer request; preparation retries on demand, never in the background. ${userInstallHint()}`;
  };

  const verifyInvocationBinding = (
    invocation: McpInvocation,
    res: Extract<TrustedDriverResolution, { ok: true }>,
  ): { ok: true } | { ok: false; reason: string } => {
    const platform = options.resolveInput?.platform ?? process.platform;
    const p = pathForPlatform(platform);
    const command = typeof invocation.command === "string" ? invocation.command : "";
    if (!command || command.includes("\0")) return { ok: false, reason: "manifest mcp_invocation.command is missing or invalid" };
    if (!p.isAbsolute(command)) return { ok: false, reason: "manifest mcp_invocation.command is not an absolute path to the verified driver binary" };
    try {
      if (!existsSync(command)) return { ok: false, reason: "manifest mcp_invocation.command does not exist; refusing to launch an unverified executable" };
      const real = realpathSync.native ? realpathSync.native(command) : realpathSync(command);
      if (p.normalize(real) !== p.normalize(res.identity.realPath)) {
        return { ok: false, reason: "manifest mcp_invocation.command points to a different executable than the verified driver; refusing to launch it" };
      }
      return { ok: true };
    } catch {
      return { ok: false, reason: "manifest mcp_invocation.command identity cannot be verified; refusing to launch it" };
    }
  };

  const verifyReady = (): { ok: true } | { ok: false; reason: string } => {
    if (ended || currentState === "closed") return { ok: false, reason: "desktop controller is closed" };
    if (currentState !== "ready" || !resolution || !contract || !boundInvocation) return { ok: false, reason: `desktop is not ready: ${reason}` };
    const identity = verifyDriverIdentity(resolution, options.resolveInput);
    if (!identity.ok) return { ok: false, reason: `desktop driver authorization invalid: ${identity.reason}` };
    const bindingCheck = verifyInvocationBinding(contract.mcpInvocation ?? boundInvocation, resolution);
    if (!bindingCheck.ok) return bindingCheck;
    return { ok: true };
  };

  const statusPayload = async (sessionId: string | undefined): Promise<string> => {
    let health: Record<string, unknown> | undefined;
    const featureReason = featureDisabledReason();
    const effectiveState = serverDisabled ? "disabled" : currentState;
    const effectiveReason = featureReason ?? reason;
    if (currentState === "ready" && shared) {
      try { health = await shared.health(); }
      catch { health = { degraded: "health_report unavailable — manifest contract state shown instead" }; }
    }
    return JSON.stringify({
      ready: currentState === "ready" && contract?.ready === true && lock !== null && !featureReason,
      state: effectiveState,
      enabled: currentState === "ready" && !featureReason,
      settingEnabled: settingEnabled(),
      probed,
      driver: resolvedCmd,
      version: driverVersion,
      contract: { min: "0.28.0", testedAgainst: "0.28.2" },
      session: sessionId ?? "per Pi session",
      ...(currentState === "ready" && !featureReason ? {} : { problem: effectiveReason, remediation: remediationFor(effectiveState) }),
      ...(health ? { health } : {}),
      ...(currentState === "ready" && !featureReason
        ? {
            macos_tcc_note:
              "macOS: if automation was granted but clicks land nowhere, the TCC grant may be stale — System Settings > Privacy & Security > Accessibility/Automation, remove and re-grant the terminal running Pi.",
          }
        : {}),
      update_check: "to check for a newer driver, run `cua-driver check-update` yourself in a terminal; this plugin never polls or refreshes",
    }, null, 2);
  };

  const runPreparation = async (
    requester: DesktopBinding,
    abortSignal: AbortSignal,
    prepGeneration: number,
  ): Promise<{ ok: boolean; reason?: string }> => {
    const abandon = (nextReason: string, nextState: DesktopState = "idle"): { ok: false; reason: string } => {
      if (!ended && generation === prepGeneration && currentState === "preparing") {
        currentState = nextState;
        reason = nextReason;
      }
      return { ok: false, reason: nextReason };
    };
    currentState = "preparing";
    reason = "preparing desktop driver";
    let nextShared: SharedDriver | null = null;
    let nextLock: DesktopLock | null = null;
    try {
      const resolved = resolveTrustedDriver(options.resolveInput ?? {});
      if (!resolved.ok) return abandon(resolved.reason, "failed");
      if (ended || abortSignal.aborted || generation !== prepGeneration) return abandon("desktop preparation cancelled", ended ? "closed" : "idle");
      if (resolved.requiresConfirmation) {
        const permission = options.getPermission
          ? options.getPermission(requester.mainSessionId, requester.root)
          : resolvePermission({ sessionId: requester.mainSessionId, project: requester.root, projectTrusted: false });
        // YOLO applies to eligible tool operations, not approving a new
        // executable identity outside standard installer locations.
        const approved = (permission.mode === "yolo" && !permission.legacy) ? false : await requester.confirm({
          kind: "path",
          permission: "desktop:driver-path",
          title: "Use desktop driver from a non-standard location?",
          detail: [
            requester.label ? `Requester: ${requester.label}` : "Requester: main session",
            `Driver: ${resolved.cmd}`,
            `Source: ${resolved.source}`,
            `Real path: ${resolved.identity.realPath}`,
            "This location is outside the standard installer directories. Allow this exact binary for this request?",
          ].join("\n"),
          timeoutMs: 60_000,
          signal: abortSignal,
        });
        if (!approved) return abandon("non-standard desktop driver location was not confirmed; not probed", "failed");
        if (ended || abortSignal.aborted || generation !== prepGeneration) return abandon("desktop preparation cancelled", ended ? "closed" : "idle");
      }
      let nextContract: ContractResult;
      if (options.contract) {
        nextContract = options.contract;
        probed = true;
      } else {
        const probe = options.probe ?? ((cmd: string, signal: AbortSignal, timeoutMs?: number) => probeContractAsync(cmd, { signal, timeoutMs }));
        let onProbeAbort!: () => void;
        const probeCancelled = new Promise<null>((resolveCancelledProbe) => {
          onProbeAbort = () => resolveCancelledProbe(null);
          abortSignal.addEventListener("abort", onProbeAbort, { once: true });
        });
        let probedContract: ContractResult | null;
        try {
          probedContract = await Promise.race([
            Promise.resolve().then(() => probe(resolved.cmd, abortSignal, options.timeoutMs)),
            probeCancelled,
          ]);
        } finally {
          abortSignal.removeEventListener("abort", onProbeAbort);
        }
        if (probedContract === null || ended || abortSignal.aborted || generation !== prepGeneration) {
          return abandon("desktop preparation cancelled", ended ? "closed" : "idle");
        }
        nextContract = probedContract;
        probed = true;
        const identity = verifyDriverIdentity(resolved, options.resolveInput);
        if (!identity.ok) {
          resolvedCmd = null;
          driverVersion = nextContract.version;
          return abandon(`desktop driver identity changed during preparation: ${identity.reason}`, "failed");
        }
      }
      if (!nextContract.ready || !nextContract.mcpInvocation) {
        resolvedCmd = nextContract.resolved;
        driverVersion = nextContract.version;
        contract = undefined;
        boundInvocation = undefined;
        resolution = undefined;
        return abandon(nextContract.reason || "driver does not satisfy the desktop contract", "failed");
      }
      const invocationCheck = verifyInvocationBinding(nextContract.mcpInvocation, resolved);
      if (!invocationCheck.ok) {
        resolvedCmd = nextContract.resolved;
        driverVersion = nextContract.version;
        return abandon(invocationCheck.reason, "failed");
      }
      // Bind the launch to the verified binary itself, never re-resolving the manifest string via PATH.
      const launchInvocation: McpInvocation = { command: resolved.cmd, args: [...nextContract.mcpInvocation.args] };
      nextShared = new SharedDriver(launchInvocation, options.sessionDeps);
      nextShared.useLegacyEvents();
      try {
        nextLock = new DesktopLock(options.lockPath ?? join(homedir(), ".pi", "forge", "v1", "desktop.sqlite"));
      } catch (error) {
        try { await nextShared.close(); } catch { /* best-effort */ }
        nextShared = null;
        return abandon(`desktop coordination unavailable: ${String(error)}`, "failed");
      }
      if (ended || abortSignal.aborted || generation !== prepGeneration) {
        try { await nextShared.close(); } catch { /* best-effort */ }
        try { nextLock.close(); } catch { /* best-effort */ }
        return abandon("desktop preparation cancelled", ended ? "closed" : "idle");
      }
      shared = nextShared;
      lock = nextLock;
      fallback = new ComputerSession(launchInvocation, randomUUID(), options.sessionDeps);
      contract = nextContract;
      resolution = resolved;
      boundInvocation = launchInvocation;
      resolvedCmd = nextContract.resolved ?? resolved.cmd;
      driverVersion = nextContract.version;
      reason = "";
      currentState = "ready";
      probed = true;
      return { ok: true };
    } catch (error) {
      try { if (nextShared && shared !== nextShared) await nextShared.close(); } catch { /* best-effort */ }
      try { if (nextLock && lock !== nextLock) nextLock.close(); } catch { /* best-effort */ }
      return abandon(`desktop preparation failed: ${error instanceof Error ? error.message : String(error)}`, "failed");
    }
  };

  const ensureReady = async (binding: DesktopBinding, signal: AbortSignal | undefined): Promise<{ ok: boolean; reason?: string }> => {
    if (ended || currentState === "closed") return { ok: false, reason: "desktop controller is closed" };
    const featureReason = featureDisabledReason();
    if (featureReason) return { ok: false, reason: featureReason };
    if (signal?.aborted) return { ok: false, reason: "desktop request cancelled" };
    if (currentState === "ready") {
      const ready = verifyReady();
      if (!ready.ok) { degradeDesktop(ready.reason); return { ok: false, reason: ready.reason }; }
      const eligible = binding.checkEligible();
      if (!eligible.ok) return { ok: false, reason: eligible.reason };
      return { ok: true };
    }
    let prep = preparation;
    if (!prep) {
      const abort = new AbortController();
      const entry: Preparation = {
        abort,
        waiters: 0,
        generation,
        promise: Promise.resolve({ ok: false, reason: "not started" }),
      };
      entry.promise = runPreparation(binding, abort.signal, entry.generation).finally(() => {
        if (preparation === entry) preparation = null;
      });
      preparation = entry;
      prep = entry;
    }
    prep.waiters++;
    let waiterActive = true;
    let resolveCancelled!: (result: { ok: boolean; reason?: string }) => void;
    const cancelled = new Promise<{ ok: boolean; reason?: string }>((resolveCancelledPromise) => {
      resolveCancelled = resolveCancelledPromise;
    });
    const releaseWaiter = () => {
      if (!waiterActive) return;
      waiterActive = false;
      prep!.waiters = Math.max(0, prep!.waiters - 1);
      if (prep!.waiters === 0 && preparation === prep && currentState === "preparing") prep!.abort.abort();
    };
    const onAbort = () => {
      releaseWaiter();
      resolveCancelled({ ok: false, reason: "desktop preparation cancelled" });
    };
    if (signal?.aborted) { releaseWaiter(); return { ok: false, reason: "desktop request cancelled" }; }
    signal?.addEventListener("abort", onAbort, { once: true });
    prep.abort.signal.addEventListener("abort", onAbort, { once: true });
    try {
      const result = await Promise.race([prep.promise, cancelled]);
      releaseWaiter();
      if (signal?.aborted) return { ok: false, reason: "desktop preparation cancelled" };
      if (ended) return { ok: false, reason: "desktop controller is closed" };
      const eligible = binding.checkEligible();
      if (!eligible.ok) return { ok: false, reason: eligible.reason };
      if (!result.ok) return result;
      const ready = verifyReady();
      if (!ready.ok) { degradeDesktop(ready.reason); return { ok: false, reason: ready.reason }; }
      return { ok: true };
    } finally {
      signal?.removeEventListener("abort", onAbort);
      prep.abort.signal.removeEventListener("abort", onAbort);
      releaseWaiter();
    }
  };

  const executeComputer = async (
    binding: DesktopBinding,
    rawArgs: Record<string, unknown>,
    signal: AbortSignal | undefined,
  ): Promise<string | { output: string; attachments?: { url: string; mime?: string }[] }> => {
    const actionRaw = String(rawArgs.action ?? "");
    const actionError = validateComputerAction(actionRaw);
    if (actionError) return jsonFailure(actionRaw, actionError);
    const action = actionRaw as Action;

    // Dangerous input rules run before any preparation, probe, dialog, or lock.
    if (action === "key") {
      const blocked = blockedKeyReason(String(rawArgs.keys ?? rawArgs.key ?? ""));
      if (blocked) return jsonFailure(action, blocked);
    }
    if (action === "type") {
      const blocked = blockedTypeReason(String(rawArgs.text ?? ""));
      if (blocked) return jsonFailure(action, blocked);
    }
    if (action === "set_value") {
      const blocked = blockedTypeReason(String(rawArgs.value ?? ""));
      if (blocked) return jsonFailure(action, blocked);
    }

    if (ended || currentState === "closed") return jsonFailure(action, "desktop controller is closed");
    const featureReason = featureDisabledReason();
    if (featureReason) return jsonFailure(action, featureReason);
    if (signal?.aborted) return jsonFailure(action, "desktop request cancelled");
    const eligibleBefore = binding.checkEligible();
    if (!eligibleBefore.ok) return jsonFailure(action, eligibleBefore.reason);

    const prepared = await ensureReady(binding, signal);
    if (!prepared.ok) return jsonFailure(action, prepared.reason ?? "desktop is not ready");
    const eligibleAfter = binding.checkEligible();
    if (!eligibleAfter.ok) return jsonFailure(action, eligibleAfter.reason);
    const readyNow = verifyReady();
    if (!readyNow.ok) { degradeDesktop(readyNow.reason); return jsonFailure(action, readyNow.reason); }

    const activeShared = shared!;
    const activeLock = lock!;
    const activeFallback = fallback!;
    const now = clock;
    const started = now();
    const deadline = started + 60_000;
    const ownerSessionId = binding.mainSessionId;
    const driverSessionID = binding.driverSessionId;
    let keys = sessionDriverKeys.get(ownerSessionId);
    if (!keys) { keys = new Set(); sessionDriverKeys.set(ownerSessionId, keys); }
    keys.add(driverSessionID);
    const ask = async (_request: { permission: string; metadata: Record<string, unknown> }) => {
      const eligible = binding.checkEligible();
      if (!eligible.ok) throw new Error(eligible.reason);
      const disabledNow = featureDisabledReason();
      if (disabledNow) throw new Error(disabledNow);
      if (ended || currentState !== "ready" || signal?.aborted) throw new Error("denied, expired, cancelled or session changed");
    };

    const computer = makeComputerTool({
      session: activeFallback,
      sessionFor: (id) => activeShared.owner(id),
      driverVersion: () => driverVersion,
      operation: async <T>(session: ComputerSession, action: Action, work: () => Promise<T>, valid: () => boolean, receipt: () => InputReceipt | undefined): Promise<T> => {
        if (ended || currentState !== "ready") throw new Error("desktop is not ready");
        const lease = activeLock.acquire();
        let safe = true;
        try {
          const eligible = binding.checkEligible();
          if (!eligible.ok) throw new Error(eligible.reason);
          const readyCheck = verifyReady();
          if (!readyCheck.ok) { degradeDesktop(readyCheck.reason); throw new Error(readyCheck.reason); }
          if (!reads.has(action) && action !== "focus_app" && action !== "launch_app") {
            if (epochs.get(session) !== lease.epoch) { session.invalidateTarget(); throw new Error("stale_target: desktop changed since capture; capture again"); }
            const target = session.sticky;
            if (!target?.pid || target.windowId === undefined) throw new Error("no captured window target");
            const windows = await session.call("list_windows", {}, 10000);
            const rows = (windows.structured as { windows?: Array<{ pid?: number; window_id?: number }> } | undefined)?.windows;
            if (windows.isError || !Array.isArray(rows) || !rows.some(row => row.pid === target.pid && row.window_id === target.windowId)) { session.invalidateTarget(); throw new Error("stale_target: window identity cannot be confirmed"); }
          }
          if (!valid()) throw new Error("request expired, cancelled or session changed before dispatch");
          const eligibleDispatch = binding.checkEligible();
          if (!eligibleDispatch.ok) throw new Error(eligibleDispatch.reason);
          const readyDispatch = verifyReady();
          if (!readyDispatch.ok) { degradeDesktop(readyDispatch.reason); throw new Error(readyDispatch.reason); }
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
    const toolCtx = {
      sessionID: driverSessionID,
      messageID: `${binding.kind}:${binding.driverSessionId}:${randomUUID().slice(0, 8)}`,
      abort: signal,
      ask,
      valid: () => {
        if (ended || currentState !== "ready" || signal?.aborted || now() > deadline) return false;
        if (featureDisabledReason()) return false;
        if (!binding.checkEligible().ok) return false;
        return true;
      },
      computerGate: true,
    };
    return await computer.execute(rawArgs, toolCtx as never);
  };

  const makeBindingTools = (binding: DesktopBinding): DesktopToolSet => {
    const parameters = Type.Object(computerToolArgs());
    const statusTool = {
      name: "computer_status",
      label: "Computer status",
      description: STATUS_TOOL_DESCRIPTION,
      parameters: Type.Object({}),
      execute: async (_id: string, _args: Record<string, unknown>, _signal: AbortSignal | undefined, _update: unknown, ctx: unknown) => {
        let sid = binding.mainSessionId;
        try {
          const candidate = (ctx as ExtensionToolContext | undefined)?.sessionManager?.getSessionId?.();
          if (binding.kind === "main" && typeof candidate === "string" && candidate) sid = candidate;
        } catch { /* status remains read-only */ }
        return output(await statusPayload(sid));
      },
    };
    const computerTool = {
      name: "computer",
      label: "Computer",
      description: COMPUTER_TOOL_DESCRIPTION,
      parameters,
      execute: async (_id: string, params: Record<string, unknown>, signal: AbortSignal | undefined, _update: unknown, _ctx: unknown) => {
        return output(await executeComputer(binding, params ?? {}, signal ?? undefined));
      },
    };
    return { computer_status: statusTool, computer: computerTool };
  };

  const mainBindingFor = (ctx: ExtensionToolContext, signal: AbortSignal | undefined): DesktopBinding => {
    const sessionId = (() => { try { return ctx.sessionManager.getSessionId(); } catch { return ""; } })();
    const binding: DesktopBinding = {
      kind: "main",
      mainSessionId: sessionId,
      driverSessionId: sessionId,
      root: typeof ctx.cwd === "string" ? ctx.cwd : undefined,
      checkEligible: () => {
        try {
          if (ended || currentState === "closed") return { ok: false, reason: "desktop controller is closed" };
          const featureReason = featureDisabledReason();
          if (featureReason) return { ok: false, reason: featureReason };
          if (signal?.aborted) return { ok: false, reason: "desktop request cancelled" };
          if (!sessionId || !ctx.cwd || !ctx.cwd.trim()) return { ok: false, reason: "desktop requires a valid project and session identity" };
          let liveSessionId = "";
          try { liveSessionId = ctx.sessionManager.getSessionId(); } catch { /* fail closed below */ }
          if (liveSessionId !== sessionId) return { ok: false, reason: "desktop session changed" };
          const mode = options.getSessionMode?.(sessionId);
          if (mode === "plan" || mode === "corrupt") return { ok: false, reason: `desktop is not allowed while the session mode is ${mode}` };
          return { ok: true };
        } catch {
          return { ok: false, reason: "desktop eligibility could not be verified" };
        }
      },
      confirm: async (request) => {
        const eligible = binding.checkEligible();
        if (!eligible.ok) return false;
        if (ctx.hasUI !== true || typeof ctx.ui?.confirm !== "function") return false;
        try {
          const pending = ctx.ui.confirm(request.title, request.detail, { timeout: request.timeoutMs, signal: request.signal });
          const approved = await raceWithCancel(Promise.resolve(pending), request.signal, request.timeoutMs, false);
          if (!approved || request.signal?.aborted || ended || currentState === "closed") return false;
          return binding.checkEligible().ok;
        } catch {
          return false;
        }
      },
    };
    return binding;
  };

  pi.on("resources_discover", async () => ({ skillPaths: [skillPath()] }));
  pi.registerTool({
    name: "computer_status",
    label: "Computer status",
    description: STATUS_TOOL_DESCRIPTION,
    parameters: Type.Object({}),
    execute: async (_id, _args, _signal, _update, ctx) => {
      let sid: string | undefined;
      try { sid = ctx.sessionManager.getSessionId(); } catch { sid = undefined; }
      return output(await statusPayload(sid));
    },
  });
  if (!serverDisabled) {
    pi.registerTool({
      name: "computer",
      label: "Computer",
      description: COMPUTER_TOOL_DESCRIPTION,
      parameters: Type.Object(computerToolArgs()),
      execute: async (_id, args, signal, _update, ctx: ExtensionToolContext) => {
        const effectiveSignal = signal ?? (() => { try { return ctx.signal; } catch { return undefined; } })();
        const binding = mainBindingFor(ctx, effectiveSignal);
        return output(await executeComputer(binding, args as Record<string, unknown>, effectiveSignal));
      },
    });
  }

  const shutdown = async () => {
    if (ended && currentState === "closed") return;
    ended = true;
    generation++;
    if (preparation) {
      preparation.abort.abort();
      try { await Promise.race([preparation.promise, new Promise<void>((r) => { const t = setTimeout(r, 2_000); t.unref?.(); }) ]); } catch { /* ignore */ }
      preparation = null;
    }
    try { await closeResources(); } catch { /* best-effort */ }
    try { await Promise.allSettled([...pendingResourceCloses]); } catch { /* best-effort */ }
    currentState = "closed";
    reason = "desktop controller closed";
  };

  pi.on("session_shutdown", async () => { await shutdown(); });
  pi.on("session_before_switch", async (_event, ctx) => {
    generation++;
    if (preparation) { preparation.abort.abort(); preparation = null; }
    if (currentState === "preparing") { currentState = "idle"; reason = "desktop preparation cancelled by session change; not probed"; }
    let sid: string | undefined;
    try { sid = ctx.sessionManager.getSessionId(); } catch { sid = undefined; }
    if (sid) {
      const keys = sessionDriverKeys.get(sid);
      if (keys) {
        for (const key of keys) {
          try { shared?.manager.handleDeleted({ sessionID: key, seq: 0 }); } catch { /* best-effort */ }
        }
        keys.clear();
      }
      try { shared?.manager.handleDeleted({ sessionID: sid, seq: 0 }); } catch { /* best-effort */ }
    }
  });

  const releaseDriverSession = (driverSessionId: string) => {
    if (!driverSessionId) return;
    for (const keys of sessionDriverKeys.values()) keys.delete(driverSessionId);
    try { shared?.manager.handleDeleted({ sessionID: driverSessionId, seq: 0 }); } catch { /* best-effort */ }
  };

  return {
    state: () => currentState,
    status: (_sessionId?: string) => {
      const featureReason = featureDisabledReason();
      return {
        state: serverDisabled ? "disabled" : currentState,
        enabled: currentState === "ready" && !featureReason,
        settingEnabled: settingEnabled(),
        reason: featureReason ?? reason,
        resolved: resolvedCmd,
        version: driverVersion,
        probed,
      };
    },
    shutdown,
    createToolsForBinding: makeBindingTools,
    releaseDriverSession,
  };
}
