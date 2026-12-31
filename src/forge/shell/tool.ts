import { StringDecoder } from "node:string_decoder";
import { Type } from "@sinclair/typebox";
import { SettingsManager, createBashToolDefinition, type ExtensionAPI, type ExtensionContext, type ToolDefinition, type ToolInfo, type AgentToolResult, type BashToolDetails } from "@earendil-works/pi-coding-agent";
import { t } from "../../i18n.js";
import { currentTrust } from "../../current-trust.js";
import { evaluatePermissionGate, permissionOwnerFromContext, resolveOwnerPermission, type PermissionOwner } from "../permission-gate.js";
import { permissionEpoch } from "../permission-mode.js";
import { forgeSearchEnabled } from "../tools/index.js";
import { accelerateSearch } from "./accelerate.js";
import { adoptBackground, requestBackground, type BackgroundTaskStatus, type BackgroundTaskView } from "./background.js";
import { launchShell, type ShellOutcome } from "./execution.js";
import { shellPolicy } from "./policy.js";
import { startProgress } from "./progress.js";
import { WINDOWS_BASH_SERIAL_ENV } from "./win-serial.js";

// Filesystem checks may stall before a shell exists (remote volumes). The
// planner cannot launch a command; only its on-time result is ever consumed.
async function plan(command: string, dir: string, signal: AbortSignal) {
  signal.throwIfAborted();
  let abort!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try { return await Promise.race([accelerateSearch(command, dir, signal), stopped]); }
  finally { signal.removeEventListener("abort", abort); }
}

/** Shell settings read per execute so a reloaded session never runs on a stale snapshot. */
export interface ShellSettingsBox {
  getShellPath(): string | undefined;
  getShellCommandPrefix(): string | undefined;
}

/** Read-only owner identity reported in the result details. */
export interface BashOwnerInfo {
  registrar: "forge" | "other";
  ownerSource?: string;
  ownerPath?: string;
}

/**
 * Structured root-lifecycle settlement evidence for a Forge-owned foreground
 * bounded Bash call. It records the observed root command exit (exit 0 or
 * non-zero) and never claims command success or whole-tree writer quiescence;
 * `treeProof` truthfully remains "none" for arbitrary Bash. Emitted only
 * through the internal manager sink, never from tool result text, public
 * extension RPCs or model-controlled fields.
 */
export interface TrustedForegroundBashSettlement {
  attemptId: string;
  toolCallId: string;
  owner: "forge";
  foreground: true;
  bounded: true;
  terminal: "settled";
  unknown: false;
  degraded: boolean;
  treeReclaimed: boolean;
  treeProof: "enforced-boundary" | "none";
  rootExitObserved: boolean;
  stopRequested?: boolean;
  exitCode: number;
  toolError: boolean;
}

/** Lifecycle event for an explicit or timeout-promoted background Bash task. */
export interface TrustedBackgroundTaskEvent {
  phase: "started" | "settled";
  toolCallId: string;
  taskId: string;
  status: BackgroundTaskStatus;
  exitCode?: number | null;
  reason?: string;
  stopRequested?: boolean;
  rootExitObserved?: boolean;
}

/** Internal per-attempt binding routing trusted Bash lifecycle evidence to the Worker manager. */
export interface TrustedBashBinding {
  attemptId: string;
  onSettlement(evidence: TrustedForegroundBashSettlement): void;
  onBackgroundTask?(event: TrustedBackgroundTaskEvent): void;
}

interface BashOwner {
  parent?: ExtensionContext;
  worker?: string;
  ownerSignal?: AbortSignal;
  remainingMs?: () => number;
  shellPath?: string;
  commandPrefix?: string;
  shellSettings?: ShellSettingsBox;
  mainSettings?: (ctx: ExtensionContext) => ShellSettingsBox;
  permissionOwner?: PermissionOwner;
  ownerInfo?: BashOwnerInfo;
  /** Apply Pi Web's project-command environment cleanup to this execution. */
  webProjectEnv?: boolean;
  /** Internal sink from the Worker manager; absent for main-session Bash. */
  trustedBash?: TrustedBashBinding;
}

// Budget classification is deliberately broader than permission to leave a
// command running. Admit only complete, literal invocations; no shell parsing,
// extra arguments, prefixes or newline trimming at this boundary.
const backgroundCommands = new Set([
  "npm run build", "npm run test", "npm test",
  ...["pnpm", "yarn", "bun"].flatMap(tool => ["build", "test", "run build", "run test"].map(action => `${tool} ${action}`)),
  ...["cargo", "dotnet", "go"].flatMap(tool => [`${tool} build`, `${tool} test`]),
  "mvn test", "gradle build", "gradle test", "make build", "make test",
]);
function assertBackgroundCommand(command: string) {
  const normalized = command.replace(/[ \t]+/g, " ").replace(/^ | $/g, "");
  if (!backgroundCommands.has(normalized)) {
    throw new Error("Only a single explicit build/test command such as npm run build or npm test may request background execution.");
  }
}

const parameters = Type.Object({
    command: Type.String({ description: "Shell command to execute" }),
    timeout: Type.Optional(Type.Number({ description: "Positive seconds. Search: 30 (max 60); other: 120 (max 600); build/test: 600 (max 3600)." })),
    run_in_background: Type.Optional(Type.Boolean({ description: "Request a background build/test. Requires explicit user approval unless the current full YOLO permission mode auto-approves it." })),
});

export function boundedBash(cwd: string, owner: BashOwner = {}): ToolDefinition<typeof parameters, BashToolDetails | undefined> {
  const native = createBashToolDefinition(cwd);
  return {
    ...native, parameters, defaultActive: false,
    description: `${native.description} Commands have a finite budget. Narrow searches by directory or file type. Never retry a timeout unchanged.`,
    outputSchema: { anyOf: [native.outputSchema!, Type.Object({ status: Type.Literal("started"), receipt: Type.String() }),
      Type.Object({ status: Type.String(), exit_code: Type.Null(), output: Type.String() })] },
    async execute(id, input, signal, update, ctx): Promise<AgentToolResult<BashToolDetails & { shell?: object } | undefined>> {
      const { parent: workerParent, worker, ownerSignal } = owner;
      const parent = workerParent ?? ctx;
      const started = performance.now();
      // Background task views compute elapsed from wall clock; performance.now()
      // is only meaningful for monotonic deadlines within this process.
      const startedWallClock = Date.now();
      const permission = owner.permissionOwner ?? permissionOwnerFromContext(parent);
      const trusted = () => permission.isProjectTrusted?.() ?? permission.projectTrusted ?? false;
      const epoch = (trust: boolean) => permission.sessionId
        ? permissionEpoch(permission.sessionId, permission.project, trust) : undefined;
      let launchTrust = trusted();
      let launchEpoch = epoch(launchTrust);
      const readSettings = () => {
        // Access the Worker getter again: it reconciles the SettingsManager with
        // the root owner's live trust, not the Worker worktree's verdict.
        const box = owner.mainSettings?.(ctx) ?? owner.shellSettings;
        return {
          shellPath: box ? box.getShellPath() : owner.shellPath,
          commandPrefix: box ? box.getShellCommandPrefix() : owner.commandPrefix,
        };
      };
      let { shellPath, commandPrefix } = readSettings();
      const authorizedSettings = (handoff = false) => {
        signal?.throwIfAborted();
        ownerSignal?.throwIfAborted();
        const liveTrust = trusted();
        const liveEpoch = epoch(liveTrust);
        // Only a fresh foreground launch can downgrade to non-project settings.
        // An approval or running handle cannot be rebound to a different epoch.
        const downgrade = !handoff && !input.run_in_background && launchTrust && !liveTrust;
        if ((!downgrade && liveEpoch !== launchEpoch) || (ctx.tools && !ctx.tools.some(tool => tool.name === "bash")) ||
            (workerParent && (owner.parent !== workerParent || owner.worker !== worker || owner.ownerSignal !== ownerSignal))) {
          throw new Error("Bash permission revoked");
        }
        const gate = evaluatePermissionGate({
          resolved: resolveOwnerPermission(permission), call: { toolName: "bash", input },
          provenance: "forge", surface: workerParent ? "worker" : "main",
        });
        if (gate.block) throw new Error(gate.reason);
        launchTrust = liveTrust;
        launchEpoch = liveEpoch;
        return readSettings();
      };
      if (input.run_in_background !== undefined && typeof input.run_in_background !== "boolean") throw new Error("Invalid run_in_background");
      const remainingMs = owner.remainingMs?.();
      if (remainingMs !== undefined && !(remainingMs > 0)) throw new Error("Worker Bash budget exhausted");
      const policy = shellPolicy(input.command, input.timeout, remainingMs);
      const { kind, seconds } = policy;
      const deadline = started + seconds * 1000;
      const clamp = policy.clamped ? ` Requested ${input.timeout === undefined ? "default" : `${input.timeout}s`}; effective limit ${seconds}s.` : "";
      if (input.run_in_background) assertBackgroundCommand(input.command);
      if (input.run_in_background && workerParent && !worker) throw new Error("Background Worker identity unavailable");
      const progress = input.run_in_background ? undefined : startProgress(parent, { id, kind, seconds, worker, scope: "." });
      let receipt: string | undefined;
      let outcome: ShellOutcome | undefined;
      let handoffFailure: string | undefined;
      let backend = "shell";
      const emitBackgroundTask = (event: TrustedBackgroundTaskEvent) => {
        if (!workerParent || !owner.trustedBash?.onBackgroundTask) return;
        try { owner.trustedBash.onBackgroundTask(event); } catch { /* observation only */ }
      };
      const tool = createBashToolDefinition(cwd, {
        // Keep the raw command until the launch fence: Pi's prefix formatting
        // must be applied once, using the same verdict as the executable.
        operations: {
          async exec(command, dir, { env = process.env, onData }) {
            const prefixed = (prefix?: string) => prefix ? `${prefix}\n${command}` : command;
            // Pi Web's project-command Bash strips the web host's runtime
            // variables from agent commands. Forge owns execution after
            // takeover, so it must preserve that cleanup rather than leak the
            // host environment; native/TUI shells keep their environment as-is.
            const commandEnv = owner.webProjectEnv ? sanitizeWebProjectEnvironment(env) : env;
            if (input.run_in_background) {
              assertBackgroundCommand(prefixed(commandPrefix));
              let backgroundTaskId = "";
              receipt = await requestBackground(parent, {
                id, command, cwd: dir, seconds, worker, signal, ownerSignal, env: commandEnv,
                onSettled: view => emitBackgroundTask({
                  phase: "settled",
                  toolCallId: id,
                  taskId: view.id,
                  status: view.status,
                  ...(view.exitCode !== undefined ? { exitCode: view.exitCode } : {}),
                  ...(view.reason !== undefined ? { reason: view.reason } : {}),
                  ...(view.stopRequested ? { stopRequested: true } : {}),
                  ...(view.rootExitObserved ? { rootExitObserved: true } : {}),
                }),
                launch: async (stop, output, beforeSpawn, verifiedSpawnCwd) => {
                  signal?.throwIfAborted();
                  ownerSignal?.throwIfAborted();
                  if (ctx.tools && !ctx.tools.some(tool => tool.name === "bash")) throw new Error("Bash permission revoked");
                  const remaining = Math.min(seconds * 1000, owner.remainingMs?.() ?? Infinity);
                  const decoder = new StringDecoder();
                  const startup = new AbortController();
                  const cancel = () => startup.abort();
                  signal?.addEventListener("abort", cancel, { once: true });
                  try {
                    const handle = await launchShell({
                      command, cwd: dir, env: commandEnv, signal: AbortSignal.any([stop, startup.signal]), shellPath, requireTree: true,
                      deadline: performance.now() + remaining, onData: data => output(decoder.write(data)),
                      verifiedSpawnCwd,
                      beforeSpawn: () => {
                        beforeSpawn();
                        const live = authorizedSettings();
                        assertBackgroundCommand(prefixed(live.commandPrefix));
                        return { command, shellPath: live.shellPath };
                      },
                    });
                    if (startup.signal.aborted || stop.aborted) {
                      await handle.done;
                      throw new Error("Background launch cancelled");
                    }
                    return { done: handle.done.then(result => { const last = decoder.end(); if (last) output(last); return result; }) };
                  } finally { signal?.removeEventListener("abort", cancel); }
                },
              });
              backgroundTaskId = receipt;
              emitBackgroundTask({ phase: "started", toolCallId: id, taskId: backgroundTaskId, status: "running" });
              return { exitCode: 0 };
            }
            const combined = signal && ownerSignal
              ? AbortSignal.any([signal, ownerSignal])
              : signal ?? ownerSignal ?? new AbortController().signal;
            // Output routing for both the foreground accumulator and a possible
            // deadline promotion. Early chunks are bounded and replayed once the
            // running process is adopted as a background task.
            const decoder = new StringDecoder();
            let outputMode: "foreground" | "background" = "foreground";
            const earlyChunks: string[] = [];
            let earlyChars = 0;
            let backgroundOutput: ((chunk: string) => void) | undefined;
            const emitBackgroundOutput = (text: string) => {
              if (!text) return;
              if (backgroundOutput) {
                try { backgroundOutput(text); } catch { /* output tail is best-effort */ }
              } else {
                earlyChunks.push(text);
                earlyChars += text.length;
                while (earlyChars > 65536 && earlyChunks.length > 1) {
                  earlyChars -= earlyChunks.shift()!.length;
                }
              }
            };
            const attachBackgroundOutput = (output: (chunk: string) => void) => {
              backgroundOutput = output;
              const replay = earlyChunks.splice(0).join("");
              earlyChars = 0;
              if (replay) {
                try { output(replay); } catch { /* output tail is best-effort */ }
              }
            };
            const forwardOutput = (data: Buffer) => {
              if (outputMode === "foreground") {
                progress?.output();
                onData(data);
              }
              emitBackgroundOutput(decoder.write(data));
            };
            try {
              let effective = command;
              if (kind === "search" && forgeSearchEnabled() && !commandPrefix && !shellPath) {
                // Planning may stall on remote filesystems; bound it by the same
                // effective deadline without launching anything on timeout.
                let abortPlan!: () => void;
                const planStopped = new AbortController();
                const timer = setTimeout(() => {
                  abortPlan = () => planStopped.abort(new Error("Search planning exceeded shell budget"));
                  abortPlan();
                }, Math.max(0, deadline - performance.now()));
                try {
                  effective = await plan(command, dir, AbortSignal.any([combined, planStopped.signal]));
                } catch (error) {
                  if (!planStopped.signal.aborted) throw error;
                  outcome = { exitCode: null, reason: "timeout", treeReclaimed: false, treeProof: "none" };
                  return { exitCode: 0 };
                } finally {
                  clearTimeout(timer);
                }
              }
              if (effective !== command) backend = "accelerated";
              const handle = await launchShell({
                command: effective, cwd: dir, env: commandEnv, shellPath, requireTree: !!owner.parent,
                signal: combined, deadline, onData: forwardOutput, stopOnDeadline: false,
                beforeSpawn: () => {
                  ({ shellPath, commandPrefix } = authorizedSettings());
                  if (shellPath || commandPrefix) {
                    backend = "shell";
                    effective = prefixed(commandPrefix);
                  }
                  return { command: effective, shellPath };
                },
              });
              const doneOutcome = handle.done.then(result => {
                const last = decoder.end();
                if (last) {
                  if (outputMode === "foreground") {
                    progress?.output();
                    onData(Buffer.from(last, "utf8"));
                  }
                  emitBackgroundOutput(last);
                }
                return result;
              });
              if (handle.foregroundDeadline) {
                const winner = await Promise.race([
                  doneOutcome.then(result => ({ kind: "done" as const, result })),
                  handle.foregroundDeadline.then(() => ({ kind: "deadline" as const })),
                ]);
                if (winner.kind === "deadline") {
                  try {
                    // Adoption cannot swap an already-running executable. Stop
                    // rather than extend a command whose settings were revoked.
                    const live = authorizedSettings(true);
                    if (live.shellPath !== shellPath || live.commandPrefix !== commandPrefix) {
                      throw new Error("Shell settings changed before background handoff");
                    }
                    const taskId = await adoptBackground(parent, {
                      id,
                      command: effective,
                      cwd: dir,
                      seconds,
                      ...(worker ? { worker } : {}),
                      ...(ownerSignal ? { ownerSignal } : {}),
                      env: commandEnv,
                      startedAt: startedWallClock,
                      handle: {
                        done: doneOutcome,
                        stop: (reason?: string) => handle.stop(
                          reason === "timeout" || reason === "failed" ? reason : "cancelled",
                        ),
                      },
                      attachOutput: attachBackgroundOutput,
                      onSettled: view => emitBackgroundTask({
                        phase: "settled",
                        toolCallId: id,
                        taskId: view.id,
                        status: view.status,
                        ...(view.exitCode !== undefined ? { exitCode: view.exitCode } : {}),
                        ...(view.reason !== undefined ? { reason: view.reason } : {}),
                        ...(view.stopRequested ? { stopRequested: true } : {}),
                        ...(view.rootExitObserved ? { rootExitObserved: true } : {}),
                      }),
                    });
                    outputMode = "background";
                    receipt = taskId;
                    emitBackgroundTask({ phase: "started", toolCallId: id, taskId, status: "running" });
                    // The command continues in the background; no terminal
                    // settlement is emitted for this foreground call.
                    return { exitCode: 0 };
                  } catch (error) {
                    handoffFailure = error instanceof Error ? error.message : String(error);
                    handle.stop("timeout");
                    outcome = await doneOutcome;
                  }
                } else {
                  outcome = winner.result;
                }
              } else {
                outcome = await doneOutcome;
              }
            } catch (error) {
              outcome = (error as { outcome?: ShellOutcome }).outcome;
              if (!outcome && !combined.aborted && performance.now() < deadline) throw error;
              outcome ??= {
                exitCode: null,
                reason: signal?.aborted || ownerSignal?.aborted ? "cancelled" : "timeout",
                treeReclaimed: false,
                treeProof: "none",
              };
            }
            // Let Pi close its accumulator and format even partial output,
            // rather than throwing away temp-file details on timeout/abort.
            return { exitCode: outcome.reason ? 0 : outcome.exitCode };
          },
        },
      });
      try {
        const result = await tool.execute(id, { command: input.command, timeout: seconds }, signal, update, ctx);
        if (receipt !== undefined) return {
          content: [{ type: "text" as const, text: receipt + clamp }], details: undefined,
          structuredContent: { status: "started", receipt, taskId: receipt, taskStatus: "running" },
        };
        // A grep-family exit 1 is a normal search outcome. Keep Pi's exit
        // code and error flag; never infer a full-tree miss from a pipeline.
        const grepMiss = kind === "search" && outcome?.exitCode === 1 && !commandPrefix &&
          /^\s*(?:rg|grep|git\s+grep)\s/.test(input.command) && !/[|;&\n]/.test(input.command);
        const reason = outcome?.reason ?? (result.isError && !grepMiss ? "failed" : "completed");
        const unknown = outcome?.unknown ?? false;
        const status = unknown ? "unconfirmed" : reason;
        const elapsed = Number(((performance.now() - started) / 1000).toFixed(3));
        // A successful shell exit proves command completion, not traversal
        // coverage (e.g. grep -m 1). Scope is only the launch directory.
        const scope = ".";
        const complete = unknown || reason !== "completed" ? false : kind === "search" ? null : true;
        const guidance = [
          unknown ? "Root exit was not observed after a bounded stop request; check the task/host manually. Do not retry unchanged." : "",
          complete !== false ? "" : kind === "search"
            ? "Search incomplete; narrow the directory or file type, or locate filenames first. Do not retry unchanged."
            : "Inspect partial output before deciding next steps.",
        ].filter(Boolean).join(" ");
        // Windows-only compatibility and diagnostics must never relabel or
        // alter POSIX shell output.
        const windows = process.platform === "win32";
        const serial = windows ? outcome?.serial : undefined;
        const launchFailure = windows ? outcome?.launchFailure : undefined;
        const serialText = serial ? ` Serial ${serial.mode} compatibility queued ${serial.queueWaitMs}ms.` : "";
        const failureTags = launchFailure
          ? [launchFailure.phase, launchFailure.code, launchFailure.syscall,
              launchFailure.errno !== undefined ? `errno ${launchFailure.errno}` : undefined].filter(Boolean).join(" ")
          : "";
        const failureText = launchFailure
          ? ` Windows Bash launch failed (${failureTags}): ${launchFailure.message}. No automatic retry;` +
            ` set ${WINDOWS_BASH_SERIAL_ENV}=startup or host for Windows compatibility if needed.`
          : "";
        const stopText = outcome?.stopRequested
          ? outcome.rootExited === false ? "; stop requested, root exit not observed" : "; stop requested, root exit observed"
          : "";
        const summary = `[${kind}: ${status}${unknown ? ` (${reason}); root exit not observed` : stopText}; ${elapsed}s / ${seconds}s.${clamp}` +
          ` Starting cwd: ${scope}` + (kind === "search" ? "; traversal coverage unknown." : "") +
          " Root lifecycle only; detached descendants may still be running." +
          (owner.ownerInfo?.registrar === "forge" && owner.ownerInfo.ownerSource !== undefined && owner.ownerInfo.ownerSource !== "forge"
            ? ` Took over bash from ${owner.ownerInfo.ownerSource} (${owner.ownerInfo.ownerPath ?? "unknown path"}); registered by Forge.`
            : "") +
          serialText +
          (outcome?.degraded ? " Degraded Windows supervision: descendants cannot be verified." : "") +
          failureText +
          (handoffFailure ? ` Background handoff failed: ${handoffFailure}.` : "") +
          (guidance ? ` ${guidance}` : "") + "]";
        const serialInfo = serial ? { mode: serial.mode, queueWaitMs: serial.queueWaitMs } : undefined;
        const launchFailureInfo = launchFailure ? {
          phase: launchFailure.phase,
          ...(launchFailure.code !== undefined ? { code: launchFailure.code } : {}),
          ...(launchFailure.errno !== undefined ? { errno: launchFailure.errno } : {}),
          ...(launchFailure.syscall !== undefined ? { syscall: launchFailure.syscall } : {}),
          message: launchFailure.message,
        } : undefined;
        const info = {
          status, reason, kind, seconds, elapsed, backend, unknown, scope, complete, guidance, clamped: policy.clamped, degraded: !!outcome?.degraded,
          treeProof: outcome?.treeProof ?? "none", treeReclaimed: outcome?.treeReclaimed === true,
          rootExitObserved: outcome?.rootExited === true,
          ...(outcome?.stopRequested ? { stopRequested: true } : {}),
          // Ownership/activation diagnostics: who registered this definition,
          // whether it is currently active, and the path this call took.
          // Unknown fields stay absent rather than being inferred.
          owner: owner.ownerInfo?.registrar ?? "forge",
          ...(owner.ownerInfo?.ownerSource !== undefined ? { ownerSource: owner.ownerInfo.ownerSource } : {}),
          ...(owner.ownerInfo?.ownerPath !== undefined ? { ownerPath: owner.ownerInfo.ownerPath } : {}),
          active: !!ctx.tools?.some(active => active.name === "bash") || workerParent !== undefined,
          // Acceleration availability for this call: disabled by settings
          // ("off"), unavailable under a command prefix or explicit shell
          // ("unavailable"), accelerated ("accelerated") or plain shell.
          acceleration: backend === "accelerated" ? "accelerated"
            : !forgeSearchEnabled() ? "off"
              : commandPrefix || shellPath ? "unavailable" : "shell",
          ...(serialInfo ? { serial: serialInfo } : {}),
          ...(launchFailureInfo ? { launchFailure: launchFailureInfo } : {}),
          ...(handoffFailure ? { handoffFailure } : {}),
        };
        const finalResult = {
          ...result,
          content: result.content.map(item => item.type === "text" ? { ...item, text: `${item.text}\n\n${summary}` } : item),
          details: { ...result.details, shell: info },
          structuredContent: { ...(result.structuredContent as object), ...info, exit_code: outcome?.exitCode ?? null },
          ...(reason !== "completed" ? { isError: true } : {}),
        };
        // Trusted root-lifecycle settlement for a supervised Worker foreground
        // call: the host observed the root command exit (or a bounded stop with
        // observed root exit). It records exitCode and the final tool error flag
        // without claiming command success or whole-tree writer quiescence.
        // Missing whole-tree proof (`treeProof:"none"`) is truthful and no
        // longer withholds settlement. Background promotions returned earlier
        // as receipts and never emit terminal foreground settlement here.
        if (workerParent && owner.trustedBash && outcome &&
            outcome.unknown !== true &&
            outcome.rootExited !== false &&
            typeof outcome.exitCode === "number" &&
            Number.isInteger(outcome.exitCode) &&
            (outcome.treeProof === "none" || outcome.treeProof === "enforced-boundary")) {
          try {
            const stopRequested = outcome.stopRequested === true ||
              outcome.reason === "cancelled" || outcome.reason === "timeout" || outcome.reason === "failed";
            owner.trustedBash.onSettlement({
              attemptId: owner.trustedBash.attemptId,
              toolCallId: id,
              owner: "forge",
              foreground: true,
              bounded: true,
              terminal: "settled",
              unknown: false,
              degraded: outcome.degraded === true,
              treeReclaimed: outcome.treeReclaimed === true,
              treeProof: outcome.treeProof,
              rootExitObserved: true,
              ...(stopRequested ? { stopRequested: true } : {}),
              exitCode: outcome.exitCode,
              toolError: finalResult.isError === true,
            });
          } catch { /* internal evidence delivery must not alter the tool result */ }
        }
        return finalResult;
      } finally { progress?.stop(); }
    },
  };
}

/**
 * Difference from the native Pi bash schema: Forge adds `run_in_background`
 * (and keeps `timeout` optional, same as native). A same-name tool whose
 * schema is exactly the native pair lacks the Forge budget/background surface.
 * Detecting the schema — not the registration source alone — is what lets
 * Forge recognize a plain host project Bash (Pi Web registers one through the
 * public inline extension path) without spoofing `sourceInfo`.
 */
function isNativeBashSchema(schema: unknown): boolean {
  if (!schema || typeof schema !== "object") return false;
  const properties = (schema as { properties?: unknown }).properties;
  if (!properties || typeof properties !== "object") return false;
  const names = Object.keys(properties as object).sort();
  return names.length === 2 && names[0] === "command" && names[1] === "timeout";
}

/** Public inline extension path Pi Web (agegr/pi-web) uses for project-command Bash. */
const PI_WEB_PROJECT_COMMAND_EXTENSION_PATH = "<inline:pi-web-project-command-environment>";

/** Whether this bash definition is Pi Web's project-command Bash. */
function isPiWebProjectBash(info: ToolInfo["sourceInfo"] | undefined): boolean {
  return info?.source === "inline" && info.path === PI_WEB_PROJECT_COMMAND_EXTENSION_PATH;
}

/**
 * Pi Web strips its own web-server variables from AI shell commands
 * (agegr/pi-web lib/project-command-env.ts `sanitizeProjectCommandEnvironment`).
 * Apply the same cleanup when Forge takes over that host Bash so its
 * environment semantics survive the takeover.
 */
function sanitizeWebProjectEnvironment(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const cleaned = { ...env };
  for (const name of Object.keys(cleaned)) {
    const comparable = platform === "win32" ? name.toUpperCase() : name;
    if (comparable === "PORT" || comparable === "NODE_ENV" || comparable.startsWith("NEXT_") || comparable === "PI_WEB_PASSWORD") {
      delete cleaned[name];
    }
  }
  return cleaned;
}

/** Shell settings read live so a reloaded or edited session never runs on a stale snapshot. */
function mainShellSettings(pi: ExtensionAPI, session: ExtensionContext) {
  return (ctx: ExtensionContext): ShellSettingsBox => {
    // Pi's merged snapshot can still contain a denied project's executable.
    // Use the owning session when a host invokes the tool with a partial ctx.
    const source = typeof ctx.isProjectTrusted === "function" ? ctx : session;
    return source.cwd === session.cwd && currentTrust(source)
      ? SettingsManager.inMemory(pi.getSettings())
      : SettingsManager.create(session.cwd, undefined, { projectTrusted: false });
  };
}

/** Hosts whose current main-session Bash came from Pi Web's project-command extension. */
const webProjectEnvHosts = new WeakMap<ExtensionAPI, boolean>();

/** Last active selection recorded before a reload, keyed by the session's manager. */
const reloadActiveState = new WeakMap<object, { bashActive: boolean; defaultToolsKey: string }>();

/** Whether Worker Bash created for this host must inherit Pi Web project-environment cleanup. */
export function isWebProjectEnvHost(pi: ExtensionAPI | undefined): boolean {
  return !!pi && webProjectEnvHosts.get(pi) === true;
}

function sessionKeyOf(ctx: ExtensionContext | undefined): object | undefined {
  const manager = ctx?.sessionManager;
  return manager && typeof manager === "object" ? manager as object : undefined;
}

function defaultToolsKey(pi: ExtensionAPI): string {
  return JSON.stringify(pi.getSettings?.()?.defaultTools ?? null);
}

function keepDisabledAcrossReload(pi: ExtensionAPI, ctx: ExtensionContext | undefined): boolean {
  const key = sessionKeyOf(ctx);
  if (!key) return false;
  const previous = reloadActiveState.get(key);
  if (!previous || previous.bashActive) return false;
  // If defaultTools changed, the host may be intentionally enabling Bash
  // (for example after the user adds it to settings).
  return defaultToolsKey(pi) === previous.defaultToolsKey;
}

function removeBashFromActiveTools(pi: ExtensionAPI): void {
  const active = pi.getActiveTools?.();
  if (!active?.includes("bash") || typeof pi.setActiveTools !== "function") return;
  pi.setActiveTools(active.filter(name => name !== "bash"));
}

/**
 * Register Forge Bash without letting the host's registry refresh change the
 * active tool selection. Registering during session_start can otherwise
 * reactivate a user-disabled Bash under a host allow-list. Active selection is
 * decided by the host; takeover only replaces the definition.
 */
function registerBoundedBash(pi: ExtensionAPI, cwd: string, owner: BashOwner): void {
  const activeBefore = pi.getActiveTools?.();
  pi.registerTool(boundedBash(cwd, owner));
  if (!activeBefore || typeof pi.setActiveTools !== "function") return;
  const activeAfter = pi.getActiveTools?.();
  if (!activeAfter || activeAfter.length !== activeBefore.length ||
      activeAfter.some((name, index) => name !== activeBefore[index])) {
    pi.setActiveTools(activeBefore);
  }
}

export function bindBash(pi: ExtensionAPI) {
  // No registration during extension discovery: assigning the name there makes
  // Pi Web's preferUserBashExtension drop its own project-command extension
  // before session_start, hiding the source metadata Forge needs to preserve
  // that host's environment cleanup, and it would shadow third-party packages
  // loaded after Forge. Session_start arbitration sees the real current owner
  // (builtin, Pi Web inline, or third party) and registers the same public tool
  // name only when taking over is safe.
  let webProjectEnv = false;
  let takeoverOwner: BashOwnerInfo = { registrar: "forge" };
  pi.on("session_shutdown", (event, ctx) => {
    if (event?.reason !== "reload") return;
    const key = sessionKeyOf(ctx);
    if (!key) return;
    reloadActiveState.set(key, {
      bashActive: pi.getActiveTools?.().includes("bash") ?? false,
      defaultToolsKey: defaultToolsKey(pi),
    });
  });
  pi.on("session_start", (event, ctx) => {
    const disabledBeforeReload = event?.reason === "reload" && keepDisabledAcrossReload(pi, ctx);
    const bash: ToolInfo | undefined = pi.getAllTools?.().find(t => t.name === "bash");
    if (!bash) {
      webProjectEnv = false;
      takeoverOwner = { registrar: "forge" };
      webProjectEnvHosts.set(pi, false);
      return;
    }
    if (bash.parameters === parameters) {
      // Forge's definition is already active (for example on a repeated
      // session_start). Rebind with this session's context and a fresh
      // settings reader so no captured session state is ever reused.
      webProjectEnvHosts.set(pi, webProjectEnv);
      registerBoundedBash(pi, ctx.cwd, {
        mainSettings: mainShellSettings(pi, ctx),
        ownerInfo: takeoverOwner,
        webProjectEnv,
      });
      if (disabledBeforeReload) removeBashFromActiveTools(pi);
      return;
    }
    const source = bash.sourceInfo?.source;
    const path = bash.sourceInfo?.path;
    const piWebProjectBash = isPiWebProjectBash(bash.sourceInfo);
    if (source === "builtin" || (piWebProjectBash && isNativeBashSchema(bash.parameters))) {
      // Native builtin bash, or Pi Web's exact named inline project Bash with
      // the native parameter surface: register the bounded definition. The
      // host registry resolves the same-name conflict in Forge's favor because
      // Forge's package/user extension loads before Pi Web's inline factories;
      // the prefix applies once per call and ownership of the replaced
      // definition stays attributable.
      webProjectEnv = piWebProjectBash;
      takeoverOwner = { registrar: "forge", ownerSource: source ?? "unknown", ownerPath: path };
      webProjectEnvHosts.set(pi, webProjectEnv);
      registerBoundedBash(pi, ctx.cwd, {
        mainSettings: mainShellSettings(pi, ctx),
        ownerInfo: takeoverOwner,
        webProjectEnv,
      });
      if (disabledBeforeReload) removeBashFromActiveTools(pi);
      return;
    }
    webProjectEnv = false;
    takeoverOwner = { registrar: "forge" };
    webProjectEnvHosts.set(pi, false);
    // A third-party bash (user/project file extension, another inline tool,
    // CLI/SDK tool, or installed package) or a host tool with an extended
    // schema. Forge never preempts a user choice: leave the owner in place and
    // say why, without inferring more than the registration metadata shows.
    const owner = source ?? "unknown";
    ctx.ui?.notify?.(t(
      `Forge Bash limits not installed: bash is owned by ${owner}${path ? ` (${path})` : ""}; Forge does not preempt third-party tools.`,
      `Forge Bash 限额未启用：bash 由 ${owner}${path ? `（${path}）` : ""} 提供；Forge 不抢占第三方工具。`,
    ), "warning");
  });
}
