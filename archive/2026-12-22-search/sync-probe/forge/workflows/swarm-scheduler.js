// Conservative Windows case folding on every platform prevents a ledger from
// becoming less restrictive when it is moved between hosts.
export function normalizeSwarmPath(path) {
    if (typeof path !== "string" || !path.trim() || path.includes("\0"))
        throw new Error("invalid claim path");
    const value = path.replace(/\\/g, "/").toLowerCase();
    if (value.startsWith("/") || /^[a-z]:/.test(value))
        throw new Error("claim must be workspace relative");
    const parts = [];
    for (const part of value.split("/")) {
        if (!part || part === ".")
            continue;
        if (part === "..") {
            if (!parts.length)
                throw new Error("claim escapes workspace");
            parts.pop();
        }
        else {
            const normalized = part.replace(/[. ]+$/g, "");
            if (!normalized)
                throw new Error("invalid claim path");
            parts.push(normalized);
        }
    }
    return parts.join("/");
}
export function swarmClaimsConflict(a, b) {
    const x = normalizeSwarmPath(a.path), y = normalizeSwarmPath(b.path);
    const overlap = !x || !y || x === y || x.startsWith(y + "/") || y.startsWith(x + "/");
    return overlap && (a.mode !== "read" || b.mode !== "read");
}
const conflicts = (a, b) => a.claims.some(x => b.claims.some(y => swarmClaimsConflict(x, y)));
export function swarmOccupiesSeat(task) { return task.state === "reserved" || task.state === "running" || task.state === "unknown"; }
export function selectSwarmReady(ledger) {
    if (ledger.state !== "active")
        return [];
    const active = ledger.tasks.filter(swarmOccupiesSeat);
    let available = ledger.seats - active.length;
    if (available <= 0)
        return [];
    const accepted = new Set(ledger.tasks.filter(t => t.state === "accepted").map(t => t.id));
    const candidates = ledger.tasks.filter(t => t.state === "ready" && t.dependencies.every(d => accepted.has(d)));
    const chosen = [], draining = [];
    for (const task of candidates) {
        if (available <= 0)
            break;
        if ([...active, ...chosen, ...draining].some(other => conflicts(task, other))) {
            if (task.claims.some(c => c.mode === "exclusive"))
                draining.push(task);
            continue;
        }
        chosen.push(task);
        available--;
    }
    return chosen;
}
