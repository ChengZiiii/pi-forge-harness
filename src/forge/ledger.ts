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
export type Reservation = { runId: string; taskId: string; attempt: number; dispatchId: string; generation: number; requestId?: string; requestDigest?: string };

/** Current durable schema version. Version 3 separates resource-claim release from attempt stop eligibility. */
export const LEDGER_SCHEMA_VERSION = 3;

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

export type LedgerOptions = { migrationBackupPath?: string; migrationFault?: string; now?: () => number };
export type DecisionInput = { decisionId: string; workflowId: string; action: string; scope: string; digest: string; shownVersion: string; session: string; source: string; expiresAt?: number };

/** All participants must use the same database. No expiry implies no unsafe lock stealing. */
export class ForgeLedger {
  private db: DatabaseSyncType;
  private controls = new Map<string, { owner: string; generation: number }>();
  private version = LEDGER_SCHEMA_VERSION;
  private diagnosticOnly = false;
  private migrationBackup?: string;
  private nowFn: () => number;
  constructor(filename: string, options: LedgerOptions = {}) {
    this.nowFn = options.now ?? (() => Date.now());
    const fresh = !existsSync(filename) || statSync(filename).size === 0;
    if (fresh) {
      this.db = new (getDatabaseSync())(filename);
      this.db.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;");
      try {
        this.tx(() => { this.applySchema(); this.writeSchemaVersion(); });
        this.db.exec("PRAGMA journal_mode=WAL;");
      } catch (error) { try { this.db.close(); } catch { /* ignore */ } throw error; }
      this.repairWakes();
      return;
    }
    const probe = new (getDatabaseSync())(filename, { readOnly: true });
    let version = 0;
    let migrationBackup: string | undefined;
    try {
      const tables = (probe.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map(row => row.name);
      if (tables.includes("meta")) {
        const row = probe.prepare("SELECT value FROM meta WHERE key='schema_version'").get() as { value?: string } | undefined;
        if (row?.value !== undefined) {
          const parsed = Number(row.value);
          if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error("invalid ledger schema version");
          version = parsed;
        }
      }
      if (version > LEDGER_SCHEMA_VERSION) {
        this.db = probe;
        this.version = version;
        this.diagnosticOnly = true;
        return;
      }
      if (version === 0) {
        if (!tables.includes("attempts")) throw new Error("unsupported legacy ledger: missing attempts table");
        const active = (probe.prepare("SELECT count(*) AS n FROM attempts WHERE stopped=0").get() as { n: number }).n;
        if (active > 0) throw new Error(`legacy ledger has ${active} unstopped attempt(s); preserving state without migration`);
      }
      if (version < LEDGER_SCHEMA_VERSION) {
        const target = options.migrationBackupPath ?? `${filename}.backup-v${version}-${this.nowFn()}-${process.pid}.sqlite`;
        if (existsSync(target)) throw new Error("migration backup target already exists");
        try {
          probe.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
        } catch (error) {
          throw new Error(`migration backup failed: ${error instanceof Error ? error.message : String(error)}`);
        }
        const check = new (getDatabaseSync())(target, { readOnly: true });
        try {
          const integrity = (check.prepare("PRAGMA integrity_check").get() as { integrity_check?: string })?.integrity_check;
          if (integrity !== "ok") throw new Error(`migration backup integrity check failed: ${integrity ?? "unknown"}`);
        } finally { try { check.close(); } catch { /* ignore */ } }
        migrationBackup = target;
      }
    } catch (error) {
      try { probe.close(); } catch { /* ignore */ }
      throw error;
    }
    probe.close();
    this.migrationBackup = migrationBackup;
    this.db = new (getDatabaseSync())(filename);
    this.db.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;");
    if (version === LEDGER_SCHEMA_VERSION) {
      // Idempotent additive columns for existing current-version ledgers.
      this.tx(() => this.applySchema());
    }
    if (version < LEDGER_SCHEMA_VERSION) {
      try {
        this.tx(() => {
          this.applySchema();
          if (options.migrationFault === "after-schema") throw new Error("injected migration fault");
          this.writeSchemaVersion();
          this.db.prepare("INSERT OR IGNORE INTO meta(key,value) VALUES('migrated_from',?)").run(String(version));
          if (this.migrationBackup) this.db.prepare("INSERT OR IGNORE INTO meta(key,value) VALUES('migration_backup',?)").run(this.migrationBackup);
        });
      } catch (error) { try { this.db.close(); } catch { /* ignore */ } throw error; }
    }
    this.db.exec("PRAGMA journal_mode=WAL;");
    this.repairWakes();
  }
  private applySchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS runs(run_id TEXT PRIMARY KEY, project TEXT NOT NULL, parent_session TEXT NOT NULL, generation INTEGER NOT NULL DEFAULT 0, owner TEXT);
      CREATE TABLE IF NOT EXISTS attempts(dispatch_id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(run_id), task_id TEXT NOT NULL, attempt INTEGER NOT NULL, generation INTEGER NOT NULL, child_id TEXT UNIQUE, state TEXT NOT NULL, stopped INTEGER NOT NULL DEFAULT 0, claims_released INTEGER NOT NULL DEFAULT 0, accepted INTEGER NOT NULL DEFAULT 0, evidence TEXT, bash_evidence TEXT NOT NULL DEFAULT '[]', unknown_since INTEGER, stop_evidence TEXT, observation_reason TEXT, observation_state TEXT, accepted_by_run TEXT, accepted_by_generation INTEGER, request_id TEXT, scope_root TEXT, unknown_write INTEGER NOT NULL DEFAULT 0, auto_task INTEGER NOT NULL DEFAULT 0, UNIQUE(run_id,task_id,attempt));
      CREATE TABLE IF NOT EXISTS claims(dispatch_id TEXT NOT NULL REFERENCES attempts(dispatch_id), path TEXT NOT NULL, mode TEXT NOT NULL, PRIMARY KEY(dispatch_id,path));
      CREATE TABLE IF NOT EXISTS bash_lifecycle(dispatch_id TEXT NOT NULL REFERENCES attempts(dispatch_id), tool_call_id TEXT NOT NULL, task_id TEXT, phase TEXT NOT NULL, status TEXT NOT NULL, exit_code INTEGER, root_exit_observed INTEGER NOT NULL DEFAULT 0, reason TEXT, updated_at INTEGER NOT NULL, PRIMARY KEY(dispatch_id,tool_call_id));
      CREATE TABLE IF NOT EXISTS receipts(receipt_id TEXT PRIMARY KEY, dispatch_id TEXT NOT NULL UNIQUE REFERENCES attempts(dispatch_id), result TEXT NOT NULL, consumed INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS wakes(run_id TEXT NOT NULL REFERENCES runs(run_id), wake_id TEXT NOT NULL, state TEXT NOT NULL, generation INTEGER, reason TEXT, updated_at INTEGER, PRIMARY KEY(run_id,wake_id));
      CREATE TABLE IF NOT EXISTS tasks(run_id TEXT NOT NULL REFERENCES runs(run_id), task_id TEXT NOT NULL, definition TEXT NOT NULL, PRIMARY KEY(run_id,task_id));
      CREATE TABLE IF NOT EXISTS checkpoints(run_id TEXT NOT NULL REFERENCES runs(run_id), task_id TEXT NOT NULL, checkpoint_id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(run_id,task_id,checkpoint_id), FOREIGN KEY(run_id,task_id) REFERENCES tasks(run_id,task_id));
      CREATE TABLE IF NOT EXISTS control_recoveries(run_id TEXT NOT NULL, old_owner TEXT NOT NULL, old_generation INTEGER NOT NULL, new_owner TEXT NOT NULL, evidence TEXT NOT NULL, recovered_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS workflows(run_id TEXT NOT NULL REFERENCES runs(run_id), session_id TEXT NOT NULL, object_id TEXT NOT NULL, state TEXT NOT NULL, workflow_id TEXT, state_version INTEGER NOT NULL DEFAULT 0, created_at INTEGER, updated_at INTEGER, PRIMARY KEY(run_id,session_id,object_id));
      CREATE TABLE IF NOT EXISTS workflow_transfers(transfer_id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL, project TEXT NOT NULL, object_id TEXT NOT NULL, from_run_id TEXT NOT NULL, from_session TEXT NOT NULL, from_generation INTEGER NOT NULL, to_run_id TEXT NOT NULL, to_session TEXT NOT NULL, to_generation INTEGER, evidence TEXT NOT NULL, transferred_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS request_intents(run_id TEXT NOT NULL, request_id TEXT NOT NULL, digest TEXT NOT NULL, task_id TEXT NOT NULL, dispatch_id TEXT, state TEXT NOT NULL, reason TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(run_id,request_id));
      CREATE TABLE IF NOT EXISTS decisions(decision_id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL, action TEXT NOT NULL, scope TEXT NOT NULL, digest TEXT NOT NULL, shown_version TEXT NOT NULL, session_id TEXT NOT NULL, run_id TEXT NOT NULL, generation INTEGER NOT NULL, source TEXT NOT NULL, consumed INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, consumed_at INTEGER, expires_at INTEGER);
      CREATE TABLE IF NOT EXISTS session_modes(project TEXT NOT NULL, session_id TEXT NOT NULL, mode TEXT NOT NULL, epoch INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL, selected_object TEXT, corrupt INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(project,session_id));
      CREATE TABLE IF NOT EXISTS messages(message_id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(run_id), parent_session TEXT NOT NULL, direction TEXT NOT NULL, sender_instance TEXT NOT NULL, call_key TEXT NOT NULL, payload_hash TEXT NOT NULL, seq INTEGER NOT NULL, agent_id TEXT NOT NULL, attempt INTEGER NOT NULL, phase TEXT NOT NULL, delivery TEXT, in_reply_to TEXT, successor_agent_id TEXT, reason TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(run_id,direction,sender_instance,call_key), UNIQUE(run_id,direction,agent_id,attempt,seq));
      CREATE TABLE IF NOT EXISTS continuation_claims(run_id TEXT NOT NULL REFERENCES runs(run_id), predecessor_id TEXT NOT NULL, successor_id TEXT NOT NULL, kind TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(run_id,predecessor_id));
      CREATE INDEX IF NOT EXISTS idx_messages_run_agent_attempt ON messages(run_id,direction,agent_id,attempt,seq);
      CREATE INDEX IF NOT EXISTS idx_messages_run_phase ON messages(run_id,phase);
      CREATE INDEX IF NOT EXISTS idx_attempts_run_state ON attempts(run_id,state,stopped);
      CREATE INDEX IF NOT EXISTS idx_claims_dispatch ON claims(dispatch_id);
      CREATE INDEX IF NOT EXISTS idx_receipts_dispatch ON receipts(dispatch_id);
      CREATE INDEX IF NOT EXISTS idx_wakes_run_state ON wakes(run_id,state);
      CREATE INDEX IF NOT EXISTS idx_workflows_run_session ON workflows(run_id,session_id);
      CREATE INDEX IF NOT EXISTS idx_transfers_workflow ON workflow_transfers(workflow_id,transferred_at);
    `);
    const ensureColumn = (table: string, column: string, definition: string) => {
      if (!(this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some(c => c.name === column)) {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
      }
    };
    ensureColumn("attempts", "claims_released", "INTEGER NOT NULL DEFAULT 0");
    ensureColumn("attempts", "bash_evidence", "TEXT NOT NULL DEFAULT '[]'");
    ensureColumn("attempts", "stop_evidence", "TEXT");
    ensureColumn("attempts", "observation_reason", "TEXT");
    ensureColumn("attempts", "observation_state", "TEXT");
    ensureColumn("attempts", "accepted_by_run", "TEXT");
    ensureColumn("attempts", "accepted_by_generation", "INTEGER");
    ensureColumn("attempts", "request_id", "TEXT");
    ensureColumn("attempts", "scope_root", "TEXT");
    ensureColumn("attempts", "unknown_write", "INTEGER NOT NULL DEFAULT 0");
    ensureColumn("attempts", "auto_task", "INTEGER NOT NULL DEFAULT 0");
    ensureColumn("runs", "owner", "TEXT");
    ensureColumn("workflows", "workflow_id", "TEXT");
    ensureColumn("workflows", "state_version", "INTEGER NOT NULL DEFAULT 0");
    ensureColumn("workflows", "created_at", "INTEGER");
    ensureColumn("workflows", "updated_at", "INTEGER");
    ensureColumn("decisions", "expires_at", "INTEGER");
    ensureColumn("session_modes", "selected_object", "TEXT");
    ensureColumn("session_modes", "corrupt", "INTEGER NOT NULL DEFAULT 0");
    ensureColumn("wakes", "reason", "TEXT");
    ensureColumn("wakes", "updated_at", "INTEGER");
    this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_attempts_active_task ON attempts(run_id,task_id) WHERE stopped=0");
    for (const row of this.db.prepare("SELECT run_id,session_id,object_id FROM workflows WHERE workflow_id IS NULL").all() as Array<{ run_id: string; session_id: string; object_id: string }>) {
      const workflowId = createHash("sha256").update(JSON.stringify([row.run_id, row.session_id, row.object_id])).digest("hex");
      this.db.prepare("UPDATE workflows SET workflow_id=?, state_version=COALESCE(state_version,0), created_at=COALESCE(created_at,?), updated_at=COALESCE(updated_at,?) WHERE run_id=? AND session_id=? AND object_id=?").run(workflowId, this.nowFn(), this.nowFn(), row.run_id, row.session_id, row.object_id);
    }
  }
  private writeSchemaVersion(): void {
    this.db.prepare("INSERT INTO meta(key,value) VALUES('schema_version',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(String(LEDGER_SCHEMA_VERSION));
  }
  private repairWakes(): void {
    // Repair only unclaimed historical wakes; a claimed wake still requires
    // observation of its matching host message to establish delivery.
    this.db.exec(`UPDATE wakes SET state='settled' WHERE state='pending' AND EXISTS (
      SELECT 1 FROM receipts r JOIN attempts a ON a.dispatch_id=r.dispatch_id
      WHERE r.receipt_id=wakes.wake_id AND a.run_id=wakes.run_id AND r.consumed=1
    )`);
  }
  /** Read-only schema diagnostics, including unsupported future versions. */
  schemaDiagnostics(): Readonly<{ version: number; supportedVersion: number; readOnly: boolean; migrationBackup: string | null }> {
    return { version: this.version, supportedVersion: LEDGER_SCHEMA_VERSION, readOnly: this.diagnosticOnly, migrationBackup: this.migrationBackup ?? null };
  }
  private writable(): void {
    if (this.diagnosticOnly) throw new Error(`unsupported ledger schema version ${this.version} (supported ${LEDGER_SCHEMA_VERSION}); read-only diagnostics only`);
  }
  close(): void { this.db.close(); }
  private now(): number { return this.nowFn(); }
  workflowBind(runId: string, generation: number, session: string, object: string, state: string): void {
    this.writable(); text(session, "session"); text(object, "object"); text(state, "state");
    this.tx(() => {
      this.controller(runId, generation);
      const now = this.now();
      const workflowId = createHash("sha256").update(JSON.stringify([runId, session, object, now, Math.random()])).digest("hex");
      this.db.prepare("INSERT INTO workflows(run_id,session_id,object_id,state,workflow_id,state_version,created_at,updated_at) VALUES(?,?,?,?,?,1,?,?)").run(runId, session, object, state, workflowId, now, now);
    });
  }
  workflowReplace(runId: string, generation: number, session: string, object: string, expectedState: string, state: string): void {
    this.writable(); text(state, "state");
    this.tx(() => {
      this.controller(runId, generation);
      const result = this.db.prepare("UPDATE workflows SET state=?,state_version=state_version+1,updated_at=? WHERE run_id=? AND session_id=? AND object_id=? AND state=?").run(state, this.now(), runId, session, object, expectedState);
      if (result.changes !== 1) throw new Error("stale or missing workflow state");
    });
  }
  /** Atomically transfer a workflow object to the target session's stable run. */
  handoffWorkflow(runId: string, generation: number, session: string, object: string, expectedState: string, targetSession: string, state: string, evidence = "workflow handoff", options: { fault?: string } = {}): void {
    this.writable();
    text(session, "session"); text(object, "object"); text(targetSession, "target session"); text(state, "state"); text(evidence, "handoff evidence");
    if (targetSession === session) throw new Error("invalid handoff target");
    const parsed = JSON.parse(state) as { session?: unknown; object?: unknown };
    if (parsed.session !== targetSession || parsed.object !== object) throw new Error("handoff state mismatch");
    this.tx(() => {
      this.controller(runId, generation);
      const run = this.db.prepare("SELECT project FROM runs WHERE run_id=?").get(runId) as { project: string } | undefined;
      if (!run) throw new Error("unknown run");
      const source = this.db.prepare("SELECT state,workflow_id,state_version,created_at FROM workflows WHERE run_id=? AND session_id=? AND object_id=?").get(runId, session, object) as { state: string; workflow_id: string; state_version: number; created_at: number } | undefined;
      if (!source || source.state !== expectedState) throw new Error("stale or missing workflow state");
      const active = (this.db.prepare("SELECT count(*) AS n FROM attempts WHERE run_id=? AND stopped=0 AND (task_id=? OR task_id LIKE ?)").get(runId, JSON.stringify([object]), `[${JSON.stringify(object)},%`) as { n: number }).n;
      if (active > 0) throw new Error("workflow has active or unstopped attempts; handoff refused");
      const targetRunId = runIdFor(run.project, targetSession);
      if (targetRunId === runId) throw new Error("invalid handoff target");
      const targetRun = this.db.prepare("SELECT project,parent_session,generation FROM runs WHERE run_id=?").get(targetRunId) as { project: string; parent_session: string; generation: number } | undefined;
      if (!targetRun) this.db.prepare("INSERT INTO runs(run_id,project,parent_session) VALUES(?,?,?)").run(targetRunId, run.project, targetSession);
      else if (targetRun.project !== run.project || targetRun.parent_session !== targetSession) throw new Error("handoff run scope mismatch");
      const existing = this.db.prepare("SELECT 1 FROM workflows WHERE run_id=? AND session_id=? AND object_id=?").get(targetRunId, targetSession, object);
      if (existing) throw new Error("handoff target already has workflow object");
      const now = this.now();
      this.db.prepare("DELETE FROM workflows WHERE run_id=? AND session_id=? AND object_id=?").run(runId, session, object);
      if (options.fault === "after-delete") throw new Error("injected handoff fault");
      this.db.prepare("INSERT INTO workflows(run_id,session_id,object_id,state,workflow_id,state_version,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)").run(targetRunId, targetSession, object, state, source.workflow_id, source.state_version + 1, source.created_at, now);
      this.db.prepare("INSERT INTO workflow_transfers(transfer_id,workflow_id,project,object_id,from_run_id,from_session,from_generation,to_run_id,to_session,to_generation,evidence,transferred_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)").run(`t-${now}-${Math.random().toString(16).slice(2)}`, source.workflow_id, run.project, object, runId, session, generation, targetRunId, targetSession, targetRun?.generation ?? 0, evidence, now);
    });
  }
  /** Stable workflow metadata for project/object and historical transfer lineage. */
  workflowIdentity(runId: string, session: string, object: string): Readonly<{ workflow_id: string; state_version: number; created_at: number | null; updated_at: number | null }> | undefined {
    return this.db.prepare("SELECT workflow_id,state_version,created_at,updated_at FROM workflows WHERE run_id=? AND session_id=? AND object_id=?").get(runId, session, object) as any;
  }
  workflowTransfers(workflowId: string): ReadonlyArray<Record<string, unknown>> {
    return this.db.prepare("SELECT * FROM workflow_transfers WHERE workflow_id=? ORDER BY transferred_at,rowid").all(workflowId) as Array<Record<string, unknown>>;
  }
  private hasTransferChain(fromRunId: string, object: string, targetRunId: string): boolean {
    const current = this.db.prepare("SELECT workflow_id FROM workflows WHERE run_id=? AND object_id=?").get(targetRunId, object) as { workflow_id?: string } | undefined;
    if (!current?.workflow_id) return false;
    const transfers = this.db.prepare("SELECT workflow_id,from_run_id,to_run_id,to_session FROM workflow_transfers WHERE object_id=? AND workflow_id=? ORDER BY transferred_at,rowid").all(object, current.workflow_id) as Array<{ workflow_id: string; from_run_id: string; to_run_id: string; to_session: string }>;
    const reachable = new Set<string>([fromRunId]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const transfer of transfers) {
        if (!reachable.has(transfer.from_run_id) || reachable.has(transfer.to_run_id)) continue;
        const target = this.db.prepare("SELECT project,parent_session,run_id FROM runs WHERE run_id=?").get(transfer.to_run_id) as { project: string; parent_session: string } | undefined;
        if (!target || target.parent_session !== transfer.to_session) continue;
        reachable.add(transfer.to_run_id); changed = true;
      }
    }
    return reachable.has(targetRunId);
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
  /** Bounded read-only snapshot for overview summaries: checks size before loading rows. */
  workflowSnapshotBounded(
    runId: string,
    generation: number,
    session: string,
    limits: { maxObjects: number; maxBytes: number },
  ): string[] {
    if (
      !limits ||
      !Number.isSafeInteger(limits.maxObjects) ||
      limits.maxObjects < 0 ||
      !Number.isSafeInteger(limits.maxBytes) ||
      limits.maxBytes < 0
    ) {
      throw new Error("workflow snapshot limits must be non-negative safe integers");
    }
    this.workflowScope(runId, generation, session);
    const measure = (): { count: number; bytes: number } => {
      const totals = this.db.prepare(
        "SELECT COUNT(*) AS count, COALESCE(SUM(LENGTH(CAST(state AS BLOB))),0) AS bytes FROM workflows WHERE run_id=? AND session_id=?",
      ).get(runId, session) as { count: number; bytes: number } | undefined;
      const count = Number(totals?.count ?? 0);
      const bytes = Number(totals?.bytes ?? 0);
      if (!Number.isSafeInteger(count) || count < 0 || !Number.isSafeInteger(bytes) || bytes < 0) {
        throw new Error("workflow snapshot size is unavailable");
      }
      return { count, bytes };
    };
    const initial = measure();
    if (initial.count > limits.maxObjects || initial.bytes > limits.maxBytes) {
      throw new Error(`workflow snapshot exceeds read budget (${initial.count} objects, ${initial.bytes} bytes)`);
    }
    this.controller(runId, generation);
    const rows = this.db.prepare(
      "SELECT state FROM workflows WHERE run_id=? AND session_id=? ORDER BY object_id LIMIT ?",
    ).all(runId, session, limits.maxObjects) as Array<{ state: string }>;
    this.controller(runId, generation);
    const final = measure();
    const selectedBytes = rows.reduce((sum, row) => sum + Buffer.byteLength(String(row.state), "utf8"), 0);
    if (
      rows.length !== initial.count ||
      final.count !== initial.count ||
      final.bytes !== initial.bytes ||
      selectedBytes !== initial.bytes ||
      selectedBytes > limits.maxBytes
    ) {
      throw new Error("workflow snapshot changed during bounded read");
    }
    return rows.map(row => row.state);
  }
  private controller(runId: string, generation?: number): void {
    const control = this.controls.get(runId);
    const run: any = this.db.prepare("SELECT owner,generation FROM runs WHERE run_id=?").get(runId);
    if (!control || !run || run.owner !== control.owner || run.generation !== control.generation || (generation !== undefined && generation !== control.generation)) throw new Error("stale generation or no control");
  }
  acquireControl(runId: string, owner: string): number {
    this.writable(); text(runId, "run"); text(owner, "owner");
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
    this.writable();
    this.tx(() => {
      this.controller(runId, generation);
      if (this.controls.get(runId)?.owner !== owner) throw new Error("owner mismatch");
      this.db.prepare("UPDATE runs SET owner=NULL WHERE run_id=?").run(runId);
    });
    this.controls.delete(runId);
  }
  /** Only after independent verification that the previous controller cannot act. */
  recoverControl(runId: string, expectedOwner: string, expectedGeneration: number, newOwner: string, evidence: string): number {
    this.writable();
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
    this.writable(); text(wakeId, "wake");
    return this.tx(() => { this.controller(runId, generation); return this.db.prepare("INSERT OR IGNORE INTO wakes(run_id,wake_id,state,reason,updated_at) VALUES(?,?,'pending',NULL,?)").run(runId,wakeId,this.now()).changes === 1; });
  }
  claimWake(runId: string, generation: number, wakeId: string): boolean {
    this.writable(); text(wakeId, "wake");
    return this.tx(() => { this.controller(runId, generation); return this.db.prepare("UPDATE wakes SET state='claimed',generation=?,updated_at=? WHERE run_id=? AND wake_id=? AND state='pending'").run(generation,this.now(),runId,wakeId).changes === 1; });
  }
  settleWake(runId: string, generation: number, wakeId: string): boolean {
    this.writable(); text(wakeId, "wake");
    return this.tx(() => { this.controller(runId, generation); return this.db.prepare("UPDATE wakes SET state='settled',reason=NULL,updated_at=? WHERE run_id=? AND wake_id=? AND state='claimed' AND generation=?").run(this.now(),runId,wakeId,generation).changes === 1; });
  }
  /** Return a claim to pending when the controller cannot yet act. */
  releaseWake(runId: string, generation: number, wakeId: string): boolean {
    this.writable(); text(wakeId, "wake");
    return this.tx(() => { this.controller(runId, generation); return this.db.prepare("UPDATE wakes SET state='pending',generation=NULL,reason=NULL,updated_at=? WHERE run_id=? AND wake_id=? AND state='claimed' AND generation=?").run(this.now(),runId, wakeId, generation).changes === 1; });
  }
  /** Persist the observed/diagnostic reason for a pending or claimed wake. */
  setWakeReason(runId: string, generation: number, wakeId: string, reason: string | null): boolean {
    this.writable(); text(wakeId, "wake");
    if (reason !== null) text(reason, "wake reason");
    return this.tx(() => {
      this.controller(runId, generation);
      return this.db.prepare("UPDATE wakes SET reason=?,updated_at=? WHERE run_id=? AND wake_id=? AND (state='pending' OR (state='claimed' AND generation=?))").run(reason, this.now(), runId, wakeId, generation).changes === 1;
    });
  }
  /** Durable wake diagnostics, including ambiguous/claimed deliveries awaiting observation. */
  wakeDiagnostics(runId: string): ReadonlyArray<{ wakeId: string; state: "pending" | "claimed" | "settled"; generation: number | null; reason: string | null }> {
    text(runId, "run");
    return (this.db.prepare("SELECT wake_id,state,generation,reason FROM wakes WHERE run_id=? ORDER BY rowid").all(runId) as Array<any>).map(row => ({ wakeId: String(row.wake_id), state: row.state, generation: row.generation, reason: row.reason ?? null }));
  }
  getWake(runId: string, wakeId: string): Readonly<{ state: "pending" | "claimed" | "settled"; generation: number | null }> | undefined {
    text(runId, "run"); text(wakeId, "wake");
    const row = this.db.prepare("SELECT state,generation FROM wakes WHERE run_id=? AND wake_id=?").get(runId, wakeId) as { state: "pending" | "claimed" | "settled"; generation: number | null } | undefined;
    return row && { state: row.state, generation: row.generation };
  }
  pendingWakes(runId: string): string[] {
    return (this.db.prepare("SELECT wake_id FROM wakes WHERE run_id=? AND state='pending' ORDER BY rowid").all(runId) as Array<{wake_id:string}>).map(row => row.wake_id);
  }
  claimedWakes(runId: string): string[] {
    return (this.db.prepare("SELECT wake_id FROM wakes WHERE run_id=? AND state='claimed' ORDER BY rowid").all(runId) as Array<{wake_id:string}>).map(row => row.wake_id);
  }
  defineTask(runId: string, generation: number, taskId: string, definition: string): void {
    this.writable(); text(taskId, "task"); text(definition, "definition");
    this.tx(() => { this.controller(runId, generation); const old: any = this.db.prepare("SELECT definition FROM tasks WHERE run_id=? AND task_id=?").get(runId,taskId); if (old && old.definition !== definition) throw new Error("task definition collision"); if (!old) this.db.prepare("INSERT INTO tasks VALUES(?,?,?)").run(runId,taskId,definition); });
  }
  getTask(runId: string, taskId: string): string | undefined {
    return (this.db.prepare("SELECT definition FROM tasks WHERE run_id=? AND task_id=?").get(runId,taskId) as {definition:string} | undefined)?.definition;
  }
  checkpoint(runId: string, generation: number, taskId: string, checkpointId: string, value: string): void {
    this.writable(); text(taskId, "task"); text(checkpointId, "checkpoint"); text(value, "checkpoint value");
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
    this.writable(); text(scope.runId, "run"); text(scope.project, "project"); text(scope.parentSession, "parent session");
    this.db.prepare("INSERT INTO runs(run_id,project,parent_session) VALUES(?,?,?)").run(scope.runId, scope.project, scope.parentSession);
  }
  /** Open a session's stable run without stealing an existing controller. */
  openRun(scope: RunScope): number {
    this.writable(); text(scope.runId, "run"); text(scope.project, "project"); text(scope.parentSession, "parent session");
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
    this.writable();
    return this.tx(() => {
      this.controller(runId, expected);
      const result = this.db.prepare("UPDATE runs SET generation=generation+1 WHERE run_id=? AND generation=?").run(runId, expected);
      if (result.changes !== 1) throw new Error("stale generation or unknown run");
      // A controller change is not evidence that a child stopped writing.
      this.db.prepare("UPDATE attempts SET state='unknown', unknown_since=COALESCE(unknown_since,?) WHERE run_id=? AND state IN ('reserved','running')").run(Date.now(), runId);
      const orphaned = this.db.prepare("SELECT DISTINCT dispatch_id FROM bash_lifecycle WHERE phase='started' AND dispatch_id IN (SELECT dispatch_id FROM attempts WHERE run_id=?)").all(runId) as Array<{ dispatch_id: string }>;
      for (const row of orphaned) {
        this.db.prepare("UPDATE bash_lifecycle SET phase='settled',status='lost',reason='host restarted before task settlement',root_exit_observed=0,updated_at=? WHERE dispatch_id=? AND phase='started'").run(this.now(), row.dispatch_id);
        this.db.prepare("UPDATE attempts SET claims_released=1,observation_reason=COALESCE(observation_reason,'tracked background task lost on host restart'),observation_state='unknown' WHERE dispatch_id=?").run(row.dispatch_id);
        this.db.prepare("DELETE FROM claims WHERE dispatch_id=?").run(row.dispatch_id);
      }
      this.settleConsumedWakes(runId);
      this.controls.set(runId, { owner: this.controls.get(runId)!.owner, generation: expected + 1 });
      return expected + 1;
    });
  }
  /** Persist a queued request intent before any attempt or file claim exists. */
  queueRequest(runId: string, generation: number, input: { requestId: string; digest: string; taskId: string; reason?: string }): Readonly<{ requestId: string; state: string; dispatchId: string | null; created: boolean }> {
    this.writable(); text(runId, "run"); text(input.requestId, "request"); text(input.digest, "request digest"); text(input.taskId, "task");
    return this.tx(() => {
      this.controller(runId, generation);
      const existing = this.db.prepare("SELECT * FROM request_intents WHERE run_id=? AND request_id=?").get(runId, input.requestId) as any;
      if (existing) {
        if (existing.digest !== input.digest || existing.task_id !== input.taskId) throw new Error("request conflict");
        return { requestId: input.requestId, state: existing.state, dispatchId: existing.dispatch_id ?? null, created: false };
      }
      const now = this.now();
      this.db.prepare("INSERT INTO request_intents(run_id,request_id,digest,task_id,state,reason,created_at,updated_at) VALUES(?,?,?,?,'queued',?,?,?)").run(runId, input.requestId, input.digest, input.taskId, input.reason ?? "queued", now, now);
      return { requestId: input.requestId, state: "queued", dispatchId: null, created: true };
    });
  }
  getRequest(runId: string, requestId: string): Readonly<Record<string, unknown>> | undefined {
    text(runId, "run"); text(requestId, "request");
    return this.db.prepare("SELECT request_id,digest,task_id,dispatch_id,state,reason,updated_at FROM request_intents WHERE run_id=? AND request_id=?").get(runId, requestId) as any;
  }
  private updateRequestState(runId: string, requestId: string | null | undefined, state: string, dispatchId?: string, reason?: string): void {
    if (!requestId) return;
    this.db.prepare("UPDATE request_intents SET state=?,dispatch_id=COALESCE(?,dispatch_id),reason=COALESCE(?,reason),updated_at=? WHERE run_id=? AND request_id=?").run(state, dispatchId ?? null, reason ?? null, this.now(), runId, requestId);
  }
  /** Persist a terminal/wait state for a request intent under current control. */
  transitionRequest(runId: string, generation: number, requestId: string, state: string, reason?: string): Readonly<Record<string, unknown>> {
    this.writable(); text(runId, "run"); text(requestId, "request"); text(state, "state");
    return this.tx(() => {
      this.controller(runId, generation);
      const result = this.db.prepare("UPDATE request_intents SET state=?,reason=COALESCE(?,reason),updated_at=? WHERE run_id=? AND request_id=?").run(state, reason ?? null, this.now(), runId, requestId);
      if (result.changes !== 1) throw new Error("unknown request");
      return this.getRequest(runId, requestId)!;
    });
  }
  reserve(identity: Reservation, claims: Claim[], scope: { workspaceRoot?: string; unknownWrite?: boolean; autoTask?: boolean } = {}): void {
    this.writable(); text(identity.runId, "run"); text(identity.taskId, "task"); text(identity.dispatchId, "dispatch");
    if (!Array.isArray(claims)) throw new Error("invalid reservation");
    const scopeRoot = scope.workspaceRoot ? canonicalClaimPath(scope.workspaceRoot) : null;
    const unknownWrite = scope.unknownWrite === true;
    const autoTask = scope.autoTask === true;
    if (!Number.isSafeInteger(identity.attempt) || identity.attempt < 1 || !Number.isSafeInteger(identity.generation) || identity.generation < 0) throw new Error("invalid reservation");
    const order = { read: 0, write: 1, exclusive: 2 } as const;
    const merged = new Map<string, Claim["mode"]>();
    for (const c of claims) {
      if (!["read", "write", "exclusive"].includes(c.mode)) throw new Error("invalid claim mode");
      const canonical = canonicalClaimPath(c.path);
      const prior = merged.get(canonical);
      if (!prior || order[c.mode] > order[prior]) merged.set(canonical, c.mode);
    }
    const normalized = [...merged].map(([pathValue, mode]) => ({ path: pathValue, mode }));
    this.tx(() => {
      this.controller(identity.runId, identity.generation);
      const run: any = this.db.prepare("SELECT generation FROM runs WHERE run_id=?").get(identity.runId);
      if (!run || run.generation !== identity.generation) throw new Error("stale generation or unknown run");
      let intent: any;
      if (identity.requestId) {
        text(identity.requestId, "request");
        intent = this.db.prepare("SELECT * FROM request_intents WHERE run_id=? AND request_id=?").get(identity.runId, identity.requestId);
        if (!intent) {
          const digest = identity.requestDigest ?? createHash("sha256").update(JSON.stringify([identity.taskId, identity.dispatchId])).digest("hex");
          const now = this.now();
          this.db.prepare("INSERT INTO request_intents(run_id,request_id,digest,task_id,state,reason,created_at,updated_at) VALUES(?,?,?,?,'queued','admitted directly',?,?)").run(identity.runId, identity.requestId, digest, identity.taskId, now, now);
          intent = this.db.prepare("SELECT * FROM request_intents WHERE run_id=? AND request_id=?").get(identity.runId, identity.requestId);
        }
        if (identity.requestDigest && intent.digest !== identity.requestDigest) throw new Error("request conflict");
        if (intent.task_id !== identity.taskId) throw new Error("request conflict");
        if (intent.dispatch_id) throw new Error("request already reserved");
      }
      const previous: any = this.db.prepare("SELECT state,stopped FROM attempts WHERE run_id=? AND task_id=? ORDER BY attempt DESC LIMIT 1").get(identity.runId, identity.taskId);
      if (previous && (!previous.stopped || !["reported", "not-started"].includes(previous.state))) throw new Error("previous attempt requires reconciliation");
      const activeRows: any[] = this.db.prepare("SELECT a.dispatch_id,a.scope_root,a.unknown_write,a.auto_task,c.path,c.mode FROM attempts a LEFT JOIN claims c USING(dispatch_id) WHERE a.stopped=0 AND a.claims_released=0").all();
      const active = new Map<string, { scopeRoot: string | null; unknownWrite: boolean; autoTask: boolean; claims: Array<{ path: string; mode: string }> }>();
      for (const row of activeRows) {
        let entry = active.get(row.dispatch_id);
        if (!entry) { entry = { scopeRoot: row.scope_root ?? null, unknownWrite: row.unknown_write === 1, autoTask: row.auto_task === 1, claims: [] }; active.set(row.dispatch_id, entry); }
        if (row.path !== null && row.path !== undefined) entry.claims.push({ path: row.path, mode: row.mode });
      }
      const newWrites = normalized.filter(c => c.mode !== "read");
      for (const other of active.values()) {
        const otherWrites = other.claims.filter(c => c.mode !== "read");
        for (const c of normalized) for (const o of other.claims) if (overlaps(c.path, o.path) && (c.mode !== "read" || o.mode !== "read")) throw new Error("resource conflict");
        const sameWorkspace = !!scopeRoot && !!other.scopeRoot && scopeRoot === other.scopeRoot;
        if (unknownWrite) {
          if (scopeRoot && otherWrites.some(o => overlaps(scopeRoot, o.path))) throw new Error("resource conflict");
          if (sameWorkspace && other.unknownWrite && (autoTask || other.autoTask)) throw new Error("resource conflict");
        }
        if (newWrites.length && other.unknownWrite) {
          if (!other.scopeRoot) throw new Error("resource conflict");
          if (newWrites.some(c => overlaps(c.path, other.scopeRoot!))) throw new Error("resource conflict");
        }
      }
      this.db.prepare("INSERT INTO attempts(dispatch_id,run_id,task_id,attempt,generation,state,request_id,scope_root,unknown_write,auto_task) VALUES(?,?,?,?,?,'reserved',?,?,?,?)").run(identity.dispatchId, identity.runId, identity.taskId, identity.attempt, identity.generation, identity.requestId ?? null, scopeRoot, unknownWrite ? 1 : 0, autoTask ? 1 : 0);
      const insert = this.db.prepare("INSERT INTO claims VALUES(?,?,?)");
      for (const c of normalized) insert.run(identity.dispatchId, c.path, c.mode);
      this.updateRequestState(identity.runId, identity.requestId, "reserved", identity.dispatchId);
    });
  }
  bind(dispatchId: string, generation: number, childId: string): void {
    this.writable(); text(childId, "child");
    this.tx(() => { const r = this.row(dispatchId); this.current(r, generation); if (r.state !== "reserved" || r.child_id) throw new Error("not bindable"); this.db.prepare("UPDATE attempts SET child_id=? WHERE dispatch_id=?").run(childId, dispatchId); });
  }
  start(dispatchId: string, generation: number): void {
    this.writable();
    this.tx(() => { const r = this.row(dispatchId); this.current(r, generation); if (r.state !== "reserved" || !r.child_id) throw new Error("not startable"); this.db.prepare("UPDATE attempts SET state='running' WHERE dispatch_id=?").run(dispatchId); });
  }
  /** Only call when execution is provably not dispatched. */
  notStarted(dispatchId: string, generation: number): void {
    this.writable();
    this.tx(() => { const r = this.row(dispatchId); this.current(r, generation); if (r.state !== "reserved") throw new Error("cannot prove not started"); this.db.prepare("UPDATE attempts SET state='not-started',stopped=1 WHERE dispatch_id=?").run(dispatchId); this.updateRequestState(r.run_id, r.request_id, "not-started"); });
  }
  recordResult(dispatchId: string, generation: number, childId: string, receiptId: string, result: string): boolean {
    this.writable(); text(receiptId, "receipt"); text(childId, "child"); text(result, "result");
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
        this.db.prepare("INSERT OR IGNORE INTO wakes(run_id,wake_id,state,reason,updated_at) VALUES(?,?,'pending',NULL,?)").run(r.run_id, receiptId, this.now());
        this.updateRequestState(r.run_id, r.request_id, "reported");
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
    this.writable();
    return this.tx(() => {
      this.controller(runId);
      const consumed = this.db.prepare("UPDATE receipts SET consumed=1 WHERE receipt_id=? AND consumed=0 AND dispatch_id IN (SELECT dispatch_id FROM attempts WHERE run_id=? AND state='reported')").run(receiptId, runId).changes === 1;
      if (consumed) {
        const now = this.now();
        this.db.prepare("UPDATE wakes SET state='settled',updated_at=? WHERE run_id=? AND wake_id=? AND state='pending'").run(now, runId, receiptId);
        // Goal continuation events tied to a receipt are settled once that
        // receipt is consumed, even if their wake was never submitted while
        // another turn handled the result.
        this.db.prepare("UPDATE wakes SET state='settled',reason=NULL,updated_at=? WHERE run_id=? AND state='pending' AND wake_id LIKE 'goal:%' AND substr(wake_id, length(wake_id)-length(?)+1)=?").run(now, runId, receiptId, receiptId);
      }
      return consumed;
    });
  }
  /** Validate a current controller against an attempt, including a transferred historical attempt. */
  private authorizeAttempt(r: any, generation: number, controllerRunId?: string, requireCurrentAttempt = true): string {
    const controllerRun = controllerRunId ?? r.run_id;
    if (controllerRun === r.run_id) {
      this.controller(r.run_id, generation);
      if (r.current_generation !== generation) throw new Error("stale generation");
      const match = /^\[("(?:[^"\\]|\\.)*"),/.exec(r.task_id);
      if (match) {
        const object = JSON.parse(match[1]) as string;
        const transferredAway = this.db.prepare("SELECT 1 FROM workflow_transfers WHERE from_run_id=? AND object_id=? LIMIT 1").get(r.run_id, object);
        const owned = this.db.prepare("SELECT 1 FROM workflows WHERE run_id=? AND object_id=? LIMIT 1").get(r.run_id, object);
        if (transferredAway && !owned) throw new Error("workflow object was transferred; source controller cannot settle it");
      }
    } else {
      this.controller(controllerRun, generation);
      const match = /^\[("(?:[^"\\]|\\.)*"),/.exec(r.task_id);
      if (!match) throw new Error("historical attempt is not linked to a workflow object");
      const object = JSON.parse(match[1]) as string;
      if (!this.hasTransferChain(r.run_id, object, controllerRun)) throw new Error("historical attempt lacks a verified handoff chain");
    }
    if (requireCurrentAttempt) {
      const newer = this.db.prepare("SELECT dispatch_id FROM attempts WHERE run_id=? AND task_id=? AND attempt>? AND stopped=0 LIMIT 1").get(r.run_id, r.task_id, r.attempt) as { dispatch_id: string } | undefined;
      if (newer) throw new Error("newer attempt is still active");
    }
    return controllerRun;
  }
  accept(dispatchId: string, generation: number, evidence: string[], controllerRunId?: string): void {
    this.writable();
    if (!Array.isArray(evidence) || !evidence.length || evidence.some(e => typeof e !== "string" || !e.trim())) throw new Error("acceptance evidence required");
    this.tx(() => {
      const r = this.row(dispatchId);
      const controllerRun = this.authorizeAttempt(r, generation, controllerRunId);
      if (r.state !== "reported" || r.accepted) throw new Error("not acceptable");
      if (r.stopped !== 1) throw new Error("acceptance requires confirmed stop");
      this.db.prepare("UPDATE attempts SET accepted=1,evidence=?,accepted_by_run=?,accepted_by_generation=? WHERE dispatch_id=?").run(JSON.stringify(evidence), controllerRun, generation, dispatchId);
      this.updateRequestState(r.run_id, r.request_id, "accepted");
    });
  }
  /** Release scheduling/resource claims without declaring the attempt stopped or rework-eligible. */
  releaseClaims(dispatchId: string, evidence: string, controllerRunId?: string, generation?: number): void {
    this.writable(); text(evidence, "claim release evidence");
    this.tx(() => {
      const r = this.row(dispatchId);
      if (controllerRunId !== undefined) {
        if (generation === undefined) throw new Error("controller generation required");
        this.authorizeAttempt(r, generation, controllerRunId, false);
      } else this.controller(r.run_id);
      if (r.claims_released === 1) return;
      this.db.prepare("UPDATE attempts SET claims_released=1,observation_reason=COALESCE(observation_reason,?),observation_state='unknown' WHERE dispatch_id=?").run(evidence, dispatchId);
      this.db.prepare("DELETE FROM claims WHERE dispatch_id=?").run(dispatchId);
      this.db.prepare("UPDATE request_intents SET state='lost',reason=?,updated_at=? WHERE run_id=? AND request_id=? AND state NOT IN ('accepted','reported')").run(evidence, this.now(), r.run_id, r.request_id);
    });
  }
  /** Persist exact, per-call observed root-exit evidence. */
  recordBashLifecycle(dispatchId: string, input: { toolCallId: string; phase: "started" | "settled"; status: string; taskId?: string; exitCode?: number | null; rootExitObserved?: boolean; reason?: string }): void {
    this.writable(); text(input.toolCallId, "Bash tool call id"); text(input.status, "Bash status");
    this.tx(() => {
      const r = this.row(dispatchId); this.current(r, r.current_generation);
      const prior = this.db.prepare("SELECT * FROM bash_lifecycle WHERE dispatch_id=? AND tool_call_id=?").get(dispatchId, input.toolCallId) as any;
      if (prior?.phase === "settled") throw new Error("Bash lifecycle already settled");
      this.db.prepare(`INSERT INTO bash_lifecycle(dispatch_id,tool_call_id,task_id,phase,status,exit_code,root_exit_observed,reason,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(dispatch_id,tool_call_id) DO UPDATE SET task_id=COALESCE(excluded.task_id,bash_lifecycle.task_id),phase=excluded.phase,status=excluded.status,exit_code=excluded.exit_code,root_exit_observed=excluded.root_exit_observed,reason=excluded.reason,updated_at=excluded.updated_at`).run(
        dispatchId, input.toolCallId, input.taskId ?? null, input.phase, input.status, input.exitCode ?? null, input.rootExitObserved ? 1 : 0, input.reason ?? null, this.now());
      if (input.phase === "settled" && input.rootExitObserved) {
        const evidence = (JSON.parse(String(r.bash_evidence ?? "[]")) as Array<{
          toolCallId: string; taskId?: string; status?: string; exitCode?: number | null; rootExitObserved?: boolean;
        }>);
        if (!evidence.some(item => item.toolCallId === input.toolCallId)) {
          evidence.push({ toolCallId: input.toolCallId, taskId: input.taskId, status: input.status, exitCode: input.exitCode ?? null, rootExitObserved: true });
          this.db.prepare("UPDATE attempts SET bash_evidence=? WHERE dispatch_id=?").run(JSON.stringify(evidence), dispatchId);
        }
      }
    });
  }
  bashLifecycle(dispatchId: string): ReadonlyArray<Record<string, unknown>> {
    return this.db.prepare("SELECT tool_call_id,task_id,phase,status,exit_code,root_exit_observed,reason,updated_at FROM bash_lifecycle WHERE dispatch_id=? ORDER BY updated_at,rowid").all(dispatchId) as Array<Record<string, unknown>>;
  }
  /** Caller must have independently verified actual writes have stopped. */
  confirmStopped(dispatchId: string, evidence = "caller verified stopped", controllerRunId?: string, generation?: number): void {
    this.writable(); text(evidence, "stop evidence");
    this.tx(() => {
      const r = this.row(dispatchId);
      if (controllerRunId !== undefined) {
        if (generation === undefined) throw new Error("controller generation required");
        this.authorizeAttempt(r, generation, controllerRunId, false);
      } else this.controller(r.run_id);
      if (r.state === "reserved") throw new Error("use notStarted for reservations");
      this.db.prepare("UPDATE attempts SET stopped=1,stop_evidence=? WHERE dispatch_id=?").run(evidence, dispatchId);
    });
  }
  observeUnknown(dispatchId: string, now = Date.now()): "unknown" | "blocked" {
    this.writable();
    if (!Number.isSafeInteger(now) || now < 0) throw new Error("invalid time");
    return this.tx(() => {
      const r = this.row(dispatchId); this.controller(r.run_id); if (!["reserved", "running", "unknown", "blocked"].includes(r.state)) throw new Error("attempt already settled");
      const since = r.unknown_since ?? now; const state = r.state === "blocked" || now - since >= 60_000 ? "blocked" : "unknown";
      this.db.prepare("UPDATE attempts SET state=?,unknown_since=? WHERE dispatch_id=?").run(state, since, dispatchId); return state;
    });
  }
  /** Persist uncertainty without changing receipt state; elapsed time never unlocks a claim. */
  retainForObservation(dispatchId: string, reason: string, now = Date.now()): void {
    this.writable(); text(reason, "observation reason");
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
  /** Persist an idempotent decision keyed by workflow, version, digest and trusted source. */
  recordDecision(runId: string, generation: number, input: DecisionInput): Readonly<{ created: boolean; decisionId: string }> {
    this.writable();
    for (const [key, value] of Object.entries(input)) text(String(value), key);
    return this.tx(() => {
      this.controller(runId, generation);
      const prior = this.db.prepare("SELECT * FROM decisions WHERE decision_id=?").get(input.decisionId) as any;
      if (prior) {
        if (prior.workflow_id !== input.workflowId || prior.action !== input.action || prior.scope !== input.scope || prior.digest !== input.digest || prior.shown_version !== input.shownVersion || prior.session_id !== input.session || prior.run_id !== runId || prior.source !== input.source || (prior.expires_at ?? undefined) !== input.expiresAt) throw new Error("decision collision");
        return { created: false, decisionId: input.decisionId };
      }
      if (input.expiresAt !== undefined && (!Number.isSafeInteger(input.expiresAt) || input.expiresAt <= this.now())) throw new Error("decision already expired");
      this.db.prepare("INSERT INTO decisions(decision_id,workflow_id,action,scope,digest,shown_version,session_id,run_id,generation,source,consumed,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,0,?,?)").run(input.decisionId, input.workflowId, input.action, input.scope, input.digest, input.shownVersion, input.session, runId, generation, input.source, this.now(), input.expiresAt ?? null);
      return { created: true, decisionId: input.decisionId };
    });
  }
  /** Consume a decision at most once, revalidating workflow/version/digest/session under current control. */
  consumeDecision(runId: string, generation: number, decisionId: string, expected: { workflowId: string; action: string; digest: string; shownVersion: string; session: string }): boolean {
    this.writable();
    return this.tx(() => {
      this.controller(runId, generation);
      const row = this.db.prepare("SELECT * FROM decisions WHERE decision_id=?").get(decisionId) as any;
      if (!row) return false;
      if (row.workflow_id !== expected.workflowId || row.action !== expected.action || row.digest !== expected.digest || row.shown_version !== expected.shownVersion || row.session_id !== expected.session) return false;
      if (row.consumed) return false;
      if (row.expires_at != null && Number(row.expires_at) <= this.now()) return false;
      return this.db.prepare("UPDATE decisions SET consumed=1,consumed_at=?,generation=? WHERE decision_id=? AND consumed=0").run(this.now(), generation, decisionId).changes === 1;
    });
  }
  getDecision(decisionId: string): Readonly<Record<string, unknown>> | undefined {
    return this.db.prepare("SELECT * FROM decisions WHERE decision_id=?").get(decisionId) as any;
  }
  setSessionMode(runId: string, generation: number, mode: "normal" | "plan", selectedObject?: string): Readonly<{ mode: string; epoch: number }> {
    this.writable();
    if (mode !== "normal" && mode !== "plan") throw new Error("invalid session mode");
    if (selectedObject !== undefined && (typeof selectedObject !== "string" || !selectedObject.trim())) throw new Error("invalid selected object");
    return this.tx(() => {
      this.controller(runId, generation);
      const run = this.db.prepare("SELECT project,parent_session FROM runs WHERE run_id=?").get(runId) as { project: string; parent_session: string } | undefined;
      if (!run) throw new Error("unknown run");
      const prior = this.db.prepare("SELECT epoch FROM session_modes WHERE project=? AND session_id=?").get(run.project, run.parent_session) as { epoch: number } | undefined;
      const epoch = (prior?.epoch ?? 0) + 1;
      this.db.prepare("INSERT INTO session_modes(project,session_id,mode,epoch,updated_at,selected_object,corrupt) VALUES(?,?,?,?,?,?,0) ON CONFLICT(project,session_id) DO UPDATE SET mode=excluded.mode,epoch=excluded.epoch,updated_at=excluded.updated_at,selected_object=excluded.selected_object,corrupt=0").run(run.project, run.parent_session, mode, epoch, this.now(), selectedObject ?? null);
      return { mode, epoch };
    });
  }
  getSessionMode(project: string, session: string): Readonly<{ mode: string; epoch: number }> | undefined {
    const row = this.db.prepare("SELECT mode,epoch FROM session_modes WHERE project=? AND session_id=?").get(project, session) as { mode: string; epoch: number } | undefined;
    return row && { mode: row.mode, epoch: row.epoch };
  }
  /** Full explicit-mode row; invalid/corrupt stored values are surfaced, never inferred from drafts. */
  getSessionModeRecord(project: string, session: string): Readonly<{ mode: string; epoch: number; selectedObject?: string; corrupt: boolean }> | undefined {
    const row = this.db.prepare("SELECT mode,epoch,selected_object,corrupt FROM session_modes WHERE project=? AND session_id=?").get(project, session) as { mode: string; epoch: number; selected_object: string | null; corrupt: number } | undefined;
    if (!row) return undefined;
    const valid = (row.mode === "normal" || row.mode === "plan") && Number.isSafeInteger(row.epoch) && row.epoch >= 1 && !row.corrupt;
    return { mode: valid ? row.mode : "corrupt", epoch: Number.isSafeInteger(row.epoch) ? row.epoch : 0, ...(row.selected_object ? { selectedObject: row.selected_object } : {}), corrupt: !valid };
  }
  /** Verify that the current controller may settle a historical attempt through a verified transfer chain. */
  canControlAttempt(dispatchId: string, controllerRunId: string, generation: number): boolean {
    try {
      const r = this.row(dispatchId);
      if (r.run_id === controllerRunId) return r.generation === generation;
      this.authorizeAttempt(r, generation, controllerRunId, false);
      return true;
    } catch { return false; }
  }
  /** Read a receipt for a historical attempt through a verified transfer chain. */
  receiptForHistoricalAttempt(dispatchId: string, controllerRunId: string, generation: number): string | undefined {
    this.controller(controllerRunId, generation);
    const r = this.row(dispatchId);
    if (r.run_id !== controllerRunId) this.authorizeAttempt(r, generation, controllerRunId, false);
    const row = this.db.prepare("SELECT result FROM receipts WHERE dispatch_id=? AND EXISTS (SELECT 1 FROM attempts WHERE dispatch_id=? AND state='reported')").get(dispatchId, dispatchId) as { result: string } | undefined;
    return row?.result;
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

  // ---- Bidirectional message audit (metadata only; bodies stay in session memory) ----
  createMessage(runId: string, generation: number, input: {
    messageId: string; parentSession: string; direction: "down" | "up"; senderInstance: string; callKey: string;
    payloadHash: string; agentId: string; attempt: number; delivery?: string | null; inReplyTo?: string | null; reason?: string | null;
  }): Readonly<Record<string, any>> & { created: boolean } {
    this.writable();
    for (const [key, value] of Object.entries({ messageId: input.messageId, parentSession: input.parentSession, direction: input.direction, senderInstance: input.senderInstance, callKey: input.callKey, payloadHash: input.payloadHash, agentId: input.agentId })) text(String(value), key);
    if (input.direction !== "down" && input.direction !== "up") throw new Error("invalid message direction");
    if (!Number.isSafeInteger(input.attempt) || input.attempt < 1) throw new Error("invalid message attempt");
    return this.tx(() => {
      this.controller(runId, generation);
      const run: any = this.db.prepare("SELECT parent_session FROM runs WHERE run_id=?").get(runId);
      if (!run || run.parent_session !== input.parentSession) throw new Error("message run/session mismatch");
      const existing: any = this.db.prepare("SELECT * FROM messages WHERE run_id=? AND direction=? AND sender_instance=? AND call_key=?").get(runId, input.direction, input.senderInstance, input.callKey);
      if (existing) {
        if (existing.payload_hash !== input.payloadHash) { const e: any = new Error("message call key payload conflict"); e.code = "call_key_conflict"; throw e; }
        return { ...existing, created: false };
      }
      const scopeCount = (this.db.prepare("SELECT count(*) AS n FROM messages WHERE run_id=? AND direction=? AND agent_id=? AND attempt=? AND phase IN ('pending','submitting','submitted','queued','unknown')").get(runId, input.direction, input.agentId, input.attempt) as { n: number }).n;
      const sessionCount = (this.db.prepare("SELECT count(*) AS n FROM messages WHERE run_id=? AND phase IN ('pending','submitting','submitted','queued','unknown')").get(runId) as { n: number }).n;
      if (scopeCount >= 32 || sessionCount >= 256) { const e: any = new Error("message queue full"); e.code = "queue_full"; throw e; }
      const seq = ((this.db.prepare("SELECT COALESCE(MAX(seq),0) AS n FROM messages WHERE run_id=? AND direction=? AND agent_id=? AND attempt=?").get(runId, input.direction, input.agentId, input.attempt) as { n: number }).n) + 1;
      const now = this.now();
      this.db.prepare("INSERT INTO messages(message_id,run_id,parent_session,direction,sender_instance,call_key,payload_hash,seq,agent_id,attempt,phase,delivery,in_reply_to,reason,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,'pending',?,?,?,?,?)").run(input.messageId, runId, input.parentSession, input.direction, input.senderInstance, input.callKey, input.payloadHash, seq, input.agentId, input.attempt, input.delivery ?? null, input.inReplyTo ?? null, input.reason ?? null, now, now);
      return { ...(this.db.prepare("SELECT * FROM messages WHERE message_id=?").get(input.messageId) as any), created: true };
    });
  }
  transitionMessage(messageId: string, runId: string, generation: number, toPhase: string, fields: { delivery?: string | null; successorAgentId?: string | null; reason?: string | null } = {}): Readonly<Record<string, any>> | undefined {
    this.writable();
    const allowed: Record<string, readonly string[]> = {
      pending: ["submitting", "queued", "cancelled", "rejected", "unknown"],
      submitting: ["submitted", "queued", "observed", "notice", "unknown", "rejected"],
      submitted: ["observed", "notice", "unknown"],
      queued: ["submitting", "observed", "notice", "unknown", "submitted", "cancelled", "rejected"],
      unknown: ["observed"],
      observed: [],
      notice: [],
      cancelled: [],
      rejected: [],
    };
    return this.tx(() => {
      this.controller(runId, generation);
      const row: any = this.db.prepare("SELECT * FROM messages WHERE message_id=? AND run_id=?").get(messageId, runId);
      if (!row) throw new Error("unknown message");
      if (row.phase === toPhase) {
        if (fields.reason === undefined && fields.delivery === undefined && fields.successorAgentId === undefined) return row;
        const now = this.now();
        this.db.prepare("UPDATE messages SET delivery=COALESCE(?,delivery),successor_agent_id=COALESCE(?,successor_agent_id),reason=COALESCE(?,reason),updated_at=? WHERE message_id=?").run(fields.delivery ?? null, fields.successorAgentId ?? null, fields.reason ?? null, now, messageId);
        return this.db.prepare("SELECT * FROM messages WHERE message_id=?").get(messageId) as any;
      }
      if (!allowed[row.phase]?.includes(toPhase)) {
        if (["observed", "notice", "cancelled", "rejected"].includes(row.phase)) return row;
        const e: any = new Error(`invalid message transition ${row.phase} -> ${toPhase}`); e.code = "stale_transition"; throw e;
      }
      const now = this.now();
      this.db.prepare("UPDATE messages SET phase=?,delivery=COALESCE(?,delivery),successor_agent_id=COALESCE(?,successor_agent_id),reason=COALESCE(?,reason),updated_at=? WHERE message_id=?").run(toPhase, fields.delivery ?? null, fields.successorAgentId ?? null, fields.reason ?? null, now, messageId);
      return this.db.prepare("SELECT * FROM messages WHERE message_id=?").get(messageId) as any;
    });
  }
  /** On control re-open: prove-unsubmitted items cancel; host-touch uncertainty stays unknown. */
  reconcileMessages(runId: string, generation: number): Readonly<{ cancelled: number; unknown: number }> {
    this.writable();
    return this.tx(() => {
      this.controller(runId, generation);
      const now = this.now();
      const cancelled = this.db.prepare("UPDATE messages SET phase='cancelled',reason=COALESCE(reason,'cancelled: process restarted before submission'),updated_at=? WHERE run_id=? AND phase='pending'").run(now, runId).changes;
      const unknown = this.db.prepare("UPDATE messages SET phase='unknown',reason=COALESCE(reason,'unknown: process restarted before delivery observation'),updated_at=? WHERE run_id=? AND phase IN ('submitting','submitted','queued')").run(now, runId).changes;
      return { cancelled: Number(cancelled), unknown: Number(unknown) };
    });
  }
  getMessage(runId: string, messageId: string): Readonly<Record<string, any>> | undefined {
    return this.db.prepare("SELECT * FROM messages WHERE run_id=? AND message_id=?").get(runId, messageId) as any;
  }
  getMessageByCall(runId: string, direction: string, senderInstance: string, callKey: string): Readonly<Record<string, any>> | undefined {
    return this.db.prepare("SELECT * FROM messages WHERE run_id=? AND direction=? AND sender_instance=? AND call_key=?").get(runId, direction, senderInstance, callKey) as any;
  }
  messagesForRun(runId: string): ReadonlyArray<Record<string, any>> {
    text(runId, "run");
    return this.db.prepare("SELECT * FROM messages WHERE run_id=? ORDER BY rowid").all(runId) as Array<Record<string, unknown>>;
  }
  claimContinuation(runId: string, generation: number, predecessorId: string, successorId: string, kind: string): boolean {
    this.writable(); text(predecessorId, "predecessor"); text(successorId, "successor"); text(kind, "kind");
    return this.tx(() => {
      this.controller(runId, generation);
      const prior: any = this.db.prepare("SELECT * FROM continuation_claims WHERE run_id=? AND predecessor_id=?").get(runId, predecessorId);
      if (prior) {
        if (prior.successor_id === successorId && prior.kind === kind) return false;
        const e: any = new Error("continuation claim already held for predecessor"); e.code = "continuation_conflict"; throw e;
      }
      this.db.prepare("INSERT INTO continuation_claims(run_id,predecessor_id,successor_id,kind,created_at) VALUES(?,?,?,?,?)").run(runId, predecessorId, successorId, kind, this.now());
      return true;
    });
  }
  releaseContinuationClaim(runId: string, generation: number, predecessorId: string, successorId: string): void {
    this.writable();
    this.tx(() => {
      this.controller(runId, generation);
      this.db.prepare("DELETE FROM continuation_claims WHERE run_id=? AND predecessor_id=? AND successor_id=?").run(runId, predecessorId, successorId);
    });
  }
  getContinuationClaim(runId: string, predecessorId: string): Readonly<Record<string, unknown>> | undefined {
    return this.db.prepare("SELECT * FROM continuation_claims WHERE run_id=? AND predecessor_id=?").get(runId, predecessorId) as any;
  }

  /** Read-only inventory for diagnostics; never mutates or begins a write transaction. */
  stats(): Readonly<Record<string, unknown>> {
    const get = (sql: string) => { try { return (this.db.prepare(sql).get() as any)?.n ?? 0; } catch { return 0; } };
    const pathValue = (this.db.prepare("PRAGMA database_list").all() as Array<{ name: string; file: string }>).find(row => row.name === "main")?.file ?? "";
    let bytes = 0;
    try { bytes = pathValue && existsSync(pathValue) ? statSync(pathValue).size : 0; } catch { /* size unavailable */ }
    const earliest = this.db.prepare("SELECT MIN(rowid) AS id FROM runs").get() as { id: number | null } | undefined;
    return {
      readOnly: true,
      schemaVersion: this.version,
      supportedSchemaVersion: LEDGER_SCHEMA_VERSION,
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
      workflowTransfers: get("SELECT count(*) AS n FROM workflow_transfers"),
      requestIntents: get("SELECT count(*) AS n FROM request_intents"),
      decisions: get("SELECT count(*) AS n FROM decisions"),
      messages: get("SELECT count(*) AS n FROM messages"),
      continuationClaims: get("SELECT count(*) AS n FROM continuation_claims"),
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
