import { spawn } from "node:child_process";
import { constants } from "node:os";
import { getShellConfig, SHELL_COMMAND_ENV_VAR } from "@earendil-works/pi-coding-agent";
import { windowsJob } from "./win-job.js";
// No command, project environment or arguments are interpreted by this process.
// Only after job assignment does the parent send one IPC message. Use a real
// shell 'spawn' acknowledgement, not bootstrap creation, as the launch receipt.
const bootstrap = `
const { spawn } = require('node:child_process');
process.once('message', ({ shell, args, env, input }) => {
  const child = spawn(shell, args, { env, windowsHide: true,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'inherit', 'inherit'] });
  child.once('error', e => { process.send({ error: e.message, code: e.code, syscall: e.syscall, errno: e.errno }); process.exitCode = 1; });
  child.once('spawn', () => {
    process.send({ started: true });
    if (child.stdin) { child.stdin.on('error', () => {}); child.stdin.end(input); }
  });
  child.once('exit', code => { process.exitCode = code ?? 1; });
});`;
export function spawnShell(command, cwd, env, shellPath, requireTree) {
    const { shell, args, commandTransport: transport = "argv" } = getShellConfig(shellPath);
    const payload = {
        shell, args: transport === "argv" ? [...args, command] : args,
        env: transport === "env" ? { ...env, [SHELL_COMMAND_ENV_VAR]: command } : env,
        input: transport === "stdin" ? command : undefined,
    };
    if (process.platform === "win32") {
        let job;
        try {
            job = windowsJob();
        }
        catch (error) {
            if (requireTree)
                throw error;
        }
        if (job) {
            const owned = job;
            let child;
            try {
                child = spawn(process.execPath, ["-e", bootstrap], {
                    cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe", "ipc"],
                    env: { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP },
                });
                child.on("error", () => { });
                if (!child.pid)
                    throw new Error("Cannot start Windows shell bootstrap; check cwd");
                owned.assign(child.pid);
                const host = child;
                const started = new Promise((resolve, reject) => {
                    host.once("error", reject);
                    host.once("close", () => reject(new Error("Windows launcher closed before shell start")));
                    host.once("message", (msg) => {
                        if (msg.started) {
                            resolve();
                            return;
                        }
                        const error = new Error(msg.error || "Shell failed to start");
                        if (msg.code)
                            error.code = msg.code;
                        if (msg.syscall)
                            error.syscall = msg.syscall;
                        if (typeof msg.errno === "number")
                            error.errno = msg.errno;
                        reject(error);
                    });
                    host.send(payload, error => { if (error)
                        reject(error); });
                });
                return { child, started, degraded: false, terminate: owned.terminate, empty: owned.empty, dispose: owned.close };
            }
            catch (error) {
                child?.kill();
                owned.close();
                throw error;
            }
        }
    }
    const degraded = process.platform === "win32";
    const child = spawn(shell, payload.args, {
        cwd, env: payload.env, windowsHide: true, detached: !degraded,
        stdio: [transport === "stdin" ? "pipe" : "ignore", "pipe", "pipe"],
    });
    const started = new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("spawn", resolve);
    });
    child.stdin?.on("error", () => { });
    child.stdin?.end(payload.input);
    return {
        child, started, degraded,
        terminate() {
            if (!child.pid)
                return;
            if (degraded) {
                if (child.exitCode !== null || child.signalCode)
                    return;
                const fallback = () => { if (child.exitCode === null && !child.signalCode)
                    child.kill(); };
                const killer = spawn(`${process.env.SystemRoot}\\System32\\taskkill.exe`, ["/T", "/F", "/PID", String(child.pid)], {
                    windowsHide: true, stdio: "ignore", timeout: 1000,
                });
                killer.once("error", fallback);
                killer.once("close", fallback);
                return;
            }
            try {
                process.kill(-child.pid, "SIGKILL");
            }
            catch { /* verify separately */ }
        },
        empty() {
            if (!child.pid)
                return true;
            if (degraded)
                return false;
            try {
                process.kill(-child.pid, 0);
                return false;
            }
            catch (error) {
                return error.code === "ESRCH";
            }
        },
        dispose() { },
    };
}
export function shellExitCode(code, signal) {
    return code ?? (signal ? 128 + constants.signals[signal] : null);
}
