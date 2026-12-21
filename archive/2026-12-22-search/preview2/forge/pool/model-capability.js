/**
 * Host-faithful model and thinking capability evaluation.
 *
 * Uses Pi 1.10.0's exported getSupportedThinkingLevels (from pi-ai) rather
 * than reimplementing a guess from thinkingLevelMap. Fixed model references
 * are resolved exactly by the first '/'; fuzzy matching is never accepted as
 * proof that a fixed configuration is valid.
 */
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { THINKING_LEVELS, parseThinkingLevel } from "../../types.js";
import { splitRoleModelRef } from "./validation.js";
export function hostSupportedThinkingLevels(model) {
    try {
        return [...getSupportedThinkingLevels(model)];
    }
    catch (error) {
        throw new Error(`Host thinking capability lookup failed: ${error.message}`);
    }
}
function safeAvailable(registry) {
    if (typeof registry.getAvailable !== "function") {
        throw new Error("Model registry does not expose getAvailable()");
    }
    const available = registry.getAvailable();
    if (!Array.isArray(available))
        return [];
    return [...new Set(available.map((model) => `${model.provider}/${model.id}`))].map((ref) => available.find((model) => `${model.provider}/${model.id}` === ref));
}
/** getAll is diagnostic only: it can never prove a model is usable. */
function diagnosticAll(registry) {
    try {
        const all = registry.getAll();
        return Array.isArray(all) ? all : [];
    }
    catch {
        return [];
    }
}
export function evaluateModel(modelRef, registry) {
    if (modelRef === undefined || modelRef.trim() === "") {
        return {
            status: "inherit",
            supportedThinking: [],
            verified: true,
            canDispatch: true,
            blocking: false,
            reason: "Inherits the parent session model at dispatch.",
        };
    }
    const parsed = splitRoleModelRef(modelRef);
    if ("error" in parsed) {
        return {
            status: "invalid",
            modelRef,
            supportedThinking: [],
            verified: false,
            canDispatch: false,
            blocking: true,
            reason: parsed.error,
        };
    }
    const base = {
        modelRef: parsed.ref,
        provider: parsed.provider,
        modelId: parsed.modelId,
        supportedThinking: [],
    };
    if (!registry) {
        return {
            ...base,
            status: "unverified",
            verified: false,
            canDispatch: false,
            blocking: false,
            reason: "Model registry is unavailable; fixed model cannot be verified in this host context.",
        };
    }
    let available;
    try {
        available = safeAvailable(registry);
    }
    catch (error) {
        return {
            ...base,
            status: "unverified",
            verified: false,
            canDispatch: false,
            blocking: false,
            reason: `Model catalog could not be read: ${error.message}`,
        };
    }
    const all = diagnosticAll(registry);
    const matchesRef = (entry) => entry.provider === parsed.provider && entry.id === parsed.modelId;
    const availableMatch = available.find(matchesRef);
    if (availableMatch) {
        let supportedThinking;
        try {
            supportedThinking = hostSupportedThinkingLevels(availableMatch);
        }
        catch (error) {
            return {
                ...base,
                model: availableMatch,
                status: "unverified",
                verified: false,
                canDispatch: false,
                blocking: false,
                reason: error.message,
            };
        }
        return {
            ...base,
            model: availableMatch,
            status: "available",
            supportedThinking,
            verified: true,
            canDispatch: true,
            blocking: false,
        };
    }
    if (available.length === 0) {
        return {
            ...base,
            status: "unavailable",
            verified: true,
            canDispatch: false,
            blocking: true,
            reason: "The available model catalog is empty; the fixed model cannot be used in this host.",
        };
    }
    const known = all.find(matchesRef);
    if (known) {
        return {
            ...base,
            model: known,
            status: "unavailable",
            verified: true,
            canDispatch: false,
            blocking: true,
            reason: `Model ${parsed.ref} is registered but not available (configure credentials or choose an available model).`,
        };
    }
    return {
        ...base,
        status: "unavailable",
        verified: true,
        canDispatch: false,
        blocking: true,
        reason: `Model ${parsed.ref} is not available in the host's current available models (exact match required; no fuzzy substitution).`,
    };
}
export function evaluateThinking(modelRef, thinking, registry, preEvaluatedModel) {
    if (thinking === undefined || thinking === "" || thinking === "inherit") {
        return {
            status: "inherit",
            supportedThinking: preEvaluatedModel?.supportedThinking ?? [],
            verified: true,
            canDispatch: true,
            blocking: false,
            reason: "Inherits reasoning level from dispatch context.",
        };
    }
    if (!parseThinkingLevel(thinking)) {
        return {
            status: "invalid",
            value: thinking,
            supportedThinking: [],
            verified: false,
            canDispatch: false,
            blocking: true,
            reason: `Invalid thinking level "${thinking}". Allowed: ${THINKING_LEVELS.join(", ")}.`,
        };
    }
    const model = preEvaluatedModel ?? evaluateModel(modelRef, registry);
    if (model.status === "inherit") {
        return {
            status: "unverified",
            value: thinking,
            supportedThinking: [],
            verified: false,
            canDispatch: false,
            blocking: false,
            reason: `Thinking "${thinking}" is set without a fixed model; support depends on the inherited model at dispatch.`,
        };
    }
    if (model.status === "available") {
        if (model.supportedThinking.includes(thinking)) {
            return {
                status: "supported",
                value: thinking,
                supportedThinking: model.supportedThinking,
                verified: true,
                canDispatch: true,
                blocking: false,
            };
        }
        return {
            status: "unsupported",
            value: thinking,
            supportedThinking: model.supportedThinking,
            verified: true,
            canDispatch: false,
            blocking: true,
            reason: `Thinking level "${thinking}" is not supported by ${model.modelRef}; supported: ${model.supportedThinking.join(", ") || "none"}.`,
        };
    }
    if (model.status === "unverified") {
        return {
            status: "unverified",
            value: thinking,
            supportedThinking: [],
            verified: false,
            canDispatch: false,
            blocking: false,
            reason: `Thinking "${thinking}" cannot be verified because the model is unverified.`,
        };
    }
    return {
        status: "unverified",
        value: thinking,
        supportedThinking: [],
        verified: false,
        canDispatch: false,
        blocking: false,
        reason: `Thinking "${thinking}" cannot be verified because the fixed model is invalid or unavailable.`,
    };
}
export function evaluateModelAndThinking(modelRef, thinking, registry) {
    const model = evaluateModel(modelRef, registry);
    const thinkingResult = evaluateThinking(modelRef, thinking, registry, model);
    const diagnostics = [];
    if (model.status === "invalid") {
        diagnostics.push({
            field: "model",
            code: "model-invalid",
            message: model.reason ?? "Invalid model reference.",
            severity: "error",
            blocking: true,
        });
    }
    else if (model.status === "unavailable") {
        diagnostics.push({
            field: "model",
            code: "model-unavailable",
            message: model.reason ?? "Fixed model is unavailable.",
            severity: "error",
            blocking: true,
        });
    }
    else if (model.status === "unverified") {
        diagnostics.push({
            field: "model",
            code: "model-unverified",
            message: model.reason ?? "Fixed model could not be verified.",
            severity: "warning",
            blocking: false,
        });
    }
    if (thinkingResult.status === "invalid") {
        diagnostics.push({
            field: "thinking",
            code: "thinking-invalid",
            message: thinkingResult.reason ?? "Invalid thinking level.",
            severity: "error",
            blocking: true,
        });
    }
    else if (thinkingResult.status === "unsupported") {
        diagnostics.push({
            field: "thinking",
            code: "thinking-unsupported",
            message: thinkingResult.reason ?? "Thinking level is not supported by the selected model.",
            severity: "error",
            blocking: true,
        });
    }
    else if (thinkingResult.status === "unverified") {
        diagnostics.push({
            field: "thinking",
            code: "thinking-unverified",
            message: thinkingResult.reason ?? "Thinking level could not be verified in this host context.",
            severity: "warning",
            blocking: false,
        });
    }
    const blocking = diagnostics.some((d) => d.blocking);
    const needsUnverifiedConfirm = diagnostics.some((d) => d.severity === "warning" && (d.code === "model-unverified" || d.code === "thinking-unverified"));
    return { model, thinking: thinkingResult, blocking, needsUnverifiedConfirm, diagnostics };
}
/**
 * Re-evaluate an existing thinking choice after the fixed model changes.
 * Invalid values are preserved (never silently clamped); the returned
 * diagnostics tell the UI why saving is blocked and what to fix.
 */
export function reviewThinkingAfterModelChange(modelRef, thinking, registry) {
    return evaluateModelAndThinking(modelRef, thinking, registry);
}
function modelEntrySummary(model, supportedThinking, capabilityError) {
    const reasoning = model.reasoning === false
        ? "no reasoning"
        : model.reasoning === true
            ? "reasoning"
            : "reasoning unknown";
    const thinking = capabilityError
        ? `thinking unknown (${capabilityError})`
        : supportedThinking && supportedThinking.length
            ? `thinking: ${supportedThinking.join(", ")}`
            : "thinking: none";
    return `${reasoning} · ${thinking}`;
}
/**
 * Build the picker catalog strictly from the host's current available models.
 * getAll() is never consulted: a model present only in the full catalog can
 * never be offered or treated as usable. Duplicate full references collapse
 * to one entry and providers are grouped deterministically.
 */
export function buildModelPickerCatalog(registry) {
    if (!registry) {
        return {
            ok: false,
            error: "Model registry is unavailable; available models cannot be listed.",
            groups: [],
            entries: [],
            total: 0,
        };
    }
    let available;
    try {
        available = safeAvailable(registry);
    }
    catch (error) {
        return {
            ok: false,
            error: `Available model catalog could not be read: ${error.message}`,
            groups: [],
            entries: [],
            total: 0,
        };
    }
    const seen = new Set();
    const entries = [];
    for (const model of available) {
        const ref = `${model.provider}/${model.id}`;
        if (seen.has(ref))
            continue;
        seen.add(ref);
        let supportedThinking;
        let capabilityError;
        try {
            supportedThinking = hostSupportedThinkingLevels(model);
        }
        catch (error) {
            capabilityError = error.message;
        }
        entries.push({
            ref,
            provider: model.provider,
            id: model.id,
            model,
            ...(supportedThinking !== undefined ? { supportedThinking } : {}),
            ...(capabilityError ? { capabilityError } : {}),
            summary: modelEntrySummary(model, supportedThinking, capabilityError),
        });
    }
    entries.sort((a, b) => a.provider.localeCompare(b.provider) || a.id.localeCompare(b.id));
    const byProvider = new Map();
    for (const entry of entries) {
        const list = byProvider.get(entry.provider) ?? [];
        list.push(entry);
        byProvider.set(entry.provider, list);
    }
    const groups = [...byProvider.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([provider, groupEntries]) => ({ provider, entries: groupEntries }));
    return { ok: true, groups, entries, total: entries.length };
}
export function describeModelChoice(model) {
    const reasoning = model.reasoning === false ? "no reasoning" : model.reasoning === true ? "reasoning" : "reasoning unknown";
    return `${model.provider}/${model.id} (${reasoning})`;
}
export function listModelChoices(registry) {
    if (!registry)
        return [];
    try {
        return [...safeAvailable(registry)];
    }
    catch {
        return [];
    }
}
