// Pure admission planning. Claims are coordination, not a filesystem sandbox.
export type SwarmClaim = { path: string; mode: "read" | "write" | "exclusive" }
export type ContainsCheck = { kind: "contains"; file: string; text: string }
export type ReworkDecision = "retryable" | "needs-decision" | "unknown"
export type ReworkAuthorization = { budget: number; used: number; decisionId: string; authorizedAt: number }
export type TaskControl = { task: string; callId?: string; action: "correct" | "finish" | "cancel" };
export type SwarmTask = { intervention?: TaskControl & { reason: string; generation: number; delivery: string; stopped?: boolean }; id: string; description: string; dependencies: string[]; claims: SwarmClaim[]; acceptance: string[]; checks?: ContainsCheck[]; agent?: string; isolation?: string; waitReason?: string; state: "ready" | "reserved" | "running" | "reported" | "accepted" | "failed" | "unknown"; attempts: SwarmAttempt[]; decision?: ReworkDecision; rework?: ReworkAuthorization }
export type SwarmAttempt = { intervention?: SwarmTask["intervention"]; number: number; callId: string; childId?: string; reusePending?: boolean; agent?: string; messageID?: string; round?: { callMessageID: string; receiptMessageID?: string }; status: "reserved" | "running" | "unknown" | "reported" | "failed" | "not-started"; report?: string; evidence?: string[]; checks?: ContainsCheck[]; checkFailure?: string; baseline?: Record<string, string | null>; noModification?: { reason: string; evidence: string[]; checks: string[]; trusted: true } }
export type SwarmLedger = { version: 1; runId: string; owner: string; objective: string; revision: number; seats: number; state: "active" | "stopped" | "reconciling" | "closed"; tasks: SwarmTask[]; ownedChildren: string[] }

// Conservative Windows case folding on every platform prevents a ledger from
// becoming less restrictive when it is moved between hosts.
export function normalizeSwarmPath(path: string): string {
  if (typeof path !== "string" || !path.trim() || path.includes("\0")) throw new Error("invalid claim path")
  const value = path.replace(/\\/g, "/").toLowerCase()
  if (value.startsWith("/") || /^[a-z]:/.test(value)) throw new Error("claim must be workspace relative")
  const parts: string[] = []
  for (const part of value.split("/")) {
    if (!part || part === ".") continue
    if (part === "..") { if (!parts.length) throw new Error("claim escapes workspace"); parts.pop() }
    else { const normalized = part.replace(/[. ]+$/g, ""); if (!normalized) throw new Error("invalid claim path"); parts.push(normalized) }
  }
  return parts.join("/")
}
export function swarmClaimsConflict(a: SwarmClaim, b: SwarmClaim): boolean {
  const x = normalizeSwarmPath(a.path), y = normalizeSwarmPath(b.path)
  const overlap = !x || !y || x === y || x.startsWith(y + "/") || y.startsWith(x + "/")
  return overlap && (a.mode !== "read" || b.mode !== "read")
}
const conflicts = (a: SwarmTask, b: SwarmTask) => a.claims.some(x => b.claims.some(y => swarmClaimsConflict(x, y)))
export function swarmOccupiesSeat(task: SwarmTask): boolean { return task.state === "reserved" || task.state === "running" || task.state === "unknown" }
export function selectSwarmReady(ledger: SwarmLedger, retained: readonly SwarmTask[] = [], eligible: (task: SwarmTask) => boolean = () => true): SwarmTask[] {
  if (ledger.state !== "active") return []
  const active = ledger.tasks.filter(swarmOccupiesSeat)
  let available = ledger.seats - active.length
  if (available <= 0) return []
  const accepted = new Set(ledger.tasks.filter(t => t.state === "accepted").map(t => t.id))
  const candidates = ledger.tasks.filter(t => !t.intervention && t.state === "ready" && t.dependencies.every(d => accepted.has(d)))
  const chosen: SwarmTask[] = [], draining: SwarmTask[] = []
  for (const task of candidates) {
    if (available <= 0) break
    if (!eligible(task)) continue
    if ([...active, ...retained, ...chosen, ...draining].some(other => conflicts(task, other))) {
      if (task.claims.some(c => c.mode === "exclusive")) draining.push(task)
      continue
    }
    chosen.push(task); available--
  }
  return chosen
}

/** Settlement releases a wave, never a dependency or acceptance obligation. */
export function taskSettled(task: SwarmTask): boolean {
  const change = task.intervention;
  if (!change) return task.state === "accepted";
  if (task.state !== "failed" || change.action !== "cancel" || !change.stopped || change.task !== task.id) return false;
  const last = task.attempts.at(-1);
  return last ? change.callId === last.callId && (last.status === "reported" || last.status === "failed" || last.status === "not-started")
    : change.callId === undefined && change.delivery === "withdrawn";
}

// Both direct workflows and Dynamic child owners use the same wave and seat rules.
export function selectModeReady(s: { swarm: SwarmLedger; mode: "solo" | "crew" | "swarm"; wave?: Record<string, number> }, eligible?: (task: SwarmTask) => boolean): SwarmTask[] {
  const ledger = structuredClone(s.swarm);
  const quarantined = ledger.tasks.filter(t => !t.intervention?.stopped && (t.state === "reported" || t.state === "failed"));
  if (s.mode === "solo") ledger.seats = 1;
  if (s.mode === "crew") {
    const pending = ledger.tasks.filter(t => !taskSettled(t));
    if (!pending.length || !s.wave || pending.some(t => !Number.isInteger(s.wave![t.id]))) return [];
    const wave = Math.min(...pending.map(t => s.wave![t.id]));
    for (const t of ledger.tasks) if (t.state === "ready" && s.wave[t.id] !== wave) t.state = "failed";
  }
  // A report frees a seat, but does not prove the writer stopped. Without
  // an authoritative stop receipt, conservatively retain its claims.
  return selectSwarmReady(ledger, quarantined, eligible);
}
