/**
 * Trusted desktop driver resolution.
 *
 * Resolves only absolute, existing, real-path-verified executables. The current
 * project directory can never supply the driver, Windows `where` output is
 * never accepted by taking its first line, and non-standard locations require
 * explicit user confirmation. The resolved identity is re-checked before use.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { canonicalCandidates, DRIVER_CMD_ENV } from "./driver-resolve.js";

export interface DriverIdentity {
  realPath: string;
  size: number;
  mtimeMs: number;
  ino: number;
  dev: number;
}

export type TrustedDriverResolution =
  | {
      ok: true;
      cmd: string;
      source: "override" | "path" | "canonical";
      canonical: boolean;
      requiresConfirmation: boolean;
      identity: DriverIdentity;
      reason?: string;
    }
  | { ok: false; reason: string; override?: string };

export interface TrustedResolveInput {
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  cwd?: string;
  home?: string;
  localAppData?: string;
  exists?: (file: string) => boolean;
  stat?: (file: string) => { size: number; mtimeMs: number; ino: number; dev: number; isFile(): boolean };
  realpath?: (file: string) => string;
  whichAll?: (cmd: string, signal: AbortSignal) => string[] | Promise<string[]>;
}

function pathImpl(platform: NodeJS.Platform) {
  return platform === "win32" ? path.win32 : path.posix;
}

function normalize(value: string, platform: NodeJS.Platform): string {
  let normalized = value.replace(/\\/g, "/");
  if (platform === "win32") normalized = normalized.toLowerCase();
  if (normalized.length > 1 && normalized.endsWith("/")) normalized = normalized.slice(0, -1);
  return normalized;
}

function isInside(child: string, parent: string, platform: NodeJS.Platform): boolean {
  const c = normalize(child, platform);
  const p = normalize(parent, platform);
  if (!c || !p) return false;
  return c === p || c.startsWith(`${p}/`);
}

async function whichViaShellAll(cmd: string, platform: NodeJS.Platform, signal: AbortSignal): Promise<string[]> {
  try {
    const { stdout } = await promisify(execFile)(platform === "win32" ? "where" : "which", [cmd], { windowsHide: true, signal });
    return stdout.split(/\r?\n/);
  } catch (error) {
    if ((error as { code?: number }).code === 1) return [];
    throw error;
  }
}

export async function resolveTrustedDriver(input: TrustedResolveInput, signal: AbortSignal, timeoutMs = 5000): Promise<TrustedDriverResolution> {
  const env = input.env ?? process.env;
  const platform = input.platform ?? process.platform;
  const cwd = input.cwd ?? process.cwd();
  const home = input.home ?? homedir();
  const localAppData = input.localAppData ?? env.LOCALAPPDATA ?? process.env.LOCALAPPDATA;
  const impl = pathImpl(platform);
  const exists = input.exists ?? existsSync;
  const stat = input.stat ?? ((file: string) => statSync(file));
  const realpath = input.realpath ?? ((file: string) => realpathSync.native ? realpathSync.native(file) : realpathSync(file));
  const whichAll = input.whichAll ?? ((cmd: string, signal: AbortSignal) => whichViaShellAll(cmd, platform, signal));
  const canonicalRoots = canonicalCandidates(platform, home, localAppData).map(candidate => impl.dirname(candidate));

  const inspect = (
    raw: string,
    source: "override" | "path" | "canonical",
  ): TrustedDriverResolution => {
    if (!raw || raw.includes("\0")) return { ok: false, reason: "driver path is empty or contains NUL" };
    if (!impl.isAbsolute(raw)) {
      return { ok: false, reason: `driver path must be absolute (${source}: ${raw})` };
    }
    const candidate = impl.resolve(raw);
    if (isInside(candidate, cwd, platform)) {
      return { ok: false, reason: `driver candidate inside current project is rejected (${candidate})` };
    }
    if (!exists(candidate)) {
      return { ok: false, reason: `driver executable does not exist (${candidate})` };
    }
    let info: ReturnType<typeof stat>;
    try {
      info = stat(candidate);
    } catch {
      return { ok: false, reason: `driver executable is not accessible (${candidate})` };
    }
    if (!info.isFile()) return { ok: false, reason: `driver path is not a regular file (${candidate})` };
    let real: string;
    try {
      real = realpath(candidate);
    } catch {
      return { ok: false, reason: `driver real path cannot be verified (${candidate})` };
    }
    if (isInside(real, cwd, platform)) {
      return { ok: false, reason: `driver real path resolves inside current project (${real})` };
    }
    if (!exists(real)) return { ok: false, reason: `driver real path does not exist (${real})` };
    const canonical = canonicalRoots.some(root => isInside(real, root, platform) || normalize(real, platform) === normalize(root, platform));
    return {
      ok: true,
      cmd: candidate,
      source,
      canonical,
      requiresConfirmation: !canonical,
      identity: { realPath: real, size: info.size, mtimeMs: info.mtimeMs, ino: info.ino, dev: info.dev },
      ...(canonical ? {} : { reason: "driver is outside standard installer locations" }),
    };
  };

  const override = (env[DRIVER_CMD_ENV] ?? "").trim();
  if (override) {
    const result = inspect(override, "override");
    if (!result.ok) {
      return {
        ok: false,
        reason: `${DRIVER_CMD_ENV} is set to "${override}" but is not usable: ${result.reason}; fix or unset it.`,
        override,
      };
    }
    return result;
  }

  const deadline = AbortSignal.timeout(timeoutMs);
  let paths: string[];
  try {
    paths = await whichAll("cua-driver", AbortSignal.any([signal, deadline]));
  } catch (error) {
    if (signal.aborted) return { ok: false, reason: "desktop driver discovery cancelled" };
    if (deadline.aborted) return { ok: false, reason: `desktop driver discovery timed out after ${timeoutMs}ms` };
    return { ok: false, reason: `desktop driver discovery failed: ${String(error)}` };
  }
  const pathCandidates = paths
    .map(entry => entry.trim())
    .filter(Boolean)
    .filter(entry => impl.isAbsolute(entry))
    .filter(entry => !isInside(impl.resolve(entry), cwd, platform));
  // Prefer a candidate whose real path is in a canonical installer location;
  // never blindly trust the first `where` result.
  const inspectedPath = pathCandidates
    .map(entry => inspect(entry, "path"))
    .filter((result): result is Extract<TrustedDriverResolution, { ok: true }> => result.ok);
  if (inspectedPath.length > 0) {
    inspectedPath.sort((a, b) => Number(b.canonical) - Number(a.canonical));
    return inspectedPath[0];
  }

  for (const candidate of canonicalCandidates(platform, home, localAppData)) {
    const result = inspect(candidate, "canonical");
    if (result.ok) return result;
  }
  return { ok: false, reason: "cua-driver is not installed (not on PATH, no trusted canonical install location)." };
}

export function verifyDriverIdentity(
  resolution: Extract<TrustedDriverResolution, { ok: true }>,
  input: Pick<TrustedResolveInput, "platform" | "exists" | "stat" | "realpath"> = {},
): { ok: true } | { ok: false; reason: string } {
  const platform = input.platform ?? process.platform;
  const impl = pathImpl(platform);
  const exists = input.exists ?? existsSync;
  const stat = input.stat ?? ((file: string) => statSync(file));
  const realpath = input.realpath ?? ((file: string) => realpathSync.native ? realpathSync.native(file) : realpathSync(file));
  try {
    if (!impl.isAbsolute(resolution.cmd) || !exists(resolution.cmd)) return { ok: false, reason: "driver target disappeared" };
    const real = realpath(resolution.cmd);
    if (normalize(real, platform) !== normalize(resolution.identity.realPath, platform)) {
      return { ok: false, reason: "driver target changed" };
    }
    const info = stat(resolution.cmd);
    if (!info.isFile() || info.size !== resolution.identity.size || info.mtimeMs !== resolution.identity.mtimeMs || info.ino !== resolution.identity.ino || info.dev !== resolution.identity.dev) {
      return { ok: false, reason: "driver identity changed" };
    }
    return { ok: true };
  } catch {
    return { ok: false, reason: "driver identity could not be verified" };
  }
}
