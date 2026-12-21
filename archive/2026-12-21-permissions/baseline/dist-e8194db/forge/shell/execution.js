import { resolve, sep } from "node:path";
import { realpathSync } from "node:fs";
import { shellExitCode, spawnShell } from "./process.js";
const pending = new Map();
function project(cwd) {
    let path = resolve(cwd);
    try {
        path = realpathSync.native(path);
    }
    catch { /* retain lexical claim */ }
    if (process.platform === "win32")
        path = path.toLowerCase();
    return path.endsWith(sep) ? path : path + sep;
}
export function hasUnconfirmedShell(cwd) {
    if (!pending.size)
        return false;
    const area = project(cwd);
    return [...pending.values()].some(held => held.startsWith(area) || area.startsWith(held));
}
// Resolve the receipt only after actual shell startup; a second, independent
// promise outlives the tool call for approved background tasks.
export async function launchShell(req) {
    req.signal?.throwIfAborted();
    if (req.deadline <= performance.now())
        throw new Error("Shell budget exhausted before launch");
    const tree = spawnShell(req.command, req.cwd, req.env, req.shellPath, req.requireTree);
    const { child } = tree;
    const done = new Promise(resolveDone => {
        let closed = false;
        let settled = false;
        let detachedWriter = false;
        let exitCode = null;
        let reason;
        let cleanup;
        let poll;
        const token = Symbol();
        const data = (chunk) => {
            if (!settled)
                req.onData(chunk);
        };
        child.stdout?.on("data", data);
        child.stderr?.on("data", data);
        const cancel = () => stop("cancelled");
        const timeout = setTimeout(() => stop("timeout"), Math.max(0, req.deadline - performance.now()));
        function finish(unknown) {
            if (settled)
                return;
            settled = true;
            clearTimeout(timeout);
            clearTimeout(cleanup);
            clearTimeout(poll);
            req.signal?.removeEventListener("abort", cancel);
            if (unknown) {
                pending.set(token, project(req.cwd));
                child.stdout?.destroy();
                child.stderr?.destroy();
                child.unref();
                if (child.connected)
                    child.disconnect();
                // An expired PID is not evidence. Retain the job handle, never retry
                // a termination by numeric PID, and never revise the original verdict.
                if (!tree.degraded && !detachedWriter) {
                    const verify = setInterval(() => {
                        if (!tree.empty())
                            return;
                        clearInterval(verify);
                        tree.dispose();
                        pending.delete(token);
                    }, 500);
                    verify.unref();
                }
            }
            else
                tree.dispose();
            resolveDone({ exitCode, reason, unknown, degraded: tree.degraded });
        }
        function check() {
            if (settled)
                return;
            clearTimeout(poll);
            if (closed && (tree.degraded ? !reason || reason === "failed" : tree.empty()))
                return finish(false);
            if (closed && tree.degraded)
                return finish(true);
            if (closed)
                poll = setTimeout(check, 25);
        }
        function stop(cause) {
            if (settled || reason)
                return;
            reason = cause;
            cleanup = setTimeout(() => {
                // A POSIX child can escape the process group with setsid and still
                // hold a pipe. Closing our side cannot prove it stopped writing.
                detachedWriter = process.platform !== "win32" && !closed;
                finish(detachedWriter || !tree.empty());
            }, 1600);
            tree.terminate();
            check();
        }
        child.once("close", (code, signal) => {
            closed = true;
            exitCode = shellExitCode(code, signal);
            check();
        });
        tree.started.catch(() => stop("failed"));
        req.signal?.addEventListener("abort", cancel, { once: true });
        if (req.signal?.aborted)
            cancel();
        else if (performance.now() >= req.deadline)
            stop("timeout");
    });
    try {
        await Promise.race([tree.started, done.then(() => { throw new Error("Shell stopped before startup"); })]);
    }
    catch (error) {
        const outcome = await done;
        throw Object.assign(new Error(outcome.reason === "timeout" ? "Shell timed out during startup" :
            outcome.reason === "cancelled" ? "Shell cancelled during startup" : String(error)), { outcome });
    }
    return { done };
}
