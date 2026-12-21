// Runtime contract gate: `cua-driver manifest` self-describes the binary's
// version, MCP invocation and subcommand flags. The gate asks "can this
// binary host our integration", not "does its version equal one we tested" —
// so upstream renames surfaced through the manifest keep working, and drift
// degrades to guide mode with a named diagnostic instead of partial operation.
import { spawn, spawnSync } from "node:child_process";
export const CONTRACT_MIN_VERSION = "0.28.0";
export const TESTED_AGAINST = "0.28.2";
// Subcommand flags our integration requires the driver to advertise.
const REQUIRED_SUBCOMMAND_FLAGS = {
    mcp: ["--direct"],
};
export function runManifest(cmd, _args, timeoutMs = 20000) {
    try {
        const proc = spawnSync(cmd, ["manifest"], { encoding: "utf8", windowsHide: true, timeout: timeoutMs });
        if (proc.error)
            return null;
        return { stdout: proc.stdout ?? "", stderr: proc.stderr ?? "", code: proc.status ?? -1 };
    }
    catch {
        return null;
    }
}
export function parseSemver(raw) {
    const m = raw.trim().match(/^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}
function semverAtLeast(actual, floor) {
    const f = parseSemver(floor);
    if (!f)
        return false;
    for (let i = 0; i < 3; i++) {
        if (actual[i] > f[i])
            return true;
        if (actual[i] < f[i])
            return false;
    }
    return true;
}
/** Why a parsed manifest fails the contract; "" when it passes. */
export function manifestContractReason(manifest) {
    if (manifest === null || typeof manifest !== "object")
        return "driver manifest is missing or invalid";
    const versionRaw = String(manifest.binary_version ?? "").trim();
    const version = parseSemver(versionRaw);
    if (!version)
        return "driver manifest does not report a semantic version";
    if (!semverAtLeast(version, CONTRACT_MIN_VERSION)) {
        return `cua-driver ${CONTRACT_MIN_VERSION}+ is required (installed reports ${versionRaw})`;
    }
    const inv = manifest.mcp_invocation;
    const args = inv?.args;
    const command = inv?.command;
    if (!Array.isArray(args) || !args.every((a) => typeof a === "string")) {
        return "driver manifest does not provide an MCP launch command (mcp_invocation.args)";
    }
    if (typeof command !== "string" || !command.trim()) {
        return "driver manifest does not provide an MCP launch command (mcp_invocation.command)";
    }
    const advertised = new Map();
    if (Array.isArray(manifest.subcommands)) {
        for (const sc of manifest.subcommands) {
            if (typeof sc?.name !== "string")
                continue;
            const flags = new Set();
            if (Array.isArray(sc.args)) {
                for (const fa of sc.args) {
                    if (typeof fa?.name === "string")
                        flags.add(fa.name);
                }
            }
            advertised.set(sc.name, flags);
        }
    }
    const missing = [];
    for (const [name, flags] of Object.entries(REQUIRED_SUBCOMMAND_FLAGS)) {
        const have = advertised.get(name);
        if (!have)
            missing.push(`subcommand ${name}`);
        else
            for (const flag of flags)
                if (!have.has(flag))
                    missing.push(`${name} ${flag}`);
    }
    if (missing.length)
        return "driver manifest is missing: " + missing.join(", ");
    return "";
}
export function contractFromOutput(resolvedCmd, out) {
    if (out.code !== 0) {
        const tail = (out.stderr || out.stdout || "manifest command failed").trim().split(/\r?\n/).pop() ?? "";
        return { ready: false, resolved: resolvedCmd, version: null, reason: `manifest exited ${out.code}: ${tail.slice(0, 200)}`, mcpInvocation: null };
    }
    // The manifest prints a telemetry notice line before the JSON; take the last JSON object on stdout.
    const jsonLine = out.stdout
        .split(/\r?\n/)
        .filter((l) => l.trim().startsWith("{"))
        .pop();
    let manifest = null;
    try {
        const parsed = JSON.parse(jsonLine ?? "");
        manifest = typeof parsed === "object" && parsed !== null ? parsed : null;
    }
    catch {
        manifest = null;
    }
    const reason = manifestContractReason(manifest);
    const version = manifest ? String(manifest.binary_version ?? "").trim() || null : null;
    const inv = manifest?.mcp_invocation;
    const mcpInvocation = !reason && typeof inv?.command === "string" && Array.isArray(inv.args)
        ? { command: inv.command, args: inv.args }
        : null;
    return { ready: reason === "", resolved: resolvedCmd, version, reason, mcpInvocation };
}
export function checkContract(resolved, runner = runManifest, platform = process.platform) {
    if (resolved.cmd === null) {
        return { ready: false, resolved: null, version: null, reason: resolved.reason, mcpInvocation: null };
    }
    // Windows first spawn of the exe eats seconds in Defender scanning.
    const out = runner(resolved.cmd, ["manifest"], platform === "win32" ? 20000 : 8000);
    if (!out) {
        return { ready: false, resolved: resolved.cmd, version: null, reason: "`cua-driver manifest` did not run (spawn failure or timeout). If this persists, reinstall with the user install command.", mcpInvocation: null };
    }
    return contractFromOutput(resolved.cmd, out);
}
/** Async, cancellable contract probe used by on-demand desktop preparation. */
export function probeContractAsync(resolvedCmd, options = {}) {
    const timeoutMs = options.timeoutMs ?? (process.platform === "win32" ? 20000 : 8000);
    const signal = options.signal;
    if (signal?.aborted) {
        return Promise.resolve({ ready: false, resolved: resolvedCmd, version: null, reason: "desktop preparation cancelled", mcpInvocation: null });
    }
    return new Promise((resolvePromise) => {
        let settled = false;
        let stdout = "";
        let stderr = "";
        let timedOut = false;
        let cancelled = false;
        let child;
        const finish = (result) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            signal?.removeEventListener("abort", onAbort);
            resolvePromise(result);
        };
        const onAbort = () => {
            cancelled = true;
            try {
                child?.kill();
            }
            catch { /* best-effort */ }
            finish({ ready: false, resolved: resolvedCmd, version: null, reason: "desktop preparation cancelled", mcpInvocation: null });
        };
        const timer = setTimeout(() => {
            timedOut = true;
            try {
                child?.kill();
            }
            catch { /* best-effort */ }
            finish({ ready: false, resolved: resolvedCmd, version: null, reason: "`cua-driver manifest` timed out during desktop preparation", mcpInvocation: null });
        }, Math.max(1, timeoutMs));
        timer.unref?.();
        try {
            child = spawn(resolvedCmd, ["manifest"], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
        }
        catch {
            finish({ ready: false, resolved: resolvedCmd, version: null, reason: "`cua-driver manifest` did not run (spawn failure). If this persists, reinstall with the user install command.", mcpInvocation: null });
            return;
        }
        signal?.addEventListener("abort", onAbort, { once: true });
        const append = (kind, chunk) => {
            const text = chunk.toString();
            if (kind === "out")
                stdout = (stdout + text).slice(-262144);
            else
                stderr = (stderr + text).slice(-262144);
        };
        child.stdout?.on("data", (chunk) => append("out", chunk));
        child.stderr?.on("data", (chunk) => append("err", chunk));
        child.on("error", () => {
            if (cancelled || timedOut)
                return;
            finish({ ready: false, resolved: resolvedCmd, version: null, reason: "`cua-driver manifest` did not run (spawn failure or timeout). If this persists, reinstall with the user install command.", mcpInvocation: null });
        });
        child.on("close", (code) => {
            if (settled)
                return;
            finish(contractFromOutput(resolvedCmd, { stdout, stderr, code: code ?? -1 }));
        });
    });
}
