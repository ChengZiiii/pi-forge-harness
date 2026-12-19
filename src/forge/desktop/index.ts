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
import { resolveProjectTrust } from "../../project-trust.js";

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

export type DesktopGrantScope = "all" | "read" | "background-input";

export interface DesktopAuditEntry {
  at: number;
  requester: string;
  action: string;
  permission: string;
  source: "session-grant" | "single-confirmation" | "user-command";
  outcome: "allowed" | "denied" | "blocked" | "revoked";
  scope?: DesktopGrantScope;
  reason?: string;
}

export interface DesktopAuthorizationView {
  scope: DesktopGrantScope | "none";
  appliesTo: string;
  duration: string;
  commands: { allow: string; limitRead: string; limitBackground: string; revoke: string };
  confirmedByUserDialog: boolean;
  audit: DesktopAuditEntry[];
}

export interface DesktopBinding {
  kind: "main" | "worker";
  mainSessionId: string;
  /** Per runtime session/attempt identity used for the driver's isolated ComputerSession. */
  driverSessionId: string;
  /** Trusted project root bound to the session (used for session authorization matching). */
  root?: string;
  /** Safe human label for confirmations (worker role/id; absent for main). */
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
  status(sessionId?: string): { state: DesktopState; enabled: boolean; reason: string; resolved: string | null; version: string | null; probed: boolean; authorization: DesktopAuthorizationView };
  authorizationFor(sessionId?: string): DesktopAuthorizationView;
  /** Apply a user-confirmed session authorization change; scope null revokes. */
  applySessionGrant(sessionId: string, scope: DesktopGrantScope | null, root?: string): DesktopAuthorizationView;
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
 * lock, or approval runs at registration or status time.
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

  // Session-scoped authorization lives only in memory. It is keyed by the
  // owning main session id, checked live by that session and its Workers, and
  // invalidated by any scope change (revision) or session switch/shutdown.
  type SessionGrant = { scope: DesktopGrantScope; root: string; generation: number; revision: number; issuedAt: number };
  const grants = new Map<string, SessionGrant>();
  let grantRevision = 0;
  const auditLog: DesktopAuditEntry[] = [];
  const recordAudit = (entry: Omit<DesktopAuditEntry, "at">) => {
    try {
      auditLog.push({ at: clock(), ...entry });
      if (auditLog.length > 50) auditLog.splice(0, auditLog.length - 50);
    } catch { /* audit is best-effort and bounded */ }
  };
  const permissionCovered = (permission: string, scope: DesktopGrantScope): boolean => {
    if (permission === "computer:read") return scope === "all" || scope === "read";
    if (permission === "computer") return scope === "all" || scope === "background-input";
    if (permission === "computer:foreground") return scope === "all";
    return false;
  };
  const activeGrant = (sessionId: string | undefined): SessionGrant | undefined => {
    if (!sessionId) return undefined;
    const grant = grants.get(sessionId);
    if (!grant) return undefined;
    if (ended || currentState === "closed" || grant.generation !== generation) return undefined;
    return grant;
  };
  const grantForPermission = (binding: DesktopBinding, permission: string): { scope: DesktopGrantScope; revision: number } | undefined => {
    const grant = activeGrant(binding.mainSessionId);
    if (!grant) return undefined;
    if (!permissionCovered(permission, grant.scope)) return undefined;
    const bindingRoot = normalizeRoot(binding.root);
    if (grant.root && (bindingRoot ? bindingRoot !== grant.root : true)) return undefined;
    return { scope: grant.scope, revision: grant.revision };
  };
  const clearGrants = () => {
    grantRevision++;
    grants.clear();
  };
  const authorizationFor = (sessionId: string | undefined): DesktopAuthorizationView => {
    const grant = activeGrant(sessionId);
    return {
      scope: grant?.scope ?? "none",
      appliesTo: "this main session and its eligible Workers",
      duration: "in memory until /forge computer-use revoke, session stop/switch/new, restart, or project trust loss",
      commands: {
        allow: "/forge computer-use allow",
        limitRead: "/forge computer-use limit | /forge computer-use limit read",
        limitBackground: "/forge computer-use limit background",
        revoke: "/forge computer-use revoke",
      },
      confirmedByUserDialog: true,
      audit: auditLog.slice(-20),
    };
  };
  const applySessionGrant = (sessionId: string, scope: DesktopGrantScope | null, root?: string): DesktopAuthorizationView => {
    if (typeof sessionId !== "string" || !sessionId.trim()) throw new Error("desktop authorization requires a valid session");
    if (ended || currentState === "closed") throw new Error("desktop controller is closed");
    if (serverDisabled || currentState === "disabled") throw new Error("desktop disabled by PI_FORGE_DESKTOP_ENABLED=0");
    if (scope !== null && scope !== "all" && scope !== "read" && scope !== "background-input") {
      throw new Error("unknown desktop authorization scope");
    }
    grantRevision++;
    if (scope === null) {
      grants.delete(sessionId);
      recordAudit({ requester: "main session", action: "session-authorization", permission: "all", source: "user-command", outcome: "revoked", reason: "revoke command confirmed by user" });
      return authorizationFor(sessionId);
    }
    const normalizedRoot = normalizeRoot(root);
    if (!normalizedRoot) throw new Error("desktop authorization requires a trusted project root");
    grants.set(sessionId, { scope, root: normalizedRoot, generation, revision: grantRevision, issuedAt: clock() });
    recordAudit({
      requester: "main session",
      action: "session-authorization",
      permission: scope === "all" ? "computer:read,computer,computer:foreground" : scope === "read" ? "computer:read" : "computer",
      source: "user-command",
      outcome: "allowed",
      scope,
      reason: "grant command confirmed by user",
    });
    return authorizationFor(sessionId);
  };
  const clearGrantOnTrustLoss = (binding: DesktopBinding, reasonText: string) => {
    if (!/trusted project/i.test(reasonText)) return;
    if (grants.delete(binding.mainSessionId)) grantRevision++;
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
    if (state === "idle") return "No enable command is needed. Load the computer-use skill and call computer when a real desktop task needs it; preparation happens on demand.";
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
    if (currentState === "ready" && shared) {
      try { health = await shared.health(); }
      catch { health = { degraded: "health_report unavailable — manifest contract state shown instead" }; }
    }
    return JSON.stringify({
      ready: currentState === "ready" && contract?.ready === true && lock !== null,
      state: currentState,
      enabled: currentState === "ready",
      probed,
      driver: resolvedCmd,
      version: driverVersion,
      contract: { min: "0.28.0", testedAgainst: "0.28.2" },
      session: sessionId ?? "per Pi session",
      authorization: authorizationFor(sessionId),
      ...(currentState === "ready" ? {} : { problem: reason, remediation: remediationFor(currentState) }),
      ...(health ? { health } : {}),
      ...(currentState === "ready"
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
        const approved = await requester.confirm({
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
    if (serverDisabled || currentState === "disabled") return { ok: false, reason: "desktop disabled by PI_FORGE_DESKTOP_ENABLED=0; not probed" };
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
    if (serverDisabled || currentState === "disabled") return jsonFailure(action, "desktop disabled by PI_FORGE_DESKTOP_ENABLED=0; not probed");
    if (signal?.aborted) return jsonFailure(action, "desktop request cancelled");
    const eligibleBefore = binding.checkEligible();
    if (!eligibleBefore.ok) {
      clearGrantOnTrustLoss(binding, eligibleBefore.reason);
      recordAudit({ requester: binding.kind === "worker" ? `worker:${binding.label ?? "worker"}` : "main session", action, permission: "computer", source: "session-grant", outcome: "blocked", reason: "eligibility rejected" });
      return jsonFailure(action, eligibleBefore.reason);
    }

    // Any authorization change invalidates requests that were pending/queued.
    const requestGrantRevision = grantRevision;
    const prepared = await ensureReady(binding, signal);
    if (!prepared.ok) return jsonFailure(action, prepared.reason ?? "desktop is not ready");
    if (grantRevision !== requestGrantRevision) return jsonFailure(action, "desktop session authorization changed while this request was pending; request it again");
    const eligibleAfter = binding.checkEligible();
    if (!eligibleAfter.ok) {
      clearGrantOnTrustLoss(binding, eligibleAfter.reason);
      return jsonFailure(action, eligibleAfter.reason);
    }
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
    const requesterLabel = binding.kind === "worker" ? `worker:${binding.label ?? "worker"}` : "main session";
    const waived: Array<{ permission: string; scope: DesktopGrantScope; revision: number }> = [];

    const safePreview = (value: unknown): string => {
      const text = typeof value === "string" ? value : JSON.stringify(value ?? "");
      const clipped = text.length > 80 ? `${text.slice(0, 80)}…` : text;
      return /(pass(word)?|secret|token|api[_-]?key|credential)/i.test(clipped) ? "[redacted sensitive text]" : clipped;
    };

    const ask = async (request: { permission: string; metadata: Record<string, unknown> }) => {
      const eligible = binding.checkEligible();
      if (!eligible.ok) {
        clearGrantOnTrustLoss(binding, eligible.reason);
        throw new Error(eligible.reason);
      }
      if (ended || currentState !== "ready" || signal?.aborted) throw new Error("denied, expired, cancelled or session changed");
      if (grantRevision !== requestGrantRevision) {
        recordAudit({ requester: requesterLabel, action: String(request.metadata.action), permission: request.permission, source: "session-grant", outcome: "blocked", reason: "authorization changed while pending" });
        throw new Error("desktop session authorization changed while this request was pending");
      }
      const covered = grantForPermission(binding, request.permission);
      if (covered) {
        waived.push({ permission: request.permission, scope: covered.scope, revision: covered.revision });
        recordAudit({ requester: requesterLabel, action: String(request.metadata.action), permission: request.permission, source: "session-grant", outcome: "allowed", scope: covered.scope });
        return;
      }
      const target = typeof rawArgs.window_id === "number" || typeof rawArgs.pid === "number" || typeof rawArgs.app === "string"
        ? `app=${String(rawArgs.app ?? "captured target")} pid=${String(rawArgs.pid ?? "captured")} window=${String(rawArgs.window_id ?? "captured")}`
        : "current captured target (see recent capture)";
      const detail = [
        `Requester: ${binding.label ?? "main session"}`,
        `Action: ${String(request.metadata.action)}`,
        `Permission: ${request.permission}`,
        `Target: ${target}`,
        rawArgs.element_index !== undefined ? `Element: ${String(rawArgs.element_index)}` : "",
        rawArgs.x !== undefined || rawArgs.y !== undefined ? `Coordinates: (${String(rawArgs.x ?? "")}, ${String(rawArgs.y ?? "")})` : "",
        rawArgs.keys !== undefined || rawArgs.key !== undefined ? `Keys: ${safePreview(rawArgs.keys ?? rawArgs.key)}` : "",
        rawArgs.text !== undefined ? `Text preview: ${safePreview(rawArgs.text)}` : "",
        rawArgs.value !== undefined ? `Value preview: ${safePreview(rawArgs.value)}` : "",
        `Foreground: ${rawArgs.raise === true || rawArgs.delivery_mode === "foreground" || (rawArgs.action === "launch_app" && rawArgs.start_minimized === false) ? "yes (brings app to front)" : "no"}`,
        "Scope: this single action only; expires after 60 seconds or on cancel/session change.",
      ].filter(Boolean).join("\n");
      const title = binding.kind === "worker"
        ? `Desktop permission (${binding.label ?? "worker"}): ${request.permission}`
        : `Desktop permission: ${request.permission}`;
      let approved = false;
      try {
        approved = await binding.confirm({ kind: "permission", permission: request.permission, title, detail, timeoutMs: 60_000, signal });
      } catch {
        approved = false;
      }
      const after = binding.checkEligible();
      if (!after.ok) clearGrantOnTrustLoss(binding, after.reason);
      const grantUnchanged = grantRevision === requestGrantRevision;
      if (!approved || signal?.aborted || ended || currentState !== "ready" || now() - started > 60_000 || !after.ok || !grantUnchanged) {
        recordAudit({
          requester: requesterLabel, action: String(request.metadata.action), permission: request.permission,
          source: "single-confirmation", outcome: approved && after.ok && !grantUnchanged ? "blocked" : "denied",
          reason: !grantUnchanged ? "authorization changed while confirmation was pending" : !after.ok ? "eligibility lost" : approved ? "expired or cancelled" : "denied by user",
        });
        throw new Error(after.ok ? (grantUnchanged ? "denied, expired, cancelled or session changed" : "desktop session authorization changed while this request was pending") : after.reason);
      }
      recordAudit({ requester: requesterLabel, action: String(request.metadata.action), permission: request.permission, source: "single-confirmation", outcome: "allowed" });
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
          if (!valid()) throw new Error("approval expired, cancelled or session changed before dispatch");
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
        if (!binding.checkEligible().ok) return false;
        if (grantRevision !== requestGrantRevision) return false;
        // Every permission waived by the session grant must still be covered
        // by the same live grant snapshot; narrowing or revoking invalidates
        // requests that have not been dispatched yet.
        for (const item of waived) {
          const live = grantForPermission(binding, item.permission);
          if (!live || live.revision !== item.revision) return false;
        }
        return true;
      },
      computerGate: true,
    };
    const outcome = await computer.execute(rawArgs, toolCtx as never);
    if (waived.length === 0) return outcome;
    const scopes = [...new Set(waived.map(item => item.scope))].join(",");
    const note = `Desktop authorization: session grant (${scopes}) waived ${waived.map(item => item.permission).join(", ")} without dialogs`;
    if (typeof outcome === "string") return `${outcome}\n${note}`;
    if (outcome && typeof outcome === "object" && typeof (outcome as { output?: unknown }).output === "string") {
      return { ...outcome, output: `${(outcome as { output: string }).output}\n${note}` };
    }
    return outcome;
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
          if (serverDisabled || currentState === "disabled") return { ok: false, reason: "desktop disabled by PI_FORGE_DESKTOP_ENABLED=0; not probed" };
          if (signal?.aborted) return { ok: false, reason: "desktop request cancelled" };
          if (!sessionId || !ctx.cwd || !ctx.cwd.trim()) return { ok: false, reason: "desktop requires a valid project and session identity" };
          let liveSessionId = "";
          try { liveSessionId = ctx.sessionManager.getSessionId(); } catch { /* fail closed below */ }
          if (liveSessionId !== sessionId) return { ok: false, reason: "desktop session changed" };
          if (ctx.hasUI !== true || typeof ctx.ui?.confirm !== "function") return { ok: false, reason: "desktop requires trusted interactive UI" };
          if (!resolveProjectTrust(ctx)) return { ok: false, reason: "desktop can only be used in a trusted project" };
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
    clearGrants();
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
    clearGrants();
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
    status: (sessionId?: string) => ({
      state: currentState, enabled: currentState === "ready", reason, resolved: resolvedCmd, version: driverVersion, probed,
      authorization: authorizationFor(sessionId),
    }),
    authorizationFor,
    applySessionGrant,
    shutdown,
    createToolsForBinding: makeBindingTools,
    releaseDriverSession,
  };
}
