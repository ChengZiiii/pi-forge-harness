/**
 * Role target identity and host-scoped role directories.
 *
 * A RoleTarget is the stable identity of one concrete role copy: one project
 * file, one global file, or one embedded built-in definition. UI operations
 * carry this target from selection to the file store; they never re-resolve a
 * name back to a file (which could pick the other copy after a race).
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, } from "node:fs";
import { join, resolve, sep } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { DEFAULT_AGENTS } from "../../default-agents.js";
import { resolveProjectTrust } from "../../project-trust.js";
import { t } from "../../i18n.js";
export function normalizePathForCompare(value) {
    let normalized = resolve(value).split(String.fromCharCode(92)).join("/");
    // Windows paths are case-insensitive: normalize the whole path so a drive
    // or directory case alias cannot produce a second identity for the same copy.
    const windowsDrive = normalized.length >= 3 && normalized[1] === ":" && normalized[2] === "/";
    if (process.platform === "win32" || windowsDrive) {
        normalized = normalized.toLowerCase();
    }
    while (normalized.length > 1 && normalized.endsWith("/"))
        normalized = normalized.slice(0, -1);
    return normalized;
}
export function isPathWithin(root, candidate) {
    const normalizedRoot = normalizePathForCompare(root);
    const normalizedCandidate = normalizePathForCompare(candidate);
    return (normalizedCandidate === normalizedRoot ||
        normalizedCandidate.startsWith(`${normalizedRoot}/`));
}
/**
 * Resolve the host context for every role operation. Project paths come from
 * the host `ctx.cwd`, global paths from `getAgentDir()`, and trust from the
 * host trust signal — never from process.cwd() or a global trust cache alone.
 */
export function resolveRoleEnvironment(ctx, overrides = {}) {
    const source = (ctx ?? {});
    const cwd = overrides.cwd
        ?? (typeof source.cwd === "string" && source.cwd.trim() ? source.cwd : process.cwd());
    const agentDir = overrides.agentDir ?? getAgentDir();
    const projectTrusted = overrides.projectTrusted ?? resolveProjectTrust(ctx) === true;
    const safeCwd = resolve(cwd);
    const safeAgentDir = resolve(agentDir);
    return {
        cwd: safeCwd,
        agentDir: safeAgentDir,
        projectTrusted,
        projectAgentsDir: join(safeCwd, ".pi", "agents"),
        globalAgentsDir: join(safeAgentDir, "agents"),
    };
}
/** Built-in definitions are keyed by their canonical name; lookup is case-insensitive. */
export function findBuiltinRole(name) {
    if (DEFAULT_AGENTS.has(name)) {
        return { name, config: DEFAULT_AGENTS.get(name) };
    }
    const lower = name.toLowerCase();
    for (const [key, config] of DEFAULT_AGENTS) {
        if (key.toLowerCase() === lower)
            return { name: key, config };
    }
    return undefined;
}
export function isBuiltinRoleName(name) {
    return findBuiltinRole(name) !== undefined;
}
export function roleTargetKey(scope, pathOrName) {
    if (scope === "builtin")
        return `builtin:${pathOrName.toLowerCase()}`;
    return `${scope}:${normalizePathForCompare(pathOrName)}`;
}
export function roleRootForScope(env, scope) {
    if (scope === "project")
        return env.projectAgentsDir;
    if (scope === "global")
        return env.globalAgentsDir;
    return "builtin";
}
/** Role name to file path. Callers validate names for create before calling. */
export function roleFilePath(env, scope, name) {
    return join(roleRootForScope(env, scope), `${name}.md`);
}
function hashBytes(bytes) {
    return createHash("sha256").update(bytes).digest("hex");
}
/**
 * Build a target from an explicit path or name. Never follows a symlink for
 * identity: a link at the target path is reported as an issue and not a
 * readable role copy.
 */
export function resolveRoleTarget(env, roleName, scope, options = {}) {
    const builtin = findBuiltinRole(roleName);
    if (scope === "builtin") {
        return {
            key: roleTargetKey("builtin", builtin?.name ?? roleName),
            roleName: builtin?.name ?? roleName,
            scope,
            root: "builtin",
            cwd: env.cwd,
            agentDir: env.agentDir,
            projectTrusted: env.projectTrusted,
            exists: builtin !== undefined,
            hasBuiltin: builtin !== undefined,
            builtinConfig: builtin?.config,
            ...(builtin ? {} : { issue: `built-in role "${roleName}" not found` }),
        };
    }
    const root = roleRootForScope(env, scope);
    const path = options.path ?? roleFilePath(env, scope, roleName);
    const base = {
        key: roleTargetKey(scope, path),
        roleName,
        scope,
        path,
        root,
        cwd: env.cwd,
        agentDir: env.agentDir,
        projectTrusted: env.projectTrusted,
        exists: false,
        hasBuiltin: builtin !== undefined,
        ...(builtin ? { builtinConfig: builtin.config } : {}),
    };
    if (!isPathWithin(root, path)) {
        return { ...base, issue: `role path escapes its ${scope} role directory` };
    }
    if (scope === "project" && !env.projectTrusted) {
        return { ...base, issue: "project is not trusted; project role files are not read or written" };
    }
    try {
        const stat = lstatSync(path);
        if (stat.isSymbolicLink()) {
            return { ...base, issue: "role target is a symbolic link/junction and is rejected" };
        }
        if (!stat.isFile()) {
            return { ...base, issue: "role target is not a regular file" };
        }
        const realPath = realpathSync.native(path);
        const realRoot = existsSync(root) ? realpathSync.native(root) : resolve(root);
        if (!isPathWithin(realRoot, realPath)) {
            return { ...base, exists: true, realPath, issue: "role target resolves outside its role directory" };
        }
        const raw = readFileSync(path);
        return {
            ...base,
            exists: true,
            realPath,
            version: hashBytes(raw),
            size: raw.byteLength,
        };
    }
    catch (error) {
        const code = error.code;
        if (code === "ENOENT")
            return base;
        return { ...base, issue: `unable to inspect role target: ${error.message}` };
    }
}
/**
 * List every built-in and file copy (without merging by name), sorted by
 * scope then case-insensitive name/path. Untrusted projects are never read.
 */
export function listRoleTargets(env) {
    const targets = [];
    for (const name of DEFAULT_AGENTS.keys()) {
        targets.push(resolveRoleTarget(env, name, "builtin"));
    }
    // Global copies are always within the user's own agent directory.
    for (const target of scanRoleDir(env, "global"))
        targets.push(target);
    if (env.projectTrusted) {
        for (const target of scanRoleDir(env, "project"))
            targets.push(target);
    }
    const scopeOrder = { project: 0, global: 1, builtin: 2 };
    return targets.sort((a, b) => {
        const scope = scopeOrder[a.scope] - scopeOrder[b.scope];
        if (scope !== 0)
            return scope;
        const name = a.roleName.toLowerCase().localeCompare(b.roleName.toLowerCase());
        if (name !== 0)
            return name;
        return (a.path ?? "").localeCompare(b.path ?? "");
    });
}
function scanRoleDir(env, scope) {
    if (scope === "project" && !env.projectTrusted)
        return [];
    const dir = roleRootForScope(env, scope);
    if (!existsSync(dir))
        return [];
    let entries;
    try {
        entries = readdirSync(dir, { withFileTypes: true });
    }
    catch {
        return [];
    }
    const out = [];
    for (const entry of entries) {
        if (entry.isDirectory() || entry.isSymbolicLink())
            continue;
        if (!entry.name.endsWith(".md"))
            continue;
        const name = entry.name.slice(0, -3);
        if (!name)
            continue;
        out.push(resolveRoleTarget(env, name, scope, { path: join(dir, entry.name) }));
    }
    return out;
}
export function roleFilePathRelativeToRoot(target) {
    if (!target.path)
        return "builtin";
    const root = normalizePathForCompare(target.root);
    const path = normalizePathForCompare(target.path);
    return path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
}
export function displayRoleScope(scope) {
    return scope === "project"
        ? t("Project", "项目")
        : scope === "global"
            ? t("Global", "全局")
            : t("Built-in", "内置");
}
/** True when a file path uses separators or dots that would escape the scope root. */
export function looksLikeUnsafePathName(name) {
    return /[\\/]/.test(name) || name.includes("..");
}
export function targetsReferToSameFile(a, b) {
    if (!a.path || !b.path)
        return false;
    return normalizePathForCompare(a.path) === normalizePathForCompare(b.path);
}
export function isWindowsReservedName(name) {
    const stem = name.split(".")[0]?.trim().toUpperCase() ?? "";
    return /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/.test(stem);
}
export function sepForDisplay() {
    return sep;
}
export function safeBuiltinSourceName(name) {
    return findBuiltinRole(name)?.name ?? name;
}
