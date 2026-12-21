/**
 * role-targets.ts — minimal read-only role projection for the native `/agent`
 * slash command.
 *
 * Builds a snapshot from per-source role copies (project/global/builtin)
 * without mutating the global role registry or any files. Completion values
 * are scope-qualified opaque ids bound to a session nonce and content hash;
 * paths and prompt bodies are never included in values, labels, descriptions
 * or targets.
 */
import { createHash } from "node:crypto";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { BUILTIN_TOOL_NAMES } from "./agent-types.js";
import { resolveRole, RoleResolutionError } from "./forge/role-resolution.js";
import { evaluateExternalExtensions } from "./forge/pool/role-effective.js";
import { findAvailableExact, modelRefOf } from "./model-resolver.js";
const SOURCE_ORDER = ["project", "global", "builtin"];
const SOURCE_LABEL = {
    project: "Project",
    global: "Global",
    builtin: "Built-in",
};
function sha256(value) {
    return createHash("sha256").update(value).digest("hex");
}
function basicTools(copy) {
    const raw = copy.config.builtinToolNames;
    // Wildcard expands to the full catalog unioned with any concrete names;
    // an omitted tools key means the full catalog. Denials (including a bare
    // "*") always subtract — the early-return path must not skip them.
    const expanded = raw === undefined || raw.includes("*")
        ? [...new Set([...BUILTIN_TOOL_NAMES, ...(raw?.filter(t => t !== "*") ?? [])])]
        : [...raw];
    const denied = new Set(copy.config.disallowedTools ?? []);
    if (denied.has("*"))
        return [];
    return [...new Set(expanded)].filter(t => !denied.has(t)).sort();
}
function basicPermission(value) {
    if (value === true || value === false)
        return value;
    if (Array.isArray(value))
        return value.filter((v) => typeof v === "string");
    return true;
}
function revisionFor(source, name, contentHash, nonce) {
    return sha256(`${source}\u0000${name}\u0000${contentHash}\u0000${nonce}`).slice(0, 12);
}
function scopedIdFor(source, name) {
    return `${source}:${encodeURIComponent(name)}`;
}
function contextAvailableChecker(context) {
    if (!context.registry)
        return undefined;
    return (model) => findAvailableExact(model, context.registry).ok;
}
export function buildRoleTargetSnapshot(copies, nonce = "", context = {}) {
    const grouped = new Map();
    for (const copy of [...copies.project, ...copies.global, ...copies.builtin]) {
        const key = copy.name.toLowerCase();
        const list = grouped.get(key);
        if (list)
            list.push(copy);
        else
            grouped.set(key, [copy]);
    }
    const resolutionSources = {
        project: copies.project.map(copy => copy.config),
        global: copies.global.map(copy => copy.config),
        builtin: copies.builtin.map(copy => copy.config),
    };
    const targets = [];
    for (const group of grouped.values()) {
        let winningSource;
        let winners = [];
        for (const source of SOURCE_ORDER) {
            const inSource = group.filter(copy => copy.source === source);
            if (inSource.length > 0) {
                winningSource = source;
                winners = inSource;
                break;
            }
        }
        if (!winningSource || winners.length === 0)
            continue;
        const ambiguous = winners.length > 1;
        const winner = winners[0];
        for (const copy of group) {
            const isWinner = !ambiguous && copy === winner;
            let status;
            let reason;
            let digest;
            let model;
            let modelMode;
            let provider;
            let modelId;
            let reasoning;
            let tools;
            let deniedTools;
            let skills;
            let extensions;
            let maxTurns;
            let isolation;
            if (!isWinner) {
                status = "shadowed";
                reason = ambiguous
                    ? `shadowed by ambiguous ${SOURCE_LABEL[winningSource]} copies`
                    : `shadowed by ${SOURCE_LABEL[winningSource]} copy "${winner.name}"`;
            }
            else if (ambiguous) {
                status = "invalid";
                reason = `ambiguous duplicate ${SOURCE_LABEL[winningSource]} role copies: ${winners.map(w => `"${w.name}"`).join(", ")}`;
            }
            else if (copy.errors.length > 0) {
                status = "invalid";
                reason = copy.errors.join("; ");
            }
            else if (copy.config.enabled === false) {
                status = "disabled";
                reason = "disabled by role configuration";
            }
            else {
                try {
                    const availableModels = contextAvailableChecker(context);
                    const parent = context.parentModel || context.parentThinking
                        ? {
                            ...(context.parentModel ? { model: modelRefOf(context.parentModel) } : {}),
                            ...(context.parentThinking ? { reasoning: context.parentThinking } : {}),
                        }
                        : undefined;
                    const host = context.hostModelOverride || context.hostReasoning || availableModels
                        ? {
                            ...(context.hostModelOverride ? { modelOverride: context.hostModelOverride } : {}),
                            ...(context.hostReasoning ? { reasoning: context.hostReasoning } : {}),
                            ...(availableModels ? { availableModels } : {}),
                        }
                        : undefined;
                    const snapshot = resolveRole({
                        role: copy.name,
                        sources: resolutionSources,
                        projectTrusted: true,
                        ...(parent ? { parent } : {}),
                        ...(host ? { host } : {}),
                    });
                    status = "effective";
                    digest = snapshot.digest;
                    model = snapshot.model;
                    modelMode = snapshot.modelMode;
                    provider = snapshot.provider;
                    modelId = snapshot.modelId;
                    reasoning = snapshot.reasoning;
                    tools = snapshot.tools;
                    deniedTools = snapshot.deniedTools;
                    skills = snapshot.skills;
                    extensions = snapshot.extensions;
                    maxTurns = snapshot.maxTurns;
                    isolation = snapshot.isolation;
                }
                catch (error) {
                    const code = error instanceof RoleResolutionError ? error.code : undefined;
                    status = code === "role_disabled" ? "disabled" : "invalid";
                    reason = error instanceof Error ? error.message : String(error);
                }
            }
            if (tools === undefined)
                tools = basicTools(copy);
            if (deniedTools === undefined)
                deniedTools = [...(copy.config.disallowedTools ?? [])].sort();
            if (skills === undefined)
                skills = basicPermission(copy.config.skills);
            if (extensions === undefined)
                extensions = basicPermission(copy.config.extensions);
            if (maxTurns === undefined)
                maxTurns = copy.config.maxTurns && copy.config.maxTurns > 0 ? copy.config.maxTurns : undefined;
            if (isolation === undefined)
                isolation = copy.config.isolation;
            if (model === undefined)
                model = copy.config.model && copy.config.model !== "inherit" ? copy.config.model : context.hostModelOverride && context.hostModelOverride !== "inherit" ? context.hostModelOverride : context.parentModel ? modelRefOf(context.parentModel) : undefined;
            if (modelMode === undefined)
                modelMode = copy.config.model && copy.config.model !== "inherit" ? "pinned" : context.hostModelOverride && context.hostModelOverride !== "inherit" ? "host" : "inherit";
            if (provider === undefined && model)
                provider = model.slice(0, model.indexOf("/"));
            if (modelId === undefined && model)
                modelId = model.slice(model.indexOf("/") + 1);
            if (reasoning === undefined)
                reasoning = copy.config.thinking ?? context.parentThinking;
            const revision = revisionFor(copy.source, copy.name, copy.contentHash, nonce);
            const scopedId = scopedIdFor(copy.source, copy.name);
            const target = {
                id: `${scopedId}@${revision}`,
                scopedId,
                source: copy.source,
                name: copy.name,
                status,
                selectable: status === "effective",
                ...(reason ? { reason } : {}),
                ...(copy.config.description ? { description: copy.config.description } : {}),
                ...(copy.config.displayName ? { displayName: copy.config.displayName } : {}),
                contentHash: copy.contentHash,
                revision,
                ...(digest ? { digest } : {}),
                ...(model ? { model } : {}),
                ...(modelMode ? { modelMode } : {}),
                ...(provider ? { provider } : {}),
                ...(modelId ? { modelId } : {}),
                ...(reasoning ? { reasoning } : {}),
                tools: tools,
                deniedTools: deniedTools,
                skills: skills,
                extensions: extensions,
                ...(maxTurns ? { maxTurns } : {}),
                ...(isolation ? { isolation } : {}),
                displayLabel: `${SOURCE_LABEL[copy.source]} · ${copy.name}`,
            };
            targets.push(target);
        }
    }
    const order = (source) => SOURCE_ORDER.indexOf(source);
    targets.sort((a, b) => order(a.source) - order(b.source) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    const byId = new Map(targets.map(target => [target.id, target]));
    return { nonce, targets, byId, copies };
}
export function findRoleTarget(snapshot, id) {
    return snapshot.byId.get(id);
}
/** Resolve the winning per-source copy behind a projected target (internal use). */
export function findRoleSourceCopy(snapshot, target) {
    return snapshot.copies[target.source].find(copy => copy.name.toLowerCase() === target.name.toLowerCase() && copy.contentHash === target.contentHash);
}
function truncate(value, max) {
    return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}
/**
 * Native argument completions: selectable rows only, grouped by source order,
 * source label first, exact name-prefix filtering, no fuzzy fallback.
 */
export function roleTargetsForCompletion(snapshot, prefix) {
    const query = prefix.trim().toLowerCase();
    return snapshot.targets
        .filter(target => target.selectable)
        .filter(target => {
        if (!query)
            return true;
        return target.name.toLowerCase().startsWith(query)
            || target.id.toLowerCase().startsWith(query)
            || target.scopedId.toLowerCase().startsWith(query);
    })
        .map(target => ({
        value: target.id,
        label: `${SOURCE_LABEL[target.source]} · ${target.name}`,
        description: `effective${target.model ? ` · ${target.model}` : ""}${target.description ? ` · ${truncate(target.description, 120)}` : ""}`,
    }));
}
/** Full selector rows (including disabled/invalid/shadowed with read-only reasons). */
export function roleTargetSelectorOptions(snapshot) {
    return snapshot.targets.map(target => {
        let statusText = target.status;
        if (target.status === "disabled")
            statusText = `disabled (not dispatchable${target.reason ? `: ${target.reason}` : ""})`;
        else if (target.status === "invalid")
            statusText = `invalid (not dispatchable${target.reason ? `: ${target.reason}` : ""})`;
        else if (target.status === "shadowed")
            statusText = `shadowed (not dispatchable: ${target.reason ?? "lower-precedence copy"})`;
        else
            statusText = `effective${target.model ? ` · ${target.model}` : ""}`;
        const suffix = target.description && target.status === "effective" ? ` · ${truncate(target.description, 80)}` : "";
        return {
            id: target.id,
            label: `[${SOURCE_LABEL[target.source]}] ${target.name} — ${statusText}${suffix}`,
            target,
        };
    });
}
function formatPermission(value) {
    if (value === true)
        return "all";
    if (value === false)
        return "none";
    return value.length > 0 ? value.join(", ") : "none";
}
/** Complete preview shown before explicit confirmation. No prompt body included. */
export function formatRoleTargetPreview(target, context) {
    let agentDir = context.agentDir;
    if (!agentDir) {
        try {
            agentDir = getAgentDir();
        }
        catch {
            // Never fall back to a project-local .pi/agent: only the user's global
            // agent directory can authorize external extensions.
            agentDir = undefined;
        }
    }
    const savedFallbackLabel = target.extensions === false
        ? "none (disabled)"
        : target.extensions === true || target.extensions === undefined
            ? "inherit allowed external extensions"
            : Array.isArray(target.extensions) && target.extensions.length > 0
                ? target.extensions.join(", ")
                : "none (disabled)";
    const external = agentDir
        ? evaluateExternalExtensions({
            roleName: target.name,
            saved: target.extensions,
            legacy: target.extensions !== false,
            readOnlyPreset: ["explore", "plan", "analysis"].includes(target.name.toLowerCase()),
            env: {
                cwd: context.cwd,
                agentDir,
                projectTrusted: false,
                projectAgentsDir: join(context.cwd, ".pi", "agents"),
                globalAgentsDir: join(agentDir, "agents"),
            },
            authorizedTools: target.tools,
        })
        : undefined;
    const savedLabel = !external
        ? savedFallbackLabel
        : external.savedMode === "inherit"
            ? "inherit allowed external extensions"
            : external.savedMode === "disabled"
                ? "none (disabled)"
                : Array.isArray(external.saved) ? external.saved.join(", ") || "none (disabled)" : "none (disabled)";
    const effectiveLabel = external ? (external.effective.join(", ") || "none") : "none";
    const lines = [
        "Agent dispatch preview",
        `Role: ${target.name}${target.displayName && target.displayName !== target.name ? ` (${target.displayName})` : ""}`,
        `Source: ${SOURCE_LABEL[target.source]}`,
        `Status: ${target.status}`,
        `Model: ${target.model ?? "unset"}${target.modelMode ? ` (${target.modelMode})` : ""}${target.model ? "" : ` — host ${context.hostModel ?? "unset"}`}`,
        `Reasoning: ${target.reasoning ?? "inherit"}`,
        `Tools: ${target.tools.length > 0 ? target.tools.join(", ") : "none"}`,
        `Denied tools: ${target.deniedTools.length > 0 ? target.deniedTools.join(", ") : "none"}`,
        `Skills: ${formatPermission(target.skills)}`,
        external
            ? `External extensions: saved ${savedLabel}; preflight effective ${effectiveLabel} (re-verified at dispatch) · Forge core management remains active`
            : `External extensions: saved ${savedLabel}; preflight unavailable — global agent directory unavailable, so extension trust cannot be verified; no external extensions will run · Forge core management remains active`,
        ...(external
            ? external.restrictionReasons.map((reason) => `External extension restriction: ${reason}`)
            : ["External extension restriction: global agent directory unavailable; project-local agent directories are never used for trust."]),
        ...(external ? external.blocked.map((blocked) => `External extension not effective: ${blocked.name} — ${blocked.reason}`) : []),
        `Max turns: ${target.maxTurns ?? "unlimited"}`,
        `Isolation: ${target.isolation ?? "none"}`,
        `Task: ${context.task}`,
        "Mode: background single agent (no Crew or Swarm)",
        `Session: ${context.sessionId}`,
        `Workspace: ${context.cwd}`,
    ];
    if (target.reason)
        lines.push(`Reason: ${target.reason}`);
    return lines.join("\n");
}
