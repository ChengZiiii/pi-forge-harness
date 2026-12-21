/**
 * agent-runner-validator.ts — Adversarial validation loop for agent output.
 *
 * Extracted from agent-runner.ts to reduce its size (~100 fewer lines) and
 * to make validation logic independently testable. Depends on `runAgent` /
 * `resumeAgent` being injected as higher-order functions to avoid a circular
 * dependency with agent-runner.ts.
 *
 * ## Design
 *
 * The validation loop runs N validator agents (N ≤ MAX_CRITERIA_COUNT) against
 * the main agent's output, with up to VALIDATION_MAX_RETRIES self-healing
 * rounds when validation fails. Each validator runs with strict isolation:
 *   - `isolated: true` — no extension/MCP tools
 *   - `skipValidators: true` — no recursive validation
 *   - `levelLimit: 0` — no nested sub-agents
 *   - Tight quotas (50k tokens, 120s, 10 tool calls)
 *
 * On failure, `resumeAgent` is called with structured feedback so the main
 * agent can self-correct before the next retry round.
 */
import { buildValidatorPrompt, getAgentDescription, hasValidators, parseValidationResult, } from "./validators.js";
// ── Constants ──────────────────────────────────────────────────────────────
const VALIDATION_MAX_RETRIES = 2;
// ── Extracted Validation Loop ──────────────────────────────────────────────
/**
 * Run adversarial validation on an agent's output.
 *
 * Takes the current `responseText`, the `agentConfig` (for validators), and
 * the `session` (for self-healing via `resumeAgent`). Skips validation when
 * the agent has no validators configured or when `skipValidators` is true
 * (caller should check this before calling).
 *
 * @param session - Agent session, used for self-healing resume calls
 * @param ctx - Extension context for recursive runAgent calls
 * @param responseText - Current agent output to validate
 * @param agentConfig - Agent config (may have validators defined)
 * @param agentId - Agent ID for hook dispatch
 * @param deps - Injected dependencies (pi, model, signal, hooks, callbacks, runAgent, resumeAgent)
 * @returns Updated response text (may have been self-healed) and validation results
 */
export async function runAdversarialValidation(session, ctx, responseText, agentConfig, agentId, deps) {
    // Early exit: no validators configured
    if (!hasValidators(agentConfig)) {
        return { responseText, validationResults: undefined, validated: undefined };
    }
    const validators = agentConfig.validators;
    const agentDescription = getAgentDescription(agentConfig);
    let currentText = responseText;
    let validationResults;
    let validated;
    let retries = 0;
    while (retries <= VALIDATION_MAX_RETRIES) {
        deps.hooks?.dispatch("validation:start", agentId, {
            attempt: retries + 1,
            validatorCount: validators.length,
        }).catch(() => { });
        const validatorPromises = validators.map((v) => deps.runAgent(ctx, v.agentId, buildValidatorPrompt(currentText, v.criteria, agentDescription), {
            pi: deps.pi,
            model: deps.model,
            isolated: true,
            skipValidators: true,
            levelLimit: 0,
            signal: deps.signal,
            quotas: { maxTokens: 50_000, maxDurationMs: 120_000, maxToolCalls: 10 },
        })
            .then((result) => parseValidationResult(result.responseText, v.agentId))
            .catch((err) => ({
            agentId: v.agentId,
            passed: false,
            criteria: [],
            summary: `Validator error: ${err instanceof Error ? err.message : String(err)}`,
        })));
        validationResults = await Promise.all(validatorPromises);
        validated = validationResults.every((r) => r.passed);
        deps.hooks?.dispatch("validation:end", agentId, {
            passed: validated,
            results: validationResults,
        }).catch(() => { });
        if (validated || retries >= VALIDATION_MAX_RETRIES) {
            deps.onValidationComplete?.(validationResults);
            break;
        }
        // Self-healing feedback
        const failedFeedback = validationResults
            .filter((r) => !r.passed)
            .map((r) => {
            const failedCriteria = r.criteria.filter((c) => !c.passed);
            const details = failedCriteria.length > 0
                ? `\n${failedCriteria.map((c) => `  - ${c.criterion}: ${c.feedback}`).join("\n")}`
                : "";
            return `[${r.agentId}] ${r.summary}${details}`;
        })
            .join("\n\n");
        const fixPrompt = `Validation failed. Please fix the following issues and provide an updated final response:\n\n${failedFeedback}`;
        try {
            currentText = await deps.resumeAgent(session, fixPrompt, {
                onToolActivity: deps.onToolActivity,
                onAssistantUsage: deps.onAssistantUsage,
                onCompaction: deps.onCompaction,
                signal: deps.signal,
            });
        }
        catch {
            deps.onValidationComplete?.(validationResults);
            break;
        }
        retries++;
    }
    return { responseText: currentText, validationResults, validated };
}
