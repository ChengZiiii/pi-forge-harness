/**
 * global-registry.ts — Typed accessors for Symbol-keyed globals.
 *
 * Replaces ad-hoc (globalThis as any)[Symbol.for(...)] patterns with
 * typed getter/setter pairs. Each key has its own typed accessor so
 * consumers don't need to know the Symbol name.
 */
// Symbol keys (must match consumers in index.ts and agent-dashboard.ts)
const WIDGET_KEY = Symbol.for("pi-subagents:widget-metrics");
const TELEMETRY_KEY = Symbol.for("pi-subagents:telemetry-handlers");
/** Safe typed accessor for widget metrics — returns undefined if not registered. */
export function getWidgetMetrics() {
    const raw = globalThis[WIDGET_KEY];
    if (raw && typeof raw === "object" && "getSnapshot" in raw) {
        return raw;
    }
    return undefined;
}
/** Register widget metrics on the global symbol. */
export function setWidgetMetrics(registry) {
    globalThis[WIDGET_KEY] = registry;
}
/** Remove widget metrics from the global symbol. */
export function clearWidgetMetrics() {
    delete globalThis[WIDGET_KEY];
}
/** Safe typed accessor for telemetry handler registry — returns undefined if not registered. */
export function getTelemetryRegistry() {
    const raw = globalThis[TELEMETRY_KEY];
    if (raw && typeof raw === "object") {
        return raw;
    }
    return undefined;
}
/** Register telemetry handler registry on the global symbol. */
export function setTelemetryRegistry(registry) {
    globalThis[TELEMETRY_KEY] = registry;
}
