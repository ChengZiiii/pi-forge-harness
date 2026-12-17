import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

let sqliteCtor: typeof DatabaseSyncType | undefined;
function getDatabaseSync(): typeof DatabaseSyncType {
  if (!sqliteCtor) sqliteCtor = (createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: typeof DatabaseSyncType }).DatabaseSync;
  return sqliteCtor;
}

export type Claim = { path: string; mode: "read" | "write" | "exclusive" };
export type RunScope = { runId: string; project: string; parentSession: string };
export type Reservation = { runId: string; taskId: string; attempt: number; dispatchId: string; generation: number };

/** Resolve existing ancestors so symlinks and Windows aliases share a lock namespace. */
export function canonicalClaimPath(input: string): string {
  if (!input || !path.isAbsolute(input)) throw new Error("claim path must be absolute");
  let current = path.resolve(input);
  const suffix: string[] = [];
  while (!existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) throw new Error("claim has no existing ancestor");
    suffix.unshift(path.basename(current)); current = parent;
  }
  let result = path.join(realpathSync.native(current), ...suffix).replace(/\\/g, "/");
  if (process.platform === "win32") result = result.toLowerCase();
  return result.replace(/\/$/, "") || "/";
}

function overlaps(a: string, b: string): boolean {
  return a === b || a.startsWith(b.endsWith("/") ? b : b + "/") || b.startsWith(a.endsWith("/") ? a : a + "/");
}
function text(value: string, name: string): void {
  if (typeof value !== "string" || !value.trim()) throw new Error(`invalid ${name}`);
}
/** Stable per-session run identity shared by runtime and durable handoff. */
export function runIdFor(project: string, sessionId: string): string {
  text(project, "project"); text(sessionId, "session");
  return createHash("sha256").update(JSON.stringify([project, sessionId])).digest("hex");
}

/** All participants must use the same database. No expiry implies no unsafe lock stealing. */
export class ForgeLedger {
  private db: DatabaseSyncType;
  private controls = new Map<string, { owner: string; generation: number }>();
  constructor(filename: string) {
    this.db = new (getDatabaseSync())(filename);
    this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS runs(run_id TEXT PRIMARY KEY, project TEXT NOT NULL, parent_session TEXT NOT NULL, generation INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS attempts(dispatch_id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(run_id), task_id TEXT NOT NULL, attempt INTEGER NOT NULL, generation INTEGER NOT NULL, child_id TEXT UNIQUE, state TEXT NOT NULL, stopped INTEGER NOT NULL DEFAULT 0, accepted INTEGER NOT NULL DEFAULT 0, evidence TEXT, unknown_since INTEGER, UNIQUE(run_id,task_id,attempt));
      CREATE TABLE IF NOT EXISTS claims(dispatch_id TEXT NOT NULL REFERENCES attempts(dispatch_id), path TEXT NOT NULL, mode TEXT NOT NULL, PRIMARY KEY(dispatch_id,path));
      CREATE TABLE IF NOT EXISTS receipts(receipt_id TEXT PRIMARY KEY, dispatch_id TEXT NOT NULL UNIQUE REFERENCES attempts(dispatch_id), result TEXT NOT NULL, consumed INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS wakes(run_id TEXT NOT NULL REFERENCES runs(run_id), wake_id TEXT NOT NULL, state TEXT NOT NULL, generation INTEGER, PRIMARY KEY(run_id,wake_id));
      CREATE TABLE IF NOT EXISTS tasks(run_id TEXT NOT NULL REFERENCES runs(run_id), task_id TEXT NOT NULL, definition TEXT NOT NULL, PRIMARY KEY(run_id,task_id));
      CREATE TABLE IF NOT EXISTS checkpoints(run_id TEXT NOT NULL REFERENCES runs(run_id), task_id TEXT NOT NULL, checkpoint_id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(run_id,task_id,checkpoint_id), FOREIGN KEY(run_id,task_id) REFERENCES tasks(run_id,task_id));
      CREATE TABLE IF NOT EXISTS control_recoveries(run_id TEXT NOT NULL, old_owner TEXT NOT NULL, old_generation INTEGER NOT NULL, new_owner TEXT NOT NULL, evidence TEXT NOT NULL, recovered_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS workflows(run_id TEXT NOT NULL REFERENCES runs(run_id), session_id TEXT NOT NULL, object_id TEXT NOT NULL, state TEXT NOT NULL, PRIMARY KEY(run_id,session_id,object_id));
      CREATE INDEX IF NOT EXISTS idx_attempts_run_state ON attempts(run_id,state,stopped);
      CREATE INDEX IF NOT EXISTS idx_claims_dispatch ON claims(dispatch_id);
      CREATE INDEX IF NOT EXISTS idx_receipts_dispatch ON receipts(dispatch_id);
      CREATE INDEX IF NOT EXISTS idx_wakes_run_state ON wakes(run_id,state);
      CREATE INDEX IF NOT EXISTS idx_workflows_run_session ON workflows(run_id,session_id);
    `);
    if (!(this.db.prepare("PRAGMA table_info(attempts)").all() as any[]).some(c => c.name === "stop_evidence")) {
      try { this.db.exec("ALTER TABLE attempts ADD COLUMN stop_evidence TEXT"); }
      catch (error) { if (!(this.db.prepare("PRAGMA table_info(attempts)").all() as any[]).some(c => c.name === "stop_evidence")) throw error; }
    }
    for (const column of ["observation_reason", "observation_state"]) {
      if (!(this.db.prepare("PRAGMA table_info(attempts)").all() as any[]).some(c => c.name === column)) {
        try { this.db.exec(`ALTER TABLE attempts ADD COLUMN ${column} TEXT`); }
        catch (error) { if (!(this.db.prepare("PRAGMA table_info(attempts)").all() as any[]).some(c => c.name === column)) throw error; }
      }
    }
    if (!(this.db.prepare("PRAGMA table_info(runs)").all() as any[]).some(c => c.name === "owner")) {
      try { this.db.exec("ALTER TABLE runs ADD COLUMN owner TEXT"); }
      catch (error) { if (!(this.db.prepare("PRAGMA table_info(runs)").all() as any[]).some(c => c.name === "owner")) throw error; }
    }
    // Repair only unclaimed historical wakes; a claimed wake still requires
    // observation of its matching host message to establish delivery.
    this.db.exec(`UPDATE wakes SET state='settled' WHERE state='pending' AND EXISTS (
      SELECT 1 FROM receipts r JOIN attempts a ON a.dispatch_id=r.dispatch_id
      WHERE r.receipt_id=wakes.wake_id AND a.run_id=wakes.run_id AND r.consumed=1
    )`);
  }
  close(): void { this.db.close(); }
  workflowBind(runId: string, generation: number, session: string, object: string, state: string): void {
    text(session, "session"); text(object, "object"); text(state, "state");
    this.tx(() => { this.controller(runId, generation); this.db.prepare("INSERT INTO workflows VALUES(?,?,?,?)").run(runId, session, object, state); });
  }
  workflowReplace(runId: string, generation: number, session: string, object: string, expectedState: string, state: string): void {
    text(state, "state");
    this.tx(() => { this.controller(runId, generation); const result = this.db.prepare("UPDATE workflows SET state=? WHERE run_id=? AND session_id=? AND object_id=? AND state=?").run(state, runId, session, object, expectedState); if (result.changes !== 1) throw new Error("stale or missing workflow state"); });
  }
  /** Atomically transfer a workflow object to the target session's stable run. */
  handoffWorkflow(runId: string, generation: number, session: string, object: string, expectedState: string, targetSession: string, state: string): void {
    text(session, "session"); text(object, "object"); text(targetSession, "target session"); text(state, "state");
    if (targetSession === session) throw new Error("invalid handoff target");
    const parsed = JSON.parse(state) as { session?: unknown; object?: unknown };
    if (parsed.session !== targetSession || parsed.object !== object) throw new Error("handoff state mismatch");
    this.tx(() => {
      this.controller(runId, generation);
      const run = this.db.prepare("SELECT project FROM runs WHERE run_id=?").get(runId) as { project: string } | undefined;
      if (!run) throw new Error("unknown run");
      const source = this.db.prepare("SELECT state FROM workflows WHERE run_id=? AND session_id=? AND object_id=?").get(runId, session, object) as { state: string } | undefined;
      if (!source || source.state !== expectedState) throw new Error("stale or missing workflow state");
      const targetRunId = runIdFor(run.project, targetSession);
      if (targetRunId === runId) throw new Error("invalid handoff target");
      const targetRun = this.db.prepare("SELECT project,parent_session FROM runs WHERE run_id=?").get(targetRunId) as { project: string; parent_session: string } | undefined;
      if (!targetRun) this.db.prepare("INSERT INTO runs(run_id,project,parent_session) VALUES(?,?,?)").run(targetRunId, run.project, targetSession);
      else if (targetRun.project !== run.project || targetRun.parent_session !== targetSession) throw new Error("handoff run scope mismatch");
      const existing = this.db.prepare("SELECT 1 FROM workflows WHERE run_id=? AND session_id=? AND object_id=?").get(targetRunId, targetSession, object);
      if (existing) throw new Error("handoff target already has workflow object");
      this.db.prepare("DELETE FROM workflows WHERE run_id=? AND session_id=? AND object_id=?").run(runId, session, object);
      this.db.prepare("INSERT INTO workflows VALUES(?,?,?,?)").run(targetRunId, targetSession, object, state);
    });
  }
  workflowScope(runId: string, generation: number, session: string): RunScope {
    this.controller(runId, generation);
    const row = this.db.prepare("SELECT project,parent_session FROM runs WHERE run_id=?").get(runId) as { project: string; parent_session: string } | undefined;
    if (!row || row.parent_session !== session) throw new Error("workflow run session mismatch");
    return { runId, project: row.project, parentSession: row.parent_session };
  }
  workflowSnapshot(runId: string, generation: number, session: string): string[] {
    this.controller(runId, generation);
    return (this.db.prepare("SELECT state FROM workflows WHERE run_id=? AND session_id=? ORDER BY object_id").all(runId, session) as Array<{state: string}>).map(row => row.state);
  }
  private controller(runId: string, generation?: number): void {
    const control = this.controls.get(runId);
    const run: any = this.db.prepare("SELECT owner,generation FROM runs WHERE run_id=?").get(runId);
    if (!control || !run || run.owner !== control.owner || run.generation !== control.generation || (generation !== undefined && generation !== control.generation)) throw new Error("stale generation or no control");
  }
  acquireControl(runId: string, owner: string): number {
    text(runId, "run"); text(owner, "owner");
    return this.tx(() => {
      const run: any = this.db.prepare("SELECT owner,generation FROM runs WHERE run_id=?").get(runId);
      if (!run) throw new Error("unknown run");
      if (run.owner) throw new Error("run already controlled");
      if (!run.owner) {
        this.db.prepare("UPDATE runs SET owner=?,generation=generation+1 WHERE run_id=?").run(owner, runId);
        this.db.prepare("UPDATE attempts SET state='unknown', unknown_since=COALESCE(unknown_since,?) WHERE run_id=? AND state IN ('reserved','running')").run(Date.now(), runId);
        this.settleConsumedWakes(runId);
      }
      const generation = Number(run.generation) + (run.owner ? 0 : 1);
      this.controls.set(runId, { owner, generation });
      return generation;
    });
  }
  releaseControl(runId: string, owner: string, generation: number): void {
    this.tx(() => {
      this.controller(runId, generation);
      if (this.controls.get(runId)?.owner !== owner) throw new Error("owner mismatch");
      this.db.prepare("UPDATE runs SET owner=NULL WHERE run_id=?").run(runId);
    });
    this.controls.delete(runId);
  }
  /** Only after independent verification that the previous controller cannot act. */
  recoverControl(runId: string, expectedOwner: string, expectedGeneration: number, newOwner: string, evidence: string): number {
    text(runId, "run"); text(expectedOwner, "old owner"); text(newOwner, "new owner"); text(evidence, "recovery evidence");
    if (expectedOwner === newOwner) throw new Error("new owner must differ");
    const generation = this.tx(() => {
      const result = this.db.prepare("UPDATE runs SET owner=?,generation=generation+1 WHERE run_id=? AND owner=? AND generation=?").run(newOwner, runId, expectedOwner, expectedGeneration);
      if (result.changes !== 1) throw new Error("stale owner or generation");
      this.db.prepare("INSERT INTO control_recoveries VALUES(?,?,?,?,?,?)").run(runId, expectedOwner, expectedGeneration, newOwner, evidence, Date.now());
      this.db.prepare("UPDATE attempts SET state='unknown',unknown_since=COALESCE(unknown_since,?) WHERE run_id=? AND state IN ('reserved','running')").run(Date.now(), runId);
      this.settleConsumedWakes(runId);
      return expectedGeneration + 1;
    });
    this.controls.set(runId, { owner: newOwner, generation });
    return generation;
  }
  private settleConsumedWakes(runId: string): void {
    // A claimed notification may already have been delivered. Only durable
    // consumption proves settlement; an ambiguous claim must not be replayed.
    this.db.prepare(`UPDATE wakes SET state='settled' WHERE run_id=? AND state='claimed' AND EXISTS (
      SELECT 1 FROM receipts r JOIN attempts a ON a.dispatch_id=r.dispatch_id
      WHERE a.run_id=wakes.run_id AND r.receipt_id=wakes.wake_id AND r.consumed=1
    )`).run(runId);
  }
  queueWake(runId: string, generation: number, wakeId: string): boolean {
    text(wakeId, "wake");
    return this.tx(() => { this.controller(runId, generation); return this.db.prepare("INSERT OR IGNORE INTO wakes(run_id,wake_id,state) VALUES(?,?,'pending')").run(runId,wakeId).changes === 1; });
  }
  claimWake(runId: string, generation: number, wakeId: string): boolean {
    text(wakeId, "wake");
    return this.tx(() => { this.controller(runId, generation); return this.db.prepare("UPDATE wakes SET state='claimed',generation=? WHERE run_id=? AND wake_id=? AND state='pending'").run(generation,runId,wakeId).changes === 1; });
  }
  settleWake(runId: string, generation: number, wakeId: string): boolean {
    text(wakeId, "wake");
    return this.tx(() => { this.controller(runId, generation); return this.db.prepare("UPDATE wakes SET state='settled' WHERE run_id=? AND wake_id=? AND state='claimed' AND generation=?").run(runId,wakeId,generation).changes === 1; });
  }
  /** Return a claim to pending when the controller cannot yet act. */
  releaseWake(runId: string, generation: number, wakeId: string): boolean {
    text(wakeId, "wake");
    return this.tx(() => { this.controller(runId, generation); return this.db.prepare("UPDATE wakes SET state='pending',generation=NULL WHERE run_id=? AND wake_id=? AND state='claimed' AND generation=?").run(runId, wakeId, generation).changes === 1; });
  }
  getWake(runId: string, wakeId: string): Readonly<{ state: "pending" | "claimed" | "settled"; generation: number | null }> | undefined {
    text(runId, "run"); text(wakeId, "wake");
    const row = this.db.prepare("SELECT state,generation FROM wakes WHERE run_id=? AND wake_id=?").get(runId, wakeId) as { state: "pending" | "claimed" | "settled"; generation: number | null } | undefined;
    return row && { state: row.state, generation: row.generation };
  }
  pendingWakes(runId: string): string[] {
    return (this.db.prepare("SELECT wake_id FROM wakes WHERE run_id=? AND state='pending' ORDER BY rowid").all(runId) as Array<{wake_id:string}>).map(row => row.wake_id);
  }
  defineTask(runId: string, generation: number, taskId: string, definition: string): void {
    text(taskId, "task"); text(definition, "definition");
    this.tx(() => { this.controller(runId, generation); const old: any = this.db.prepare("SELECT definition FROM tasks WHERE run_id=? AND task_id=?").get(runId,taskId); if (old && old.definition !== definition) throw new Error("task definition collision"); if (!old) this.db.prepare("INSERT INTO tasks VALUES(?,?,?)").run(runId,taskId,definition); });
  }
  getTask(runId: string, taskId: string): string | undefined {
    return (this.db.prepare("SELECT definition FROM tasks WHERE run_id=? AND task_id=?").get(runId,taskId) as {definition:string} | undefined)?.definition;
  }
  checkpoint(runId: string, generation: number, taskId: string, checkpointId: string, value: string): void {
    text(taskId, "task"); text(checkpointId, "checkpoint"); text(value, "checkpoint value");
    this.tx(() => { this.controller(runId, generation); const old: any = this.db.prepare("SELECT value FROM checkpoints WHERE run_id=? AND task_id=? AND checkpoint_id=?").get(runId,taskId,checkpointId); if (old && old.value !== value) throw new Error("checkpoint collision"); if (!old) this.db.prepare("INSERT INTO checkpoints VALUES(?,?,?,?)").run(runId,taskId,checkpointId,value); });
  }
  getCheckpoint(runId: string, taskId: string, checkpointId: string): string | undefined {
    return (this.db.prepare("SELECT value FROM checkpoints WHERE run_id=? AND task_id=? AND checkpoint_id=?").get(runId,taskId,checkpointId) as {value:string} | undefined)?.value;
  }
  private tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try { const value = fn(); this.db.exec("COMMIT"); return value; }
    catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }
  private row(id: string): any {
    const row = this.db.prepare("SELECT a.*,r.generation AS current_generation FROM attempts a JOIN runs r USING(run_id) WHERE dispatch_id=?").get(id);
    if (!row) throw new Error("unknown dispatch");
    return row;
  }
  private current(row: any, generation: number): void {
    this.controller(row.run_id, generation);
    if (row.generation !== generation || row.current_generation !== generation) throw new Error("stale generation");
  }
  createRun(scope: RunScope): void {
    text(scope.runId, "run"); text(scope.project, "project"); text(scope.parentSession, "parent session");
    this.db.prepare("INSERT INTO runs(run_id,project,parent_session) VALUES(?,?,?)").run(scope.runId, scope.project, scope.parentSession);
  }
  /** Open a session's stable run without stealing an existing controller. */
  openRun(scope: RunScope): number {
    text(scope.runId, "run"); text(scope.project, "project"); text(scope.parentSession, "parent session");
    return this.tx(() => {
      const run: any = this.db.prepare("SELECT * FROM runs WHERE run_id=?").get(scope.runId);
      if (!run) {
        this.db.prepare("INSERT INTO runs(run_id,project,parent_session) VALUES(?,?,?)").run(scope.runId, scope.project, scope.parentSession);
        return 0;
      }
      if (run.project !== scope.project || run.parent_session !== scope.parentSession) throw new Error("run scope mismatch");
      // Reopening is read-only: never steal control from a live process.
      return Number(run.generation);
    });
  }
  advanceGeneration(runId: string, expected: number): number {
    return this.tx(() => {
      this.controller(runId, expected);
      const result = this.db.prepare("UPDATE runs SET generation=generation+1 WHERE run_id=? AND generation=?").run(runId, expected);
      if (result.changes !== 1) throw new Error("stale generation or unknown run");
      // A controller change is not evidence that a child stopped writing.
      this.db.prepare("UPDATE attempts SET state='unknown', unknown_since=COALESCE(unknown_since,?) WHERE run_id=? AND state IN ('reserved','running')").run(Date.now(), runId);
      this.settleConsumedWakes(runId);
      this.controls.set(runId, { owner: this.controls.get(runId)!.owner, generation: expected + 1 });
      return expected + 1;
    });
  }
  reserve(identity: Reservation, claims: Claim[]): void {
    text(identity.runId, "run"); text(identity.taskId, "task"); text(identity.dispatchId, "dispatch");
    if (!Number.isSafeInteger(identity.attempt) || identity.attempt < 1 || !Number.isSafeInteger(identity.generation) || identity.generation < 0 || !claims.length) throw new Error("invalid reservation");
    const normalized = claims.map(c => {
      if (!["read", "write", "exclusive"].includes(c.mode)) throw new Error("invalid claim mode");
      return { path: canonicalClaimPath(c.path), mode: c.mode };
    });
    this.tx(() => {
      this.controller(identity.runId, identity.generation);
      const run: any = this.db.prepare("SELECT generation FROM runs WHERE run_id=?").get(identity.runId);
      if (!run || run.generation !== identity.generation) throw new Error("stale generation or unknown run");
      const previous: any = this.db.prepare("SELECT state,stopped FROM attempts WHERE run_id=? AND task_id=? ORDER BY attempt DESC LIMIT 1").get(identity.runId, identity.taskId);
      if (previous && (!previous.stopped || !["reported", "not-started"].includes(previous.state))) throw new Error("previous attempt requires reconciliation");
      const active: any[] = this.db.prepare("SELECT c.path,c.mode FROM claims c JOIN attempts a USING(dispatch_id) WHERE a.stopped=0").all();
      for (const c of normalized) for (const other of active) if (overlaps(c.path, other.path) && (c.mode !== "read" || other.mode !== "read")) throw new Error("resource conflict");
      this.db.prepare("INSERT INTO attempts(dispatch_id,run_id,task_id,attempt,generation,state) VALUES(?,?,?,?,?,'reserved')").run(identity.dispatchId, identity.runId, identity.taskId, identity.attempt, identity.generation);
      const insert = this.db.prepare("INSERT INTO claims VALUES(?,?,?)");
      for (const c of normalized) insert.run(identity.dispatchId, c.path, c.mode);
    });
  }
  bind(dispatchId: string, generation: number, childId: string): void {
    text(childId, "child");
    this.tx(() => { const r = this.row(dispatchId); this.current(r, generation); if (r.state !== "reserved" || r.child_id) throw new Error("not bindable"); this.db.prepare("UPDATE attempts SET child_id=? WHERE dispatch_id=?").run(childId, dispatchId); });
  }
  start(dispatchId: string, generation: number): void {
    this.tx(() => { const r = this.row(dispatchId); this.current(r, generation); if (r.state !== "reserved" || !r.child_id) throw new Error("not startable"); this.db.prepare("UPDATE attempts SET state='running' WHERE dispatch_id=?").run(dispatchId); });
  }
  /** Only call when execution is provably not dispatched. */
  notStarted(dispatchId: string, generation: number): void {
    this.tx(() => { const r = this.row(dispatchId); this.current(r, generation); if (r.state !== "reserved") throw new Error("cannot prove not started"); this.db.prepare("UPDATE attempts SET state='not-started',stopped=1 WHERE dispatch_id=?").run(dispatchId); });
  }
  recordResult(dispatchId: string, generation: number, childId: string, receiptId: string, result: string): boolean {
    text(receiptId, "receipt"); text(childId, "child"); text(result, "result");
    return this.tx(() => {
      const r = this.row(dispatchId);
      if (r.generation !== generation) throw new Error("attempt generation mismatch");
      if (r.current_generation === generation) this.controller(r.run_id, generation);
      if (r.child_id !== childId) throw new Error("child mismatch");
      const prior: any = this.db.prepare("SELECT * FROM receipts WHERE receipt_id=? OR dispatch_id=?").get(receiptId, dispatchId);
      if (prior) { if (prior.receipt_id !== receiptId || prior.dispatch_id !== dispatchId || prior.result !== result) throw new Error("receipt collision"); return false; }
      if (!["running", "unknown", "blocked"].includes(r.state)) throw new Error("attempt not running");
      this.db.prepare("INSERT INTO receipts(receipt_id,dispatch_id,result) VALUES(?,?,?)").run(receiptId, dispatchId, result);
      if (r.current_generation === generation) {
        this.db.prepare("UPDATE attempts SET state='reported' WHERE dispatch_id=?").run(dispatchId);
        this.db.prepare("INSERT OR IGNORE INTO wakes(run_id,wake_id,state) VALUES(?,?,'pending')").run(r.run_id, receiptId);
      }
      return true;
    });
  }
  pending(runId: string): Array<{ receipt_id: string; dispatch_id: string; result: string }> {
    return this.db.prepare("SELECT r.receipt_id,r.dispatch_id,r.result FROM receipts r JOIN attempts a USING(dispatch_id) WHERE a.run_id=? AND r.consumed=0 AND a.state='reported' ORDER BY r.rowid").all(runId) as Array<{ receipt_id: string; dispatch_id: string; result: string }>;
  }
  /** Read a committed result regardless of delivery acknowledgement. */
  receiptForDispatch(runId: string, dispatchId: string): string | undefined {
    this.controller(runId);
    const row = this.db.prepare("SELECT r.result FROM receipts r JOIN attempts a USING(dispatch_id) WHERE a.run_id=? AND a.dispatch_id=? AND a.state='reported'").get(runId, dispatchId) as { result: string } | undefined;
    return row?.result;
  }
  pendingReceipt(runId: string, receiptId: string): string | undefined {
    const row = this.db.prepare("SELECT r.result FROM receipts r JOIN attempts a USING(dispatch_id) WHERE a.run_id=? AND r.receipt_id=? AND r.consumed=0 AND a.state='reported'").get(runId, receiptId) as { result: string } | undefined;
    return row?.result;
  }
  ack(receiptId: string, runId: string): boolean {
    return this.tx(() => {
      this.controller(runId);
      const consumed = this.db.prepare("UPDATE receipts SET consumed=1 WHERE receipt_id=? AND consumed=0 AND dispatch_id IN (SELECT dispatch_id FROM attempts WHERE run_id=? AND state='reported')").run(receiptId, runId).changes === 1;
      if (consumed) this.db.prepare("UPDATE wakes SET state='settled' WHERE run_id=? AND wake_id=? AND state='pending'").run(runId, receiptId);
      return consumed;
    });
  }
  accept(dispatchId: string, generation: number, evidence: string[]): void {
    if (!Array.isArray(evidence) || !evidence.length || evidence.some(e => typeof e !== "string" || !e.trim())) throw new Error("acceptance evidence required");
    this.tx(() => { const r = this.row(dispatchId); this.current(r, generation); if (r.state !== "reported" || r.accepted) throw new Error("not acceptable"); this.db.prepare("UPDATE attempts SET accepted=1,evidence=? WHERE dispatch_id=?").run(JSON.stringify(evidence), dispatchId); });
  }
  /** Caller must have independently verified actual writes have stopped. */
  confirmStopped(dispatchId: string, evidence = "caller verified stopped"): void {
    text(evidence, "stop evidence");
    this.tx(() => { const r = this.row(dispatchId); this.controller(r.run_id); if (r.state === "reserved") throw new Error("use notStarted for reservations"); this.db.prepare("UPDATE attempts SET stopped=1,stop_evidence=? WHERE dispatch_id=?").run(evidence, dispatchId); });
  }
  observeUnknown(dispatchId: string, now = Date.now()): "unknown" | "blocked" {
    if (!Number.isSafeInteger(now) || now < 0) throw new Error("invalid time");
    return this.tx(() => {
      const r = this.row(dispatchId); this.controller(r.run_id); if (!["reserved", "running", "unknown", "blocked"].includes(r.state)) throw new Error("attempt already settled");
      const since = r.unknown_since ?? now; const state = r.state === "blocked" || now - since >= 60_000 ? "blocked" : "unknown";
      this.db.prepare("UPDATE attempts SET state=?,unknown_since=? WHERE dispatch_id=?").run(state, since, dispatchId); return state;
    });
  }
  /** Persist uncertainty without changing receipt state; elapsed time never unlocks a claim. */
  retainForObservation(dispatchId: string, reason: string, now = Date.now()): void {
    text(reason, "observation reason");
    if (!Number.isSafeInteger(now) || now < 0) throw new Error("invalid time");
    this.tx(() => { const r = this.row(dispatchId); this.controller(r.run_id); if (r.stopped) throw new Error("already stopped"); this.db.prepare("UPDATE attempts SET unknown_since=COALESCE(unknown_since,?),observation_reason=?,observation_state='unknown' WHERE dispatch_id=?").run(now, reason, dispatchId); });
  }
  /** Enumerate only this controlled run's unresolved durable observations. */
  pendingObservationIds(runId: string): string[] {
    this.controller(runId);
    return (this.db.prepare("SELECT dispatch_id FROM attempts WHERE run_id=? AND stopped=0 AND unknown_since IS NOT NULL ORDER BY rowid").all(runId) as Array<{ dispatch_id: string }>).map(row => row.dispatch_id);
  }
  /** Bounded reconciliation poll, also available after reopening the ledger. */
  observation(dispatchId: string, now = Date.now()): { state: "unknown" | "blocked"; reason: string; claims: Claim[]; recovery: string } {
    if (!Number.isSafeInteger(now) || now < 0) throw new Error("invalid time");
    return this.tx(() => {
      const r = this.row(dispatchId); this.controller(r.run_id);
      if (r.stopped || r.unknown_since == null) throw new Error("attempt is not awaiting observation");
      const state = r.observation_state === "blocked" || now - r.unknown_since >= 60_000 ? "blocked" : "unknown";
      this.db.prepare("UPDATE attempts SET observation_state=? WHERE dispatch_id=?").run(state, dispatchId);
      const claims = this.db.prepare("SELECT path,mode FROM claims WHERE dispatch_id=? ORDER BY path").all(dispatchId) as Claim[];
      return { state, reason: r.observation_reason ?? "worker execution could not be observed", claims, recovery: "Inspect the child session, processes and claimed paths; independently verify all writes have stopped, then call confirmStopped with evidence. Do not redispatch until verified." };
    });
  }
  getAttempt(dispatchId: string): Readonly<Record<string, unknown>> { return this.row(dispatchId); }
  /** Read-only run/control metadata for diagnostics. */
  runInfo(runId: string): Readonly<{ run_id: string; project: string; parent_session: string; owner: string | null; generation: number }> | undefined {
    text(runId, "run");
    return this.db.prepare("SELECT run_id,project,parent_session,owner,generation FROM runs WHERE run_id=?").get(runId) as any;
  }
  /** Read-only attempt inventory for diagnostics and reconciliation (no control required). */
  attemptsForRun(runId: string): ReadonlyArray<Record<string, unknown>> {
    text(runId, "run");
    return this.db.prepare("SELECT * FROM attempts WHERE run_id=? ORDER BY rowid").all(runId) as Array<Record<string, unknown>>;
  }
  /** Read-only receipt inventory for diagnostics (consumed and pending). */
  receiptsForRun(runId: string): ReadonlyArray<{ receipt_id: string; dispatch_id: string; consumed: number }> {
    text(runId, "run");
    return this.db.prepare("SELECT r.receipt_id,r.dispatch_id,r.consumed FROM receipts r JOIN attempts a USING(dispatch_id) WHERE a.run_id=? ORDER BY r.rowid").all(runId) as Array<{ receipt_id: string; dispatch_id: string; consumed: number }>;
  }
  /** Read-only recovery audit entries for a run. */
  controlRecoveries(runId: string): ReadonlyArray<Record<string, unknown>> {
    text(runId, "run");
    return this.db.prepare("SELECT * FROM control_recoveries WHERE run_id=? ORDER BY rowid").all(runId) as Array<Record<string, unknown>>;
  }

  /** Read-only inventory for diagnostics; never mutates or begins a write transaction. */
  stats(): Readonly<Record<string, unknown>> {
    const get = (sql: string) => (this.db.prepare(sql).get() as any)?.n ?? 0;
    const pathValue = (this.db.prepare("PRAGMA database_list").all() as Array<{ name: string; file: string }>).find(row => row.name === "main")?.file ?? "";
    let bytes = 0;
    try { bytes = pathValue && existsSync(pathValue) ? statSync(pathValue).size : 0; } catch { /* size unavailable */ }
    const earliest = this.db.prepare("SELECT MIN(rowid) AS id FROM runs").get() as { id: number | null } | undefined;
    return {
      readOnly: true,
      sizeBytes: bytes,
      runs: get("SELECT count(*) AS n FROM runs"),
      attempts: get("SELECT count(*) AS n FROM attempts"),
      activeAttempts: get("SELECT count(*) AS n FROM attempts WHERE stopped=0"),
      unresolvedObservations: get("SELECT count(*) AS n FROM attempts WHERE stopped=0 AND unknown_since IS NOT NULL"),
      pendingReceipts: get("SELECT count(*) AS n FROM receipts WHERE consumed=0"),
      pendingWakes: get("SELECT count(*) AS n FROM wakes WHERE state IN ('pending','claimed')"),
      workflows: get("SELECT count(*) AS n FROM workflows"),
      checkpoints: get("SELECT count(*) AS n FROM checkpoints"),
      controlRecoveries: get("SELECT count(*) AS n FROM control_recoveries"),
      earliestRunRow: earliest?.id ?? null,
    };
  }
  /** Identify fully settled historical runs eligible for optional pruning. Never deletes. */
  retentionDryRun(): Readonly<{ autoDelete: false; candidates: Array<{ runId: string; reason: string; attempts: number }>; skipped: Array<{ runId: string; reason: string }> }> {
    const candidates: Array<{ runId: string; reason: string; attempts: number }> = [];
    const skipped: Array<{ runId: string; reason: string }> = [];
    for (const run of this.db.prepare("SELECT run_id,owner FROM runs ORDER BY rowid").all() as Array<{ run_id: string; owner: string | null }>) {
      if (run.owner) { skipped.push({ runId: run.run_id, reason: "run still controlled" }); continue; }
      const active = (this.db.prepare("SELECT count(*) AS n FROM attempts WHERE run_id=? AND (stopped=0 OR state IN ('reserved','running','unknown','blocked'))").get(run.run_id) as any).n;
      if (active) { skipped.push({ runId: run.run_id, reason: "active, unstopped or unresolved attempt" }); continue; }
      const wakes = (this.db.prepare("SELECT count(*) AS n FROM wakes WHERE run_id=? AND state IN ('pending','claimed')").get(run.run_id) as any).n;
      if (wakes) { skipped.push({ runId: run.run_id, reason: "pending or claimed wake" }); continue; }
      const unconsumed = (this.db.prepare("SELECT count(*) AS n FROM receipts r JOIN attempts a USING(dispatch_id) WHERE a.run_id=? AND r.consumed=0").get(run.run_id) as any).n;
      if (unconsumed) { skipped.push({ runId: run.run_id, reason: "unconsumed receipt" }); continue; }
      const workflows = this.db.prepare("SELECT state FROM workflows WHERE run_id=?").all(run.run_id) as Array<{ state: string }>;
      let openWorkflow = false;
      for (const row of workflows) {
        try {
          const state = JSON.parse(row.state) as any;
          if (state?.goal && !state.goal.completed && !state.stopped) { openWorkflow = true; break; }
          if (state?.swarm && state.swarm.state !== "closed" && state.mode !== "solo") { openWorkflow = true; break; }
        } catch { openWorkflow = true; break; }
      }
      if (openWorkflow) { skipped.push({ runId: run.run_id, reason: "open workflow object" }); continue; }
      const attempts = (this.db.prepare("SELECT count(*) AS n FROM attempts WHERE run_id=?").get(run.run_id) as any).n as number;
      candidates.push({ runId: run.run_id, reason: "all attempts stopped and settled, receipts consumed, no pending wakes or open workflows", attempts });
    }
    return { autoDelete: false, candidates, skipped };
  }
  /** Consistent SQLite online backup (VACUUM INTO snapshot including WAL). Requires explicit stop confirmation. */
  backupTo(targetPath: string, options: { confirmStopped: boolean }): Readonly<{ path: string; integrity: string; stats: Readonly<Record<string, unknown>> }> {
    text(targetPath, "backup path");
    if (options?.confirmStopped !== true) throw new Error("backup requires explicit confirmStopped: writers must be stopped first");
    if (existsSync(targetPath)) throw new Error("backup target already exists");
    const active = (this.db.prepare("SELECT count(*) AS n FROM attempts WHERE stopped=0").get() as any).n as number;
    if (active > 0) throw new Error("cannot backup while attempts are not confirmed stopped");
    const quoted = targetPath.replace(/'/g, "''");
    this.db.exec(`VACUUM INTO '${quoted}'`);
    const check = new (getDatabaseSync())(targetPath, { readOnly: true });
    try {
      const result = check.prepare("PRAGMA integrity_check").get() as { integrity_check?: string };
      const integrity = result?.integrity_check ?? "unknown";
      if (integrity !== "ok") { try { check.close(); } catch { /* ignore */ } throw new Error(`backup integrity check failed: ${integrity}`); }
    } finally { try { check.close(); } catch { /* ignore */ } }
    return { path: targetPath, integrity: "ok", stats: this.stats() };
  }
}
