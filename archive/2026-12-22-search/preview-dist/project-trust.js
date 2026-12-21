/**
 * Project trust tracking. Shared by settings, custom-agent loading, and
 * debug-capture gating. Hosts without a reliable trust signal fail closed:
 * only global settings/roles are applied.
 */
let trustedRoot;
function normalize(root) {
    let value = root.replace(/\\/g, "/");
    // Windows paths are case-insensitive; compare normalized drive casing.
    if (/^[A-Za-z]:\//.test(value))
        value = value.toLowerCase();
    return value.length > 1 && value.endsWith("/") ? value.slice(0, -1) : value;
}
export function setTrustedProjectRoot(root) {
    trustedRoot = root ? normalize(root) : undefined;
}
export function clearTrustedProjectRoot() {
    trustedRoot = undefined;
}
export function getTrustedProjectRoot() {
    return trustedRoot;
}
export function isProjectRootTrusted(cwd) {
    return trustedRoot !== undefined && normalize(cwd) === trustedRoot;
}
export function resolveProjectTrust(ctx) {
    try {
        const fn = ctx?.isProjectTrusted;
        return typeof fn === "function" && fn.call(ctx) === true;
    }
    catch {
        return false;
    }
}
