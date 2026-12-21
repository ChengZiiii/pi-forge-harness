import { StringDecoder } from "node:string_decoder";
import { Type } from "@sinclair/typebox";
import { SettingsManager, createBashToolDefinition } from "@earendil-works/pi-coding-agent";
import { forgeSearchEnabled } from "../tools/index.js";
import { accelerateSearch } from "./accelerate.js";
import { requestBackground } from "./background.js";
import { launchShell } from "./execution.js";
import { shellPolicy } from "./policy.js";
import { startProgress } from "./progress.js";
import { WINDOWS_BASH_SERIAL_ENV } from "./win-serial.js";
// Filesystem checks may stall before a shell exists (remote volumes). The
// planner cannot launch a command; only its on-time result is ever consumed.
async function plan(command, dir, signal) {
    signal.throwIfAborted();
    let abort;
    const stopped = new Promise((_, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
    });
    try {
        return await Promise.race([accelerateSearch(command, dir, signal), stopped]);
    }
    finally {
        signal.removeEventListener("abort", abort);
    }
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
function assertBackgroundCommand(command) {
    const normalized = command.replace(/[ \t]+/g, " ").replace(/^ | $/g, "");
    if (!backgroundCommands.has(normalized)) {
        throw new Error("Only a single explicit build/test command such as npm run build or npm test may request background execution.");
    }
}
const parameters = Type.Object({
    command: Type.String({ description: "Shell command to execute" }),
    timeout: Type.Optional(Type.Number({ description: "Positive seconds. Search: 30 (max 60); other: 120 (max 600); build/test: 600 (max 3600)." })),
    run_in_background: Type.Optional(Type.Boolean({ description: "Request a background build/test. Requires separate user approval before starting." })),
});
export function boundedBash(cwd, owner = {}) {
    const native = createBashToolDefinition(cwd);
    return {
        ...native, parameters, defaultActive: false,
        description: `${native.description} Commands have a finite budget. Narrow searches by directory or file type. Never retry a timeout unchanged.`,
        outputSchema: { anyOf: [native.outputSchema, Type.Object({ status: Type.Literal("started"), receipt: Type.String() }),
                Type.Object({ status: Type.String(), exit_code: Type.Null(), output: Type.String() })] },
        async execute(id, input, signal, update, ctx) {
            const { parent: workerParent, worker, ownerSignal } = owner;
            const parent = workerParent ?? ctx;
            const started = performance.now();
            if (input.run_in_background !== undefined && typeof input.run_in_background !== "boolean")
                throw new Error("Invalid run_in_background");
            const remainingMs = owner.remainingMs?.();
            if (remainingMs !== undefined && !(remainingMs > 0))
                throw new Error("Worker Bash budget exhausted");
            const policy = shellPolicy(input.command, input.timeout, remainingMs);
            const { kind, seconds } = policy;
            const deadline = started + seconds * 1000;
            const clamp = policy.clamped ? ` Requested ${input.timeout === undefined ? "default" : `${input.timeout}s`}; effective limit ${seconds}s.` : "";
            if (input.run_in_background)
                assertBackgroundCommand(input.command);
            if (input.run_in_background && workerParent && !worker)
                throw new Error("Background Worker identity unavailable");
            const progress = input.run_in_background ? undefined : startProgress(parent, { id, kind, seconds, worker, scope: "." });
            let receipt;
            let outcome;
            let backend = "shell";
            const tool = createBashToolDefinition(cwd, {
                commandPrefix: owner.commandPrefix,
                operations: {
                    async exec(command, dir, { env = process.env, onData }) {
                        if (input.run_in_background) {
                            // Pi applies shellCommandPrefix before invoking operations.exec.
                            assertBackgroundCommand(command);
                            receipt = await requestBackground(parent, {
                                id, command, cwd: dir, seconds, worker, signal, ownerSignal, env,
                                launch: async (stop, output) => {
                                    signal?.throwIfAborted();
                                    ownerSignal?.throwIfAborted();
                                    if (ctx.tools && !ctx.tools.some(tool => tool.name === "bash"))
                                        throw new Error("Bash permission revoked");
                                    const remaining = Math.min(seconds * 1000, owner.remainingMs?.() ?? Infinity);
                                    const decoder = new StringDecoder();
                                    const startup = new AbortController();
                                    const cancel = () => startup.abort();
                                    signal?.addEventListener("abort", cancel, { once: true });
                                    try {
                                        const handle = await launchShell({
                                            command, cwd: dir, env, signal: AbortSignal.any([stop, startup.signal]), shellPath: owner.shellPath, requireTree: true,
                                            deadline: performance.now() + remaining, onData: data => output(decoder.write(data)),
                                        });
                                        if (startup.signal.aborted || stop.aborted) {
                                            await handle.done;
                                            throw new Error("Background launch cancelled");
                                        }
                                        return { done: handle.done.then(result => { const last = decoder.end(); if (last)
                                                output(last); return result; }) };
                                    }
                                    finally {
                                        signal?.removeEventListener("abort", cancel);
                                    }
                                },
                            });
                            return { exitCode: 0 };
                        }
                        const budget = new AbortController();
                        const combined = AbortSignal.any([budget.signal, ...[signal, ownerSignal].filter((s) => !!s)]);
                        const timer = setTimeout(() => budget.abort(), Math.max(0, deadline - performance.now()));
                        try {
                            const effective = kind === "search" && forgeSearchEnabled() && !owner.commandPrefix && !owner.shellPath
                                ? await plan(command, dir, combined) : command;
                            if (effective !== command)
                                backend = "accelerated";
                            const { done } = await launchShell({
                                command: effective, cwd: dir, env, shellPath: owner.shellPath, requireTree: !!owner.parent,
                                signal: combined, deadline, onData(data) { progress?.output(); onData(data); },
                            });
                            outcome = await done;
                        }
                        catch (error) {
                            outcome = error.outcome;
                            if (!outcome && !combined.aborted && performance.now() < deadline)
                                throw error;
                            outcome ??= { exitCode: null, reason: signal?.aborted || ownerSignal?.aborted ? "cancelled" : "timeout" };
                        }
                        finally {
                            clearTimeout(timer);
                        }
                        if (budget.signal.aborted && combined.reason === budget.signal.reason && outcome.reason === "cancelled")
                            outcome.reason = "timeout";
                        // Let Pi close its accumulator and format even partial output,
                        // rather than throwing away temp-file details on timeout/abort.
                        return { exitCode: outcome.reason ? 0 : outcome.exitCode };
                    },
                },
            });
            try {
                const result = await tool.execute(id, { command: input.command, timeout: seconds }, signal, update, ctx);
                if (receipt !== undefined)
                    return {
                        content: [{ type: "text", text: receipt + clamp }], details: undefined,
                        structuredContent: { status: "started", receipt },
                    };
                // A grep-family exit 1 is a normal search outcome. Keep Pi's exit
                // code and error flag; never infer a full-tree miss from a pipeline.
                const grepMiss = kind === "search" && outcome?.exitCode === 1 && !owner.commandPrefix &&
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
                    unknown ? "Protection retained. Independently verify all descendants stopped before restarting the host; do not retry." : "",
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
                const summary = `[${kind}: ${status}${unknown ? ` (${reason}); stopping not confirmed` : ""}; ${elapsed}s / ${seconds}s.${clamp}` +
                    ` Starting cwd: ${scope}` + (kind === "search" ? "; traversal coverage unknown." : "") +
                    serialText +
                    (outcome?.degraded ? " Degraded Windows supervision: descendants cannot be verified." : "") +
                    failureText +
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
                    ...(serialInfo ? { serial: serialInfo } : {}),
                    ...(launchFailureInfo ? { launchFailure: launchFailureInfo } : {}),
                };
                return {
                    ...result,
                    content: result.content.map(item => item.type === "text" ? { ...item, text: `${item.text}\n\n${summary}` } : item),
                    details: { ...result.details, shell: info },
                    structuredContent: { ...result.structuredContent, ...info, exit_code: outcome?.exitCode ?? null },
                    ...(reason !== "completed" ? { isError: true } : {}),
                };
            }
            finally {
                progress?.stop();
            }
        },
    };
}
export function bindBash(pi) {
    pi.on("session_start", (_event, ctx) => {
        const bash = pi.getAllTools?.().find(t => t.name === "bash");
        if (!bash)
            return;
        if (bash.parameters === parameters)
            return;
        if (bash.sourceInfo?.source !== "builtin") {
            ctx.ui?.notify?.("Forge Bash limits not installed: another tool owns bash.", "warning");
            return;
        }
        // Normalize ~, file URLs and Windows paths through the same public
        // SettingsManager accessors that Pi uses for its built-in Bash tool.
        const settings = SettingsManager.inMemory(pi.getSettings());
        pi.registerTool(boundedBash(ctx.cwd, { shellPath: settings.getShellPath(), commandPrefix: settings.getShellCommandPrefix() }));
    });
}
