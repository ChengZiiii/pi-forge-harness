/**
 * Project trust tracking. Shared by settings, custom-agent loading, and
 * debug-capture gating. Hosts without a reliable trust signal fail closed:
 * only global settings/roles are applied.
 */

let trustedRoot: string | undefined;

function normalize(root: string): string {
  let value = root.replace(/\\/g, "/");
  // Windows paths are case-insensitive; compare normalized drive casing.
  if (/^[A-Za-z]:\//.test(value)) value = value.toLowerCase();
  return value.length > 1 && value.endsWith("/") ? value.slice(0, -1) : value;
}

export function setTrustedProjectRoot(root: string | undefined): void {
  trustedRoot = root ? normalize(root) : undefined;
}

export function clearTrustedProjectRoot(): void {
  trustedRoot = undefined;
}

export function getTrustedProjectRoot(): string | undefined {
  return trustedRoot;
}

export function isProjectRootTrusted(cwd: string): boolean {
  return trustedRoot !== undefined && normalize(cwd) === trustedRoot;
}

export function resolveProjectTrust(ctx: unknown): boolean {
  try {
    const fn = (ctx as { isProjectTrusted?: unknown } | undefined)?.isProjectTrusted;
    return typeof fn === "function" && fn.call(ctx) === true;
  } catch {
    return false;
  }
}
