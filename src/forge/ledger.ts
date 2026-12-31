import { validLimit, workflowKind, type ConcurrencyKind, type ConcurrencyLimit } from "./concurrency.ts";
import { taskSettled } from "./workflows/swarm-scheduler.ts";
import type { Decision, WorkflowState } from "./workflows/workflow-types.js";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { createRequire } from "node:module";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { workflowDigestText } from "./workflows/workflow-files.ts";
import { workNotesDigest, checkpointFile, workflowRelativePath, listProjectWorkflowFiles, portableProjectDefinition, portableTemplate, portableWorkflowState, previewProjectWorkflowFile, saveProjectWorkflowFile, type ProjectFile, type ProjectFileIndex, type ProjectFileIndexStore } from "./workflows/project-workflow-files.ts";
import { claimProjectDefinitionRecord, readProjectDefinitionClaim, reconcileProjectDefinitionRecord, settleProjectDefinitionRecord } from "./workflows/project-definition-storage.ts";
import path from "node:path";

let sqliteCtor: typeof DatabaseSyncType | undefined;
function getDatabaseSync(): typeof DatabaseSyncType {
  if (!sqliteCtor) sqliteCtor = (createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: typeof DatabaseSyncType }).DatabaseSync;
  return sqliteCtor;
}

export type FileReceipt = { id: string; path: string; revision: number | string; error?: string };
export type Claim = { path: string; mode: "read" | "write" | "exclusive" };
export type RunScope = { runId: string; project: string; parentSession: string };
export type Reservation = { runId: string; taskId: string; attempt: number; dispatchId: string; generation: number; requestId?: string; requestDigest?: string };

/** Current durable schema version. Version 3 separates resource-claim release from attempt stop eligibility. */
export const LEDGER_SCHEMA_VERSION = 4;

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
export type DynamicReservation = { template: string; child: string; resources: string[]; commit: () => void };
export type AdmitInput = { dynamic?: DynamicReservation; sessionCapacity?: ConcurrencyLimit; session: string; objectId: string; rootId: string; taskId: string; workflowTaskId: string; taskDefinition: string; attemptId: string; ownerEpoch: number; expectedWorkflowState: string; nextWorkflowState: string; attempt: number; claims: Claim[]; workspaceRoot?: string; unknownWrite?: boolean; autoTask?: boolean; decisionId?: string; requestId?: string; definitionDigest: string; role: string; roleDigest: string; modelBinding?: { provider?: string; modelId?: string; source: string } };
export type AdmitResult = { admitted: true; attemptId: string; ownerEpoch: number; state: string };
export type WorkflowAdmissionIntent = { requestId: string; rootId: string; objectId: string; taskId: string; attemptId: string; ownerEpoch: number; definitionDigest: string; role: string; roleDigest: string; modelBinding?: { provider?: string; modelId?: string; source: string } };
export type WorkflowStartCommit = {
  session: string;
  objectId: string;
  workflowId: string;
  expectedState?: string;
  nextState: string;
  decision: DecisionInput;
  projectDefinitionId?: string;
  executionId: string;
};

/** All participants must use the same database. No expiry implies no unsafe lock stealing. */
export class ForgeLedger {
  private db: DatabaseSyncType;
  private controls = new Map<string, { owner: string; generation: number }>();
  private version = LEDGER_SCHEMA_VERSION;
  private diagnosticOnly = false;
  private migrationBackup?: string;
  private nowFn: () => number;
  private readonly filename: string;
  constructor(filename: string, options: LedgerOptions = {}) {
    this.filename = filename;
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
      CREATE TABLE IF NOT EXISTS dynamic_templates(project TEXT NOT NULL, revision TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(project,revision));
      CREATE TABLE IF NOT EXISTS dynamic_roots(run_id TEXT NOT NULL REFERENCES runs(run_id), root TEXT NOT NULL, seq INTEGER NOT NULL, checkpoint TEXT NOT NULL, PRIMARY KEY(run_id,root));
      CREATE TABLE IF NOT EXISTS dynamic_events(run_id TEXT NOT NULL, root TEXT NOT NULL, seq INTEGER NOT NULL, operation TEXT NOT NULL, event TEXT NOT NULL,
        PRIMARY KEY(run_id,root,seq), UNIQUE(run_id,root,operation), FOREIGN KEY(run_id,root) REFERENCES dynamic_roots(run_id,root));
      CREATE TABLE IF NOT EXISTS run_origins(run_id TEXT PRIMARY KEY, session_path TEXT NOT NULL, file_id TEXT);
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
      CREATE TABLE IF NOT EXISTS project_definitions(project TEXT NOT NULL, definition_id TEXT NOT NULL, revision INTEGER NOT NULL, value TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(project,definition_id));
      CREATE TABLE IF NOT EXISTS project_file_index(project TEXT NOT NULL, kind TEXT NOT NULL, object_id TEXT NOT NULL, relative TEXT NOT NULL, digest TEXT NOT NULL, content TEXT NOT NULL, summary TEXT, PRIMARY KEY(project,kind,object_id));
      CREATE TABLE IF NOT EXISTS concurrency_overrides(run_id TEXT NOT NULL REFERENCES runs(run_id), session_id TEXT NOT NULL, root_id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(run_id,session_id,root_id));
      CREATE TABLE IF NOT EXISTS dispatch_seats(dispatch_id TEXT PRIMARY KEY REFERENCES attempts(dispatch_id) ON DELETE CASCADE, kind TEXT NOT NULL, root_id TEXT);
      CREATE TABLE IF NOT EXISTS workflow_admissions(run_id TEXT NOT NULL REFERENCES runs(run_id),session_id TEXT NOT NULL,object_id TEXT NOT NULL,root_id TEXT NOT NULL,task_id TEXT NOT NULL,attempt_id TEXT NOT NULL,owner_epoch INTEGER NOT NULL,definition_digest TEXT NOT NULL,role TEXT NOT NULL,role_digest TEXT NOT NULL,model_provider TEXT,model_id TEXT,model_source TEXT,created_at INTEGER NOT NULL,PRIMARY KEY(run_id,root_id,task_id),UNIQUE(run_id,attempt_id),UNIQUE(run_id,session_id,object_id,task_id,owner_epoch));
      CREATE TABLE IF NOT EXISTS supervised_bindings(run_id TEXT NOT NULL REFERENCES runs(run_id),session_id TEXT NOT NULL,request_id TEXT NOT NULL,provider TEXT NOT NULL,model_id TEXT NOT NULL,source TEXT NOT NULL,created_at INTEGER NOT NULL,PRIMARY KEY(run_id,session_id,request_id));
      CREATE TABLE IF NOT EXISTS workflow_transfers(transfer_id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL, project TEXT NOT NULL, object_id TEXT NOT NULL, from_run_id TEXT NOT NULL, from_session TEXT NOT NULL, from_generation INTEGER NOT NULL, to_run_id TEXT NOT NULL, to_session TEXT NOT NULL, to_generation INTEGER, evidence TEXT NOT NULL, transferred_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS request_intents(run_id TEXT NOT NULL, request_id TEXT NOT NULL, digest TEXT NOT NULL, task_id TEXT NOT NULL, dispatch_id TEXT, state TEXT NOT NULL, reason TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(run_id,request_id));
      CREATE TABLE IF NOT EXISTS decisions(decision_id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL, action TEXT NOT NULL, scope TEXT NOT NULL, digest TEXT NOT NULL, shown_version TEXT NOT NULL, session_id TEXT NOT NULL, run_id TEXT NOT NULL, generation INTEGER NOT NULL, source TEXT NOT NULL, consumed INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, consumed_at INTEGER, expires_at INTEGER);
      CREATE TABLE IF NOT EXISTS session_modes(project TEXT NOT NULL, session_id TEXT NOT NULL, mode TEXT NOT NULL, epoch INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL, selected_object TEXT, corrupt INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(project,session_id));
      CREATE TABLE IF NOT EXISTS messages(message_id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(run_id), parent_session TEXT NOT NULL, direction TEXT NOT NULL, sender_instance TEXT NOT NULL, call_key TEXT NOT NULL, payload_hash TEXT NOT NULL, seq INTEGER NOT NULL, agent_id TEXT NOT NULL, attempt INTEGER NOT NULL, phase TEXT NOT NULL, delivery TEXT, in_reply_to TEXT, successor_agent_id TEXT, reason TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(run_id,direction,sender_instance,call_key), UNIQUE(run_id,direction,agent_id,attempt,seq));
      CREATE TABLE IF NOT EXISTS continuation_claims(run_id TEXT NOT NULL REFERENCES runs(run_id), predecessor_id TEXT NOT NULL, successor_id TEXT NOT NULL, kind TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(run_id,predecessor_id));
      CREATE INDEX IF NOT EXISTS idx_messages_run_agent_attempt ON messages(run_id,direction,agent_id,attempt,seq);
      CREATE INDEX IF NOT EXISTS idx_messages_unresolved_target ON messages(run_id,COALESCE(successor_agent_id,agent_id)) WHERE phase IN ('pending','queued','submitting','submitted');
      CREATE INDEX IF NOT EXISTS idx_messages_run_phase ON messages(run_id,phase);
      CREATE INDEX IF NOT EXISTS idx_attempts_run_state ON attempts(run_id,state,stopped);
      CREATE INDEX IF NOT EXISTS idx_claims_dispatch ON claims(dispatch_id);
      CREATE INDEX IF NOT EXISTS idx_receipts_dispatch ON receipts(dispatch_id);
      CREATE INDEX IF NOT EXISTS idx_wakes_run_state ON wakes(run_id,state);
      CREATE INDEX IF NOT EXISTS idx_workflows_run_session ON workflows(run_id,session_id);
      CREATE INDEX IF NOT EXISTS idx_transfers_workflow ON workflow_transfers(workflow_id,transferred_at);
      CREATE INDEX IF NOT EXISTS idx_project_definitions_project ON project_definitions(project,definition_id);
    `);
    const ensureColumn = (table: string, column: string, definition: string) => {
      if (!(this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some(c => c.name === column)) {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
      }
    };
    for (const column of ["queued_at", "reserved_at", "started_at", "stopped_at"]) ensureColumn("attempts", column, "INTEGER");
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
    ensureColumn("decisions", "execution_binding", "TEXT");
    ensureColumn("decisions", "composite_extra_turns", "INTEGER NOT NULL DEFAULT 0");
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
  private fileOwner?: { run: string; trusted: () => string };
  private fileResults: FileReceipt[] = [];
  attachFiles(run: string, trusted: () => string) { this.fileOwner = { run, trusted }; }
  templateRoot() { return path.dirname(path.resolve(this.filename)); }
  fileReceipts() { return this.fileResults; }
  saveWorkflowFiles(project: string, items: readonly ProjectFile[], progressOnly = false, splitSummary = false) {
    const root = canonicalClaimPath(project), index = this.workflowFileIndex(root);
    const results: FileReceipt[] = [];
    for (const item of items) {
      const { id, revision } = item;
      let relative = workflowRelativePath(item), summary: FileReceipt | undefined;
      try {
        if (root !== this.fileOwner?.trusted()) throw new Error("project trust unavailable");
        relative = index.get(item.kind, id)?.relative ?? relative;
        const saved = saveProjectWorkflowFile(root, item, index, progressOnly, splitSummary ? (path, error) => {
          summary = { id, revision, path, ...(error && { error }) };
        } : undefined);
        results.push({ id, ...saved });
      } catch (error) {
        results.push({ id, revision, path: relative, error: `Ledger saved; preserve edits, repair the path and retry the same revision: ${String(error)}` });
      }
      if (splitSummary && item.kind === "dynamic") results.push(summary ?? { id, revision, path: relative.replace(/workflow\.json$/, "workflow.md"),
        error: "Summary skipped; restore workflow.json and retry the same revision." });
    }
    this.fileResults = results;
    return results;
  }
  // Persist a file slot separately from the Goal credential and runtime CAS bytes.
  private goalFileId(workflowId?: string) {
    if (!workflowId) return;
    return this.db.prepare("SELECT value FROM meta WHERE key=?").get(`goal-file:${workflowId}`)?.value as string | undefined;
  }
  private trackGoal(workflowId: string, raw: string, before?: string, attach = false) {
    if (!raw.includes('"goal"')) return;
    const goal = JSON.parse(raw)?.goal;
    if (!goal || typeof goal.description !== "string") return;
    const previous = before && JSON.parse(before)?.goal;
    const same = !attach && previous && (previous.id === goal.id || (!previous.id && !previous.completed));
    const old = this.goalFileId(workflowId);
    // Legacy placeholder and supervised files may coexist. Neither proves ownership.
    const slot = same && old ? old : randomUUID();
    if (slot !== old) this.db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)").run(`goal-file:${workflowId}`, slot);
  }
  private sourceDefinition(project: string, state: WorkflowState) {
    const ref = state.definitionSource;
    if (!ref || ref.project !== canonicalClaimPath(project) || ref.definitionId !== state.targetId || !state.rootId || !state.session) return;
    const receipt = this.db.prepare("SELECT value FROM meta WHERE key=?").get(`definition-run:${ref.launchId}`);
    if (receipt?.value !== JSON.stringify([state.session, state.rootId, state.object, ref])) return;
    const row = this.getProjectDefinition(project, ref.definitionId);
    if (!row || row.revision !== ref.revision) return;
    const saved = JSON.parse(row.value);
    if (saved.definitionId !== ref.definitionId || (saved.fileId ?? saved.definitionId) !== ref.fileId || saved.digest !== ref.digest) return;
    return portableProjectDefinition(ref.definitionId, ref.revision, saved);
  }
  private mirrorState(run: string, raw: string) {
    if (run !== this.fileOwner?.run) return;
    try {
      this.fileResults = [];
      const state = JSON.parse(raw), project = this.runInfo(run)!.project;
      const identity = this.workflowIdentity(run, state.session, state.object);
      const items = portableWorkflowState(state, identity?.workflow_id, this.goalFileId(identity?.workflow_id));
      if (state.rootId && state.proposalKind === "composite") {
        const row = this.dynamicCheckpoint(run, state.rootId);
        const root = row && JSON.parse(row.checkpoint).snapshot;
        const d = root?.definition;
        if (d?.preview) { const item = checkpointFile(root); if (item) items.push(item); }
      }
      if (state.proposalKind !== "composite" && state.swarm && ["crew", "swarm"].includes(state.mode)) {
        const source = this.sourceDefinition(project, state);
        // Independent and unverifiable runs never borrow the target's file slot.
        const item = source ?? portableProjectDefinition(`execution:${identity?.workflow_id ?? state.rootId}:${state.rootId ?? "local"}`, state.revision ?? 0,
          { proposal: { ...state.swarm, mode: state.mode,
            tasks: state.swarm.tasks.map((task: any) => ({ ...task, wave: state.wave?.[task.id] })) } });
        if (item) {
          item.notes = this.executionNotes(run, state);
          item.progress = state.swarm.tasks.filter((t: any) => t.state === "accepted").map((t: any) => t.id);
          item.pending = state.swarm.tasks.filter((t: any) => !taskSettled(t)).map((t: any) => t.id);
          if (source) this.saveWorkflowFiles(project, [item], true);
          else items.push(item);
        }
      }
      if (items.length) this.fileResults = [...this.fileResults, ...this.saveWorkflowFiles(project, items)];
    } catch { /* never invalidate a committed run */ }
  }
  projectWorkflowPreview(project: string, items: readonly ProjectFile[]) {
    const canonical = canonicalClaimPath(project), index = this.workflowFileIndex(canonical);
    return items.map(item => ({ kind: item.kind, id: item.id, ...previewProjectWorkflowFile(canonical, item, index) }));
  }
  listProjectWorkflowFiles(project: string) { return listProjectWorkflowFiles(project); }
  /** Public definitions only. Never return workflow snapshots, bindings, or control handles. */
  projectViewRecords(project: string, kind: ProjectFile["kind"], selectedId?: string) {
    const records: Array<{ item?: ProjectFile; sessionTag?: string; updatedAt?: number; relation?: string; turns?: string; error?: string }> = [];
    const canonical = canonicalClaimPath(project);
    if (kind === "plan" || kind === "goal") {
      const rows = this.db.prepare(`SELECT workflow_id, session_id, workflows.updated_at AS stamp, state FROM workflows
        JOIN runs USING(run_id) WHERE project=? AND json_valid(state) AND json_type(state, ?) IS NOT NULL
        AND (? IS NULL OR object_id=?)`).all(canonical, `$.${kind}`, selectedId ?? null, selectedId?.replace(/:[a-f0-9]{24}(?::goal:.*)?$/, "") ?? null);
      for (const row of rows) try {
        const s = JSON.parse(String(row.state)), id = String(row.workflow_id);
        const item = portableWorkflowState(kind === "goal" ? { ...s, plan: undefined } : { ...s, goal: undefined }, id, this.goalFileId(id)).find(file => file.kind === kind);
        if (!item || (selectedId && item.id !== selectedId)) continue;
        const goal = kind === "goal" ? s.goal : undefined;
        records.push({ item, sessionTag: createHash("sha256").update(String(row.session_id)).digest("hex").slice(0, 10),
          updatedAt: row.stamp == null ? undefined : Number(row.stamp),
          relation: goal ? s.plan || s.swarm || s.rootId ? "attached" : "standalone" : s.mode,
          turns: goal && Number.isSafeInteger(goal.turnsUsed) && Number.isSafeInteger(goal.maxTurns) ? `${goal.turnsUsed}/${goal.maxTurns}` : undefined });
      } catch { records.push({ error: "workflow" }); }
    }
    if (kind === "dynamic") {
      for (const row of this.db.prepare("SELECT revision,value FROM dynamic_templates WHERE project=? AND (? IS NULL OR revision=?)").all(canonical, selectedId ?? null, selectedId ?? null)) try {
        records.push({ item: portableTemplate(String(row.revision), JSON.parse(String(row.value))) });
      } catch { records.push({ error: String(row.revision) }); }
      for (const row of this.db.prepare("SELECT checkpoint FROM dynamic_roots JOIN runs USING(run_id) WHERE project=? AND (? IS NULL OR root=?)").all(canonical, selectedId ?? null, selectedId ?? null)) try {
        const item = checkpointFile(JSON.parse(String(row.checkpoint)).snapshot);
        if (item) records.push({ item });
      } catch { records.push({ error: "checkpoint" }); }
    }
    return records;
  }
  exportProjectDefinitions(project: string, apply = false) {
    const canonical = canonicalClaimPath(project);
    const items: ProjectFile[] = [];
    for (const row of this.db.prepare("SELECT definition_id,revision,value FROM project_definitions WHERE project=? AND definition_id NOT LIKE 'claim:%' AND json_extract(value,'$.removedAt') IS NULL").all(canonical)) {
      const item = portableProjectDefinition(String(row.definition_id), Number(row.revision), JSON.parse(String(row.value)));
      if (item) items.push(item);
    }
    for (const row of this.db.prepare("SELECT state,workflow_id FROM workflows JOIN runs USING(run_id) WHERE project=?").all(canonical)) items.push(...portableWorkflowState(JSON.parse(String(row.state)), String(row.workflow_id), this.goalFileId(String(row.workflow_id))));
    for (const row of this.db.prepare("SELECT revision,value FROM dynamic_templates WHERE project=?").all(canonical)) items.push(portableTemplate(String(row.revision), JSON.parse(String(row.value))));
    for (const row of this.db.prepare("SELECT checkpoint FROM dynamic_roots JOIN runs USING(run_id) WHERE project=?").all(canonical)) {
      const root = JSON.parse(String(row.checkpoint)).snapshot;
      const d = root?.definition;
      if (d?.preview) { const item = checkpointFile(root); if (item) items.push(item); }
    }
    const preview = this.projectWorkflowPreview(canonical, items);
    return { preview, ...(apply ? { exported: this.saveWorkflowFiles(canonical, items.filter((_, i) => preview[i].status === "new")) } : {}) };
  }
  workflowBind(runId: string, generation: number, session: string, object: string, state: string): void {
    this.writable(); text(session, "session"); text(object, "object"); text(state, "state");
    this.workflowTx({ object }, () => {
      this.controller(runId, generation);
      const now = this.now();
      const workflowId = createHash("sha256").update(JSON.stringify([runId, session, object, now, Math.random()])).digest("hex");
      this.db.prepare("INSERT INTO workflows(run_id,session_id,object_id,state,workflow_id,state_version,created_at,updated_at) VALUES(?,?,?,?,?,1,?,?)").run(runId, session, object, state, workflowId, now, now);
      this.trackGoal(workflowId, state);
    });
    this.mirrorState(runId, state);
  }
  /** Atomically persist one trusted launch decision, optional workflow creation, and project definition claim. */
  private reservingLaunch = false;
  private joiningDynamic?: { runId: string; root: string; create?: boolean };
  commitWorkflowStart(runId: string, generation: number, input: WorkflowStartCommit, reserve: () => number): { created: boolean; revision: number } {
    this.writable();
    text(input.session, "session"); text(input.objectId, "object"); text(input.executionId, "execution");
    text(input.nextState, "workflow state");
    const result = this.workflowTx({ object: input.objectId }, () => {
      this.controller(runId, generation);
      const run = this.db.prepare("SELECT project,parent_session FROM runs WHERE run_id=?").get(runId) as { project: string; parent_session: string } | undefined;
      if (!run || run.parent_session !== input.session) throw new Error("workflow start session mismatch");
      const existing = this.db.prepare("SELECT state,workflow_id,state_version,updated_at FROM workflows WHERE run_id=? AND session_id=? AND object_id=?").get(runId, input.session, input.objectId) as { updated_at: number; state: string; workflow_id: string; state_version: number } | undefined;
      if (input.expectedState === undefined ? Boolean(existing) : !existing || existing.state !== input.expectedState) throw new Error("workflow changed before start commit");
      if (input.decision.workflowId !== input.workflowId || input.decision.session !== input.session || input.decision.action !== "run" || input.decision.source !== "trusted-ui") {
        throw new Error("workflow start decision identity or source mismatch");
      }
      const prior = this.db.prepare("SELECT * FROM decisions WHERE decision_id=?").get(input.decision.decisionId) as any;
      if (prior) {
        if (prior.workflow_id !== input.workflowId || prior.action !== input.decision.action || prior.scope !== input.decision.scope || prior.digest !== input.decision.digest || prior.shown_version !== input.decision.shownVersion || prior.session_id !== input.session || prior.run_id !== runId || prior.source !== input.decision.source) throw new Error("decision collision");
        // A transaction that committed before a caller lost its response is
        // idempotent only when the exact next state is already durable.
        if (prior.consumed === 1 && existing?.state === input.nextState) return { created: false, revision: existing.state_version };
        throw new Error("decision already exists with a different or uncertain workflow state");
      }
      if (input.decision.expiresAt !== undefined && (!Number.isSafeInteger(input.decision.expiresAt) || input.decision.expiresAt <= this.now())) throw new Error("decision already expired");
      const project = canonicalClaimPath(run.project);
      if (input.projectDefinitionId) {
        if (!input.decision.scope.startsWith(`launch:${input.executionId}:`)) {
          throw new Error("project definition claim is not bound to the committed launch root");
        }
        const claimId = `claim:${input.projectDefinitionId}`;
        const claim = this.db.prepare("SELECT revision,value FROM project_definitions WHERE project=? AND definition_id=?").get(project, claimId) as { revision: number; value: string } | undefined;
        const current = claim ? readProjectDefinitionClaim(claim.value) : undefined;
        if (claim && !current) throw new Error("project definition claim is corrupt or unsupported; reconcile before start");
        const transition = claimProjectDefinitionRecord(current, input.session, input.executionId, runId, this.now());
        if (!transition.claimed || transition.state !== "active") {
          throw new Error("reason" in transition ? transition.reason : "project definition claim was not acquired");
        }
        if (!transition.unchanged) {
          if (claim) {
            const updated = this.db.prepare("UPDATE project_definitions SET revision=?,value=?,updated_at=? WHERE project=? AND definition_id=? AND revision=?").run(claim.revision + 1, JSON.stringify(transition.value), this.now(), project, claimId, claim.revision);
            if (updated.changes !== 1) throw new Error("project definition claim CAS failed");
          } else {
            this.db.prepare("INSERT INTO project_definitions(project,definition_id,revision,value,updated_at) VALUES(?,?,1,?,?)").run(project, claimId, JSON.stringify(transition.value), this.now());
          }
        }
      }
      const workflowId = existing?.workflow_id ?? input.workflowId;
      const revision = existing ? existing.state_version + 1 : 1;
      if (existing) {
        // Retain only the verified observation, not the displaced execution's state or authority.
        const prior = JSON.parse(existing.state) as WorkflowState;
        if (prior.session === input.session && prior.definitionSource && this.sourceDefinition(project, prior)) {
          const ref = prior.definitionSource;
          const key = `definition-last:${JSON.stringify([project, ref.definitionId, ref.revision])}`;
          const summary = { session: input.session, state: "historical", updatedAt: existing.updated_at,
            ...this.executionProgress(prior, existing.updated_at, runId) };
          this.db.prepare(`INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value
            WHERE json_extract(meta.value,'$.updatedAt') <= ?`).run(key, JSON.stringify(summary), existing.updated_at);
        }
        const updated = this.db.prepare("UPDATE workflows SET state=?,state_version=?,updated_at=? WHERE run_id=? AND session_id=? AND object_id=? AND state=?").run(input.nextState, revision, this.now(), runId, input.session, input.objectId, existing.state);
        if (updated.changes !== 1) throw new Error("workflow start CAS failed");
      } else {
        this.db.prepare("INSERT INTO workflows(run_id,session_id,object_id,state,workflow_id,state_version,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)").run(runId, input.session, input.objectId, input.nextState, workflowId, revision, this.now(), this.now());
      }
      this.db.prepare("INSERT INTO decisions(decision_id,workflow_id,action,scope,digest,shown_version,session_id,run_id,generation,source,consumed,created_at,consumed_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,1,?,?,?)").run(input.decision.decisionId, workflowId, input.decision.action, input.decision.scope, input.decision.digest, input.decision.shownVersion, input.session, runId, generation, input.decision.source, this.now(), this.now(), input.decision.expiresAt ?? null);
      const launched = JSON.parse(input.nextState) as WorkflowState;
      if (launched.definitionSource) {
        // One immutable receipt per committed launch, independent of later claim reuse
        // or replacement of the mutable workflow snapshot. Rolled back with admission.
        const ref = launched.definitionSource;
        this.db.prepare("INSERT INTO meta(key,value) VALUES(?,?)").run(`definition-run:${input.decision.decisionId}`,
          JSON.stringify([input.session, input.executionId, input.objectId, ref]));
        if (ref.launchId !== input.decision.decisionId || !this.sourceDefinition(project, launched)) throw new Error("stale project definition source; prepare again");
        this.db.prepare("INSERT OR IGNORE INTO meta(key,value) VALUES(?,?)").run(`definition-history:${JSON.stringify([project, ref.fileId])}`, input.decision.decisionId);
      }
      this.trackGoal(workflowId, input.nextState, existing?.state, launched.goal?.id === input.decision.decisionId);
      if (launched.proposalKind === "composite") {
        if (!launched.composite || launched.rootId !== input.executionId || launched.targetId !== input.projectDefinitionId ||
            this.db.prepare(`SELECT 1 FROM workflows WHERE run_id=? AND session_id=? AND object_id<>?
              AND json_extract(state,'$.rootId')=?`).get(runId, input.session, input.objectId, input.executionId))
          throw new Error("missing or duplicate composite root");
        this.bindExecution(input.decision.decisionId, launched);
      }
      if (launched.proposalKind === "direct") this.bindExecution(input.decision.decisionId, launched);
      // Only admit() and initial Dynamic checkpoint creation may join this transaction. No hooks, child creation or
      // asynchronous work may be published by the reservation callback.
      this.reservingLaunch = true;
      try {
        const expected = reserve();
        const row = this.db.prepare(`SELECT count(*) AS n FROM workflow_admissions wa
          JOIN attempts a ON a.dispatch_id=wa.attempt_id AND a.run_id=wa.run_id
          WHERE wa.run_id=? AND wa.session_id=? AND wa.object_id=? AND wa.root_id=?
            AND wa.owner_epoch=? AND a.generation=? AND a.state='reserved'`).get(
          runId, input.session, input.objectId, input.executionId, JSON.parse(input.nextState).ownerEpoch, generation,
        ) as { n: number };
        if (!Number.isSafeInteger(expected) || expected < (launched.composite?.initialTaskIds?.length === 0 && launched.proposalKind === "composite" ? 0 : 1) || row.n !== expected) throw new Error("initial reservations do not match the launch batch");
      } finally { this.reservingLaunch = false; }
      return { created: true, revision };
    });
    if (result.created) {
      // The reservation callback advances the root inside the same transaction.
      const committed = this.db.prepare("SELECT state FROM workflows WHERE run_id=? AND session_id=? AND object_id=?").get(runId, input.session, input.objectId) as { state: string };
      this.mirrorState(runId, committed.state);
    }
    return result;
  }
  workflowReplace(runId: string, generation: number, session: string, object: string, expectedState: string, state: string, goalDecision?: DecisionInput): void {
    this.writable(); text(state, "state");
    this.workflowTx({ object }, () => {
      this.controller(runId, generation);
      if (goalDecision) {
        const d = goalDecision, now = this.now();
        if (d.session !== session || d.source !== "trusted-ui" || !["attach_goal", "resume_goal"].includes(d.action) ||
            this.workflowIdentity(runId, session, object)?.workflow_id !== d.workflowId ||
            (d.expiresAt !== undefined && (!Number.isSafeInteger(d.expiresAt) || d.expiresAt <= now))) throw new Error("stale Goal decision");
        this.db.prepare(`INSERT INTO decisions(decision_id,workflow_id,action,scope,digest,shown_version,session_id,run_id,generation,source,consumed,created_at,consumed_at,expires_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,1,?,?,?)`).run(d.decisionId, d.workflowId, d.action, d.scope, d.digest, d.shownVersion, session, runId, generation, d.source, now, now, d.expiresAt ?? null);
      }
      const result = this.db.prepare("UPDATE workflows SET state=?,state_version=state_version+1,updated_at=? WHERE run_id=? AND session_id=? AND object_id=? AND state=?").run(state, this.now(), runId, session, object, expectedState);
      if (result.changes !== 1) throw new Error("stale or missing workflow state");
      if (state.includes('"goal"')) this.trackGoal(this.workflowIdentity(runId, session, object)!.workflow_id, state, expectedState, goalDecision?.action === "attach_goal");
    });
    this.mirrorState(runId, state);
  }
  /** Atomically transfer a workflow object to the target session's stable run. */
  handoffWorkflow(runId: string, generation: number, session: string, object: string, expectedState: string, targetSession: string, state: string, evidence = "workflow handoff", options: { fault?: string } = {}): void {
    this.writable();
    text(session, "session"); text(object, "object"); text(targetSession, "target session"); text(state, "state"); text(evidence, "handoff evidence");
    if (targetSession === session) throw new Error("invalid handoff target");
    const parsed = JSON.parse(state) as { session?: unknown; object?: unknown };
    if (parsed.session !== targetSession || parsed.object !== object) throw new Error("handoff state mismatch");
    this.workflowTx({ object }, () => {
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
  workflowSnapshot(runId: string, generation: number, session: string, object?: string): string[] {
    this.controller(runId, generation);
    if (object !== undefined) {
      const row = this.db.prepare("SELECT state FROM workflows WHERE run_id=? AND session_id=? AND object_id=?").get(runId, session, object);
      return row ? [String(row.state)] : [];
    }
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
  /** Persist project-scoped workflow definitions in the session ledger with CAS. */
  setProjectDefinition(runId: string, generation: number, project: string, definitionId: string, expectedRevision: number | undefined, value: string): number {
    this.writable(); text(definitionId, "definition id"); text(value, "definition value");
    const canonicalProject = canonicalClaimPath(project);
    return this.tx(() => {
      this.controller(runId, generation);
      const run = this.db.prepare("SELECT project,parent_session FROM runs WHERE run_id=?").get(runId) as { project?: string; parent_session?: string } | undefined;
      if (!run || canonicalClaimPath(run.project ?? "") !== canonicalProject) throw new Error("project definition scope mismatch");
      const row = this.db.prepare("SELECT revision,value FROM project_definitions WHERE project=? AND definition_id=?").get(canonicalProject, definitionId) as { revision: number; value: string } | undefined;
      // A new save may reuse a removed name, never a previously confirmed revision.
      const removed = row && !definitionId.startsWith("claim:") && JSON.parse(row.value)?.removedAt != null;
      if ((removed ? undefined : row?.revision) !== expectedRevision) throw new Error("stale project definition revision");
      let durableValue = value;
      if (!definitionId.startsWith("claim:")) {
        const data = JSON.parse(value);
        if (data?.definitionId === definitionId) {
          const fileId = removed ? `${definitionId}:${randomUUID()}` : row && JSON.parse(row.value).fileId;
          durableValue = JSON.stringify({ ...data, fileId: fileId || definitionId });
        }
      }
      if (definitionId.startsWith("claim:")) {
        const current = row ? readProjectDefinitionClaim(row.value) : undefined;
        const next = readProjectDefinitionClaim(value);
        if (!current || !next || current.state !== "active" || next.state !== "unknown"
          || current.session !== next.session || current.executionId !== next.executionId
          || current.session !== run.parent_session
          || (current.ownerRunId !== undefined && current.ownerRunId !== runId)
          || (next.ownerRunId !== undefined && next.ownerRunId !== runId)) {
          throw new Error("project claim records require an identity-matched active-to-unknown transition");
        }
        durableValue = JSON.stringify({ ...next, ...(current.ownerRunId ? { ownerRunId: current.ownerRunId } : { ownerRunId: runId }) });
      }
      const revision = (row?.revision ?? 0) + 1;
      if (row) this.db.prepare("UPDATE project_definitions SET revision=?,value=?,updated_at=? WHERE project=? AND definition_id=? AND revision=?").run(revision, durableValue, this.now(), canonicalProject, definitionId, row.revision);
      else this.db.prepare("INSERT INTO project_definitions(project,definition_id,revision,value,updated_at) VALUES(?,?,?,?,?)").run(canonicalProject, definitionId, revision, durableValue, this.now());
      return revision;
    });
  }
  removeProjectDefinition(runId: string, generation: number, session: string, project: string, id: string, revision: number): void {
    this.writable();
    const canonical = canonicalClaimPath(project);
    this.tx(() => {
      this.controller(runId, generation);
      const run = this.runInfo(runId);
      if (!run || run.parent_session !== session || canonicalClaimPath(run.project) !== canonical || /^claim:/i.test(id)) throw new Error("project definition scope mismatch");
      const row = this.getProjectDefinition(canonical, id);
      if (!row || row.revision !== revision || JSON.parse(row.value)?.definitionId !== id) throw new Error("stale project definition revision");
      const claim = this.getProjectDefinition(canonical, `claim:${id}`);
      if (claim && readProjectDefinitionClaim(claim.value)?.state !== "released") throw new Error("project definition active or uncertain");
      const fileId = JSON.parse(row.value).fileId ?? id;
      if (this.db.prepare("SELECT 1 FROM meta WHERE key=?").get(`definition-history:${JSON.stringify([canonical, fileId])}`))
        throw new Error("project definition referenced by workflow history");
      for (const history of this.definitionHistory(canonical, id)) {
        if (history.snapshot.definitionSource === null) continue;
        if (history.snapshot.definitionSource?.fileId && history.snapshot.definitionSource.fileId !== fileId) continue;
        throw new Error("possibly referenced: workflow source unknown; preserve history");
      }
      this.db.prepare(`UPDATE project_definitions SET value=json_set(value,'$.removedAt',?),updated_at=?
        WHERE project=? AND definition_id=? AND revision=?`).run(this.now(), this.now(), canonical, id, revision);
    });
  }
  /** Atomically claim a project definition for one execution; uncertain owners are never stolen. */
  claimProjectDefinition(runId: string, generation: number, project: string, definitionId: string, session: string, executionId: string): { claimed: boolean; state: "active" | "unknown"; reason?: string } {
    this.writable(); text(definitionId, "definition id"); text(session, "session"); text(executionId, "execution");
    const canonicalProject = canonicalClaimPath(project), claimId = `claim:${definitionId}`;
    return this.tx(() => {
      this.controller(runId, generation);
      const run = this.db.prepare("SELECT project,parent_session FROM runs WHERE run_id=?").get(runId) as { project?: string; parent_session?: string } | undefined;
      if (!run || canonicalClaimPath(run.project ?? "") !== canonicalProject || run.parent_session !== session) throw new Error("project definition scope mismatch");
      const row = this.db.prepare("SELECT revision,value FROM project_definitions WHERE project=? AND definition_id=?").get(canonicalProject, claimId) as { revision: number; value: string } | undefined;
      const current = row ? readProjectDefinitionClaim(row.value) : undefined;
      if (row && !current) return { claimed: false, state: "unknown" as const, reason: "project definition claim is corrupt or unsupported; reconcile the original execution before reuse" };
      const transition = claimProjectDefinitionRecord(current, session, executionId, runId, this.now());
      if (!transition.claimed || transition.state !== "active") return { claimed: false, state: transition.state, reason: transition.reason };
      if (transition.unchanged) return { claimed: true, state: "active" as const };
      if (row) {
        const updated = this.db.prepare("UPDATE project_definitions SET revision=?,value=?,updated_at=? WHERE project=? AND definition_id=? AND revision=?").run(row.revision + 1, JSON.stringify(transition.value), this.now(), canonicalProject, claimId, row.revision);
        if (updated.changes !== 1) throw new Error("project definition claim CAS failed");
      } else {
        this.db.prepare("INSERT INTO project_definitions(project,definition_id,revision,value,updated_at) VALUES(?,?,1,?,?)").run(canonicalProject, claimId, JSON.stringify(transition.value), this.now());
      }
      return { claimed: true, state: "active" as const };
    });
  }
  /** Release or quarantine a project definition claim with identity-checked CAS. */
  settleProjectDefinition(runId: string, generation: number, project: string, definitionId: string, session: string, executionId: string, state: "released" | "unknown"): boolean {
    this.writable(); text(definitionId, "definition id"); text(session, "session"); text(executionId, "execution");
    const canonicalProject = canonicalClaimPath(project);
    const claimId = `claim:${definitionId}`;
    return this.tx(() => {
      this.controller(runId, generation);
      const run = this.db.prepare("SELECT project,parent_session FROM runs WHERE run_id=?").get(runId) as { project?: string; parent_session?: string } | undefined;
      if (!run || canonicalClaimPath(run.project ?? "") !== canonicalProject || run.parent_session !== session) throw new Error("project definition scope mismatch");
      const row = this.db.prepare("SELECT revision,value FROM project_definitions WHERE project=? AND definition_id=?").get(canonicalProject, claimId) as { revision: number; value: string } | undefined;
      if (!row) return false;
      const current = readProjectDefinitionClaim(row.value);
      if (!current) return false;
      const next = settleProjectDefinitionRecord(current, session, executionId, runId, state, this.now());
      if (!next) return false;
      if (next === current) return true;
      const updated = this.db.prepare("UPDATE project_definitions SET revision=?,value=?,updated_at=? WHERE project=? AND definition_id=? AND revision=?").run(row.revision + 1, JSON.stringify(next), this.now(), canonicalProject, claimId, row.revision);
      return updated.changes === 1;
    });
  }
  /** Clear an unknown claim only after identity-matched independent evidence; stores a digest, never evidence text. */
  reconcileProjectDefinitionClaim(runId: string, generation: number, project: string, definitionId: string, session: string, executionId: string, evidence: string): boolean {
    this.writable(); text(definitionId, "definition id"); text(session, "session"); text(executionId, "execution"); text(evidence, "reconciliation evidence");
    const canonicalProject = canonicalClaimPath(project), claimId = `claim:${definitionId}`;
    return this.tx(() => {
      this.controller(runId, generation);
      const run = this.db.prepare("SELECT project,parent_session FROM runs WHERE run_id=?").get(runId) as { project?: string; parent_session?: string } | undefined;
      if (!run || canonicalClaimPath(run.project ?? "") !== canonicalProject || run.parent_session !== session) throw new Error("project definition scope mismatch");
      const row = this.db.prepare("SELECT revision,value FROM project_definitions WHERE project=? AND definition_id=?").get(canonicalProject, claimId) as { revision: number; value: string } | undefined;
      if (!row) return false;
      const current = readProjectDefinitionClaim(row.value);
      const next = reconcileProjectDefinitionRecord(current, session, executionId, runId, evidence, this.now());
      if (!next) return false;
      const updated = this.db.prepare("UPDATE project_definitions SET revision=?,value=?,updated_at=? WHERE project=? AND definition_id=? AND revision=?").run(row.revision + 1, JSON.stringify(next), this.now(), canonicalProject, claimId, row.revision);
      return updated.changes === 1;
    });
  }
  getProjectDefinition(project: string, definitionId: string): Readonly<{ revision: number; value: string; updated_at: number }> | undefined {
    text(project, "project"); text(definitionId, "definition id");
    return this.db.prepare("SELECT revision,value,updated_at FROM project_definitions WHERE project=? AND definition_id=? AND CASE WHEN definition_id NOT LIKE 'claim:%' AND json_valid(value) THEN json_extract(value,'$.removedAt') END IS NULL").get(canonicalClaimPath(project), definitionId) as any;
  }
  private executionNotes(run: string, state: WorkflowState) {
    if (!state.swarm) return;
    const tasks = state.swarm.tasks;
    const work = state.workRecord;
    const receipts = new Map(this.attemptsForRun(run).map(row => [row.dispatch_id, row]));
    return {
      ...(state.swarm.state === "closed" && { closed: true }),
      work, stopPoint: work?.stopPoint ?? (state.stopped ? "stopped" : state.paused ? "paused" : state.swarm.state),
      results: tasks.flatMap(task => [
        `${task.id}: ${task.state === "failed" && taskSettled(task) ? "withdrawn (not accepted)" : task.state}${task.waitReason ? ` · ${task.waitReason}` : ""}`,
        ...task.attempts.map(a => `${task.id} #${a.number}: ${a.status} · ${receipts.get(a.callId)?.stopped ? "stopped" : "stop unconfirmed"} · ${a.report ?? ""} · ${a.checkFailure ?? a.evidence?.join(", ") ?? ""}`),
      ]),
    };
  }
  private executionProgress(snapshot: WorkflowState, observedAt: number, run: string) {
    const all = snapshot.swarm?.tasks;
    if (!Array.isArray(all)) return {};
    const tasks = all.filter(task => task?.state !== "failed" || !taskSettled(task));
    const accepted = tasks.filter(task => task?.state === "accepted").length;
    const lastStatus = snapshot.stopped ? "stopped" : snapshot.paused ? "paused" : accepted === tasks.length && tasks.length ? snapshot.arrangement && snapshot.swarm?.state === "active" ? "awaiting-arrangement" : "accepted"
      : tasks.some(t => t?.state === "reported") ? "awaiting-review" : tasks.some(t => t?.state === "failed") ? "failed" : "unfinished";
    return { notesDigest: workNotesDigest(this.executionNotes(run, snapshot)), lastStatus, accepted, total: tasks.length, observedAt,
      progress: tasks.filter(task => task?.state === "accepted").map(task => task.id),
      pending: tasks.filter(task => task?.state !== "accepted").map(task => task.id) };
  }
  private definitionHistory(project: string, id: string) {
    const canonical = canonicalClaimPath(project);
    return this.db.prepare(`SELECT r.project,w.state,w.session_id,w.run_id,w.updated_at FROM workflows w JOIN runs r USING(run_id)
      WHERE json_valid(w.state) AND json_extract(w.state,'$.targetId')=? ORDER BY w.updated_at DESC,w.rowid DESC`).all(id)
      .filter(row => canonicalClaimPath(String(row.project)) === canonical)
      .map(row => ({ snapshot: JSON.parse(String(row.state)) as WorkflowState, session: String(row.session_id), run: String(row.run_id), updatedAt: Number(row.updated_at) }));
  }
  listProjectDefinitions(project: string, cursor?: string, limit = 20, selectedId?: string): { items: unknown[]; nextCursor?: string } {
    text(project, "project");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || (cursor !== undefined && typeof cursor !== "string")) throw new Error("invalid project definition page");
    const after = cursor ?? "";
    const rows = this.db.prepare("SELECT d.definition_id,d.revision,d.value,d.updated_at,c.value AS claim FROM project_definitions d LEFT JOIN project_definitions c ON c.project=d.project AND c.definition_id='claim:'||d.definition_id WHERE d.project=? AND d.definition_id>? AND d.definition_id NOT LIKE 'claim:%' AND CASE WHEN json_valid(d.value) THEN json_extract(d.value,'$.removedAt') END IS NULL AND (? IS NULL OR CASE WHEN json_valid(d.value) THEN COALESCE(NULLIF(json_extract(d.value,'$.fileId'),''),d.definition_id) END=?) ORDER BY d.definition_id LIMIT ?").all(canonicalClaimPath(project), after, selectedId ?? null, selectedId ?? null, limit + 1) as Array<any>;
    const page = rows.slice(0, limit).map(row => {
      const claim = row.claim ? readProjectDefinitionClaim(row.claim) : undefined;
      const item = { definitionId: row.definition_id, revision: row.revision, value: row.value, updatedAt: row.updated_at };
      const history = this.definitionHistory(project, row.definition_id);
      const occupancy = claim && claim.state !== "released" ? { session: claim.session, state: claim.state, updatedAt: claim.updatedAt } : undefined;
      const saved = history.find(entry => entry.snapshot.session === entry.session && this.sourceDefinition(project, entry.snapshot));
      const key = `definition-last:${JSON.stringify([canonicalClaimPath(project), row.definition_id, row.revision])}`;
      const prior = this.db.prepare("SELECT value FROM meta WHERE key=?").get(key);
      if (prior) {
        const lastExecution = JSON.parse(String(prior.value));
        if (!saved || lastExecution.updatedAt > saved.updatedAt) return { ...item, ...(occupancy && { occupancy }), lastExecution };
      }
      if (!saved) {
        const unknown = history.some(entry => entry.snapshot.definitionSource === undefined) || (row.claim != null && !claim) || (!history.length && occupancy);
        return { ...item, ...(occupancy && { occupancy }), ...(unknown && { lastExecution: { ...occupancy, state: "unknown", source: "unknown" } }) };
      }
      const { snapshot } = saved;
      const owns = claim && claim.ownerRunId === saved.run && claim.session === saved.session && claim.executionId === snapshot.rootId;
      const lastExecution = { session: saved.session, state: owns ? claim.state : "historical", updatedAt: owns ? claim.updatedAt : saved.updatedAt };
      return { ...item, ...(occupancy && { occupancy }), lastExecution: { ...lastExecution, ...this.executionProgress(snapshot, saved.updatedAt, saved.run) } };
    });
    return { items: page, ...(rows.length > limit ? { nextCursor: String(rows[limit - 1].definition_id) } : {}) };
  }
  /** The scheduler may reserve one successor, not replace the execution or its balances. */
  private reserveWorkflowSuccessor(runId: string, input: AdmitInput, predecessor: string): void {
    const before = JSON.parse(input.expectedWorkflowState) as WorkflowState;
    const after = JSON.parse(input.nextWorkflowState) as WorkflowState;
    const task = before.swarm?.tasks.find(t => t.id === input.workflowTaskId);
    const prior = task?.attempts.at(-1);
    const next = after.swarm?.tasks.find(t => t.id === input.workflowTaskId)?.attempts.at(-1);
    const auth = before.executionAuthorization;
    if (!task || !prior || prior.callId !== predecessor || prior.number + 1 !== input.attempt || !next || next.callId !== input.attemptId ||
        task.state !== "ready" || task.decision === "unknown" || before.paused || before.stopped || before.swarm?.state !== "active" ||
        (before.rootId ?? before.swarm.runId) !== input.rootId || before.ownerEpoch !== input.ownerEpoch ||
        before.roleDigests?.[task.id] !== input.roleDigest || (auth && (auth.decisionId !== input.decisionId || auth.session !== input.session || !before.consumed.includes(auth.decisionId))))
      throw new Error("workflow successor no longer authorized for the original task");
    if (before.proposalKind === "direct") {
      if (!auth || !this.db.prepare(`SELECT 1 FROM decisions WHERE decision_id=? AND run_id=? AND session_id=? AND consumed=1
          AND source='trusted-ui' AND action='run' AND scope=? AND execution_binding=json_array(digest,shown_version,generation,?)`)
        .get(auth.decisionId, runId, input.session, auth.scope ?? "", this.executionBinding(before)))
        throw new Error("workflow successor lacks original execution binding");
    }
    const readRetry = task.attempts.length === 1 && task.claims.length > 0 && task.claims.every(c => c.mode === "read") &&
      prior.checkFailure?.startsWith("Contains check failed");
    if (!readRetry) {
      const grant = task.rework;
      if (!grant?.decisionId || !Number.isSafeInteger(grant.used) || !Number.isSafeInteger(grant.budget) || grant.used < 0 || grant.used >= grant.budget)
        throw new Error("workflow successor has no remaining rework budget");
      grant.used++;
    }
    before.generation++;
    task.state = "reserved"; delete task.decision; delete task.waitReason;
    task.attempts.push(next);
    if (JSON.stringify(before) !== input.nextWorkflowState) throw new Error("workflow successor changed frozen scope or balances");
    // Same predecessor key as agent-resume. Any subsequent SQL failure rolls this back too.
    const kind = `workflow:${createHash("sha256").update(input.nextWorkflowState).digest("hex")}`;
    if (!this.db.prepare("INSERT OR IGNORE INTO continuation_claims(run_id,predecessor_id,successor_id,kind,created_at) VALUES(?,?,?,?,?)")
      .run(runId, predecessor, input.attemptId, kind, this.now()).changes) throw new Error("workflow predecessor already has a successor");
  }
  /** Commit authorization, stable task ownership and one attempt reservation atomically. */
  // Called under the same BEGIN IMMEDIATE as reservation or turn consumption.
  private compositeOwner(runId: string, generation: number, state: WorkflowState, switching = false, revisionReview = false, settlingAttempt?: string) {
    const auth = state.executionAuthorization;
    const scope = state.composite;
    if (!auth || !scope || state.proposalKind !== "composite" || state.stopped || (state.paused && !switching && !settlingAttempt) || state.swarm?.state !== "active" ||
        !state.consumed.includes(auth.decisionId) || !state.rootId || !state.targetId || !state.ownerEpoch ||
        (state.goal && !scope.record.proposal.adapterId?.startsWith("dynamic.") &&
          (!state.goal.supervisionPaused || state.goal.completed || state.goal.activeSince !== undefined)))
      throw new Error("inactive composite execution");
    let elapsed = this.now() - (auth.authorizedAt ?? NaN);
    const checkpoint = scope.record.proposal.adapterId?.startsWith("dynamic.") && this.dynamicCheckpoint(runId, state.rootId);
    if (checkpoint) {
      const { snapshot, hash } = JSON.parse(checkpoint.checkpoint);
      const b = snapshot.state.budget;
      if (hash !== createHash("sha256").update(JSON.stringify(snapshot)).digest("hex") || snapshot.definition.decisionId !== auth.decisionId ||
          snapshot.seq !== checkpoint.seq || b.blocked || !Number.isSafeInteger(b.last) || this.now() < b.last || !Number.isSafeInteger(b.elapsedMs) ||
          b.elapsedMs < 0 || (b.activeSince !== null && b.activeSince !== b.last)) throw new Error("unverified Dynamic clock");
      elapsed = b.elapsedMs + (b.activeSince === null ? 0 : this.now() - b.last);
    }
    if (!(elapsed >= 0 && elapsed < (scope.record.proposal.maxMinutes ?? 0) * 60000)) throw new Error("composite deadline expired or invalid");
    const run = this.workflowScope(runId, generation, state.session);
    const decision = this.db.prepare(`SELECT d.composite_extra_turns AS used FROM decisions d JOIN workflows w
      ON w.workflow_id=d.workflow_id AND w.run_id=d.run_id AND w.session_id=d.session_id
      WHERE d.decision_id=? AND d.run_id=? AND d.session_id=? AND w.object_id=? AND w.state=? AND d.generation<=?
      AND (d.source='trusted-ui' OR (d.source='dynamic-derived' AND d.decision_id=('revision-' || ?))) AND d.action='run' AND d.consumed=1 AND d.scope=?
      AND d.execution_binding=json_array(d.digest,d.shown_version,d.generation,?)`)
      .get(auth.decisionId, runId, state.session, state.object, JSON.stringify(state), generation, state.rootId, auth.scope ?? "", this.executionBinding(state)) as { used: number } | undefined;
    if (!decision) throw new Error("composite decision mismatch");
    const claim = this.getProjectDefinition(run.project, "claim:" + state.targetId);
    const owner = claim && readProjectDefinitionClaim(claim.value);
    if (!owner || owner.session !== state.session || owner.ownerRunId !== runId || owner.executionId !== state.rootId ||
        (owner.state !== "active" && !(revisionReview && owner.state === "unknown")))
      throw new Error("composite project claim requires reconciliation");
    return { scope, auth, used: decision.used };
  }

  private stoppedRetry(runId: string, a: import("./workflows/dynamic/checkpoint-types.js").Attempt) {
    if (!a.rejectedForRetry || a.acceptance || !a.stop || !a.receipt || a.receipt.id !== a.dispatch) return false;
    const actual = this.row(a.dispatch), raw = this.receiptForDispatch(runId, a.dispatch);
    return actual.run_id === runId && actual.state === "reported" && actual.stopped === 1 && actual.accepted === 0 &&
      actual.stop_evidence === a.stop && actual.child_id === a.child && actual.observation_state !== "unknown" &&
      actual.observation_state !== "blocked" && !!raw && JSON.parse(raw).result === a.receipt.result;
  }

  // Recovery can launch a pending retry; settlement requires its accepted successor.
  private settledRetry(runId: string, journal: import("./workflows/dynamic/checkpoint-types.js").Journal,
    a: import("./workflows/dynamic/checkpoint-types.js").Attempt) {
    return this.stoppedRetry(runId, a) &&
      journal.attempts.slice(journal.attempts.indexOf(a) + 1).some(other => other.instance === a.instance && other.acceptance && other.stop);
  }

  restoreDynamicOwner(runId: string, generation: number, state: WorkflowState) {
    this.writable();
    this.tx(() => {
      const run = this.workflowScope(runId, generation, state.session);
      const project = canonicalClaimPath(run.project), key = `claim:${state.targetId}`;
      const row = this.getProjectDefinition(project, key);
      const claim = row && readProjectDefinitionClaim(row.value);
      if (row && claim?.state === "unknown" && claim.ownerRunId === runId && state.rootId) {
        const checkpoint = this.dynamicCheckpoint(runId, state.rootId);
        if (!checkpoint) throw new Error("missing Dynamic checkpoint");
        const { snapshot } = JSON.parse(checkpoint.checkpoint) as { snapshot: import("./workflows/dynamic/checkpoint-types.js").DynamicRoot<import("./workflows/dynamic/checkpoint-types.js").Journal> };
        const ids = new Set<string>();
        for (const a of snapshot.state.attempts) {
          if (a.sent === false && a.resumed === false && !a.child && !a.receipt && !a.stop && !a.acceptance && a.id === a.dispatch) {
            const s = snapshot.state as typeof snapshot.state & { control: import("./workflows/dynamic/control.js").RootControl;
              engine: import("./workflows/dynamic/engine.js").EngineState; pending: Record<string, unknown>;
              budget: import("./workflows/dynamic/checkpoint-types.js").Budget };
            const i = Object.values(s.engine.instances).find(x => x.state === "pending" && x.intent?.step.op === "check" &&
              a.instance === JSON.stringify([snapshot.root, snapshot.definition.revision, x.intent.step.id, [x.intent.path]]))?.intent;
            const event = this.db.prepare("SELECT event FROM dynamic_events WHERE run_id=? AND root=? AND operation=?")
              .get(runId, state.rootId, `prepare-check:${a.id}`);
            const preparedGeneration = event?.event && JSON.parse(String(event.event)).change?.generation;
            if (!Number.isSafeInteger(preparedGeneration) || preparedGeneration < 1 || preparedGeneration > snapshot.generation || i?.step.op !== "check" || !Object.hasOwn(snapshot.definition.preview.bindings.checks, i.step.ref) ||
                snapshot.runId !== runId || snapshot.root !== state.rootId || snapshot.session !== state.session || snapshot.project !== project ||
                snapshot.generation > generation || snapshot.generation < 1 || s.control.ownerEpoch !== state.ownerEpoch || i.ownerEpoch !== state.ownerEpoch ||
                s.control.runId !== state.rootId || s.control.flights.length !== 1 || s.control.flights[0].attempt !== a.id ||
                Object.keys(s.pending).length || !s.budget.charged.includes(a.id) || ids.has(a.id) ||
                event?.event !== JSON.stringify({ v: 1, operation: `prepare-check:${a.id}`,
                  change: { id: a.id, ref: i.step.ref, instance: a.instance, generation: preparedGeneration } }) ||
                this.db.prepare("SELECT 1 FROM attempts WHERE dispatch_id=? OR (run_id=? AND task_id=?)").get(a.id, runId, JSON.stringify([state.object, `check.${a.id}`])) ||
                this.db.prepare("SELECT 1 FROM workflow_admissions WHERE run_id=? AND attempt_id=?").get(runId, a.id))
              throw new Error("unverified Dynamic check");
            ids.add(a.id);
            continue;
          }
          const actual = this.row(a.dispatch);
          if ((!this.stoppedRetry(runId, a) && (actual.run_id !== runId || actual.state !== "reported" || actual.stopped !== 1 || actual.accepted !== 1 ||
              actual.observation_state === "unknown" || actual.child_id !== a.child || !actual.stop_evidence || !a.receipt ||
              !a.acceptance || !a.stop || !this.receiptForDispatch(runId, a.dispatch))) || ids.has(a.dispatch)) throw new Error("unverified Dynamic attempt");
          ids.add(a.dispatch);
        }
        const rows = this.db.prepare(`SELECT attempt_id FROM workflow_admissions WHERE run_id=? AND root_id=?`).all(runId, state.rootId);
        if (rows.some(r => !ids.has(String(r.attempt_id)))) throw new Error("unverified Dynamic admission");
        const resolved = reconcileProjectDefinitionRecord(claim, state.session, state.rootId, runId,
          JSON.stringify([checkpoint.seq, snapshot.eventDigest, [...ids]]), this.now());
        if (!resolved) throw new Error("unverified Dynamic claim");
        const next = claimProjectDefinitionRecord(resolved, state.session, state.rootId, runId, this.now());
        if (!next.claimed || this.db.prepare("UPDATE project_definitions SET revision=revision+1,value=?,updated_at=? WHERE project=? AND definition_id=? AND revision=?")
          .run(JSON.stringify({ ...resolved, ...next.value }), this.now(), project, key, row.revision).changes !== 1) throw new Error("changed Dynamic claim");
      }
      this.assertDynamicOwner(runId, generation, state);
    });
  }

  // Local inputs may be recorded while an old writer remains fenced. This
  // validates identity only; it never reconciles a claim or admits work.
  assertDynamicInbox(runId: string, generation: number, state: WorkflowState) {
    const { scope } = this.compositeOwner(runId, generation, state, false, true);
    if (!scope.record.proposal.adapterId?.startsWith("dynamic.") || !this.dynamicCheckpoint(runId, state.rootId!))
      throw new Error("missing Dynamic checkpoint");
  }

  assertDynamicOwner(runId: string, generation: number, state: WorkflowState, settlingAttempt?: string) {
    const { scope } = this.compositeOwner(runId, generation, state, false, false, settlingAttempt);
    const checkpoint = this.dynamicCheckpoint(runId, state.rootId!);
    if (!scope.record.proposal.adapterId?.startsWith("dynamic.") || !checkpoint) throw new Error("missing Dynamic checkpoint");
    if (!settlingAttempt) return;
    // Pause only exempts the stopped, already charged receipt being settled.
    // Never turn this into authorization for a new dispatch or a replay.
    type Journal = import("./workflows/dynamic/checkpoint-types.js").Journal & {
      budget: import("./workflows/dynamic/checkpoint-types.js").Budget;
      control: import("./workflows/dynamic/control.js").RootControl;
    };
    const journal = JSON.parse(checkpoint.checkpoint).snapshot.state as Journal;
    const id = settlingAttempt, row = this.row(id);
    const attempt = journal.attempts.find(a => a.id === id && a.dispatch === id);
    this.current(row, generation);
    if (row.run_id !== runId || row.state !== "reported" || row.stopped !== 1 || row.accepted !== 0 ||
        row.observation_state === "unknown" || row.observation_state === "blocked" || !row.stop_evidence ||
        !attempt?.sent || !attempt.stop || attempt.acceptance || attempt.rejectedForRetry || attempt.child !== row.child_id ||
        attempt.receipt?.id !== id || !this.receiptForDispatch(runId, id) || !journal.budget.charged.includes(id) ||
        journal.control.ownerEpoch !== state.ownerEpoch || journal.control.frozen || journal.control.runId !== state.rootId)
      throw new Error("unverified Dynamic settlement");
    if (row.task_id === JSON.stringify([state.object, `check.${id}`]) && row.child_id === id) return;
    const owner = this.workflowAdmission(runId, state.rootId!, row.task_id);
    if (row.task_id !== JSON.stringify([state.object, `leaf.${id}`]) || owner?.attempt_id !== id ||
        owner.owner_epoch !== state.ownerEpoch || owner.session_id !== state.session || owner.object_id !== state.object)
      throw new Error("Dynamic settlement owner mismatch");
  }

  publishedCompositeStage(runId: string, generation: number, state: WorkflowState, task: string, attempt: string): boolean {
    this.compositeOwner(runId, generation, state);
    return Boolean(this.db.prepare(`SELECT 1 FROM attempts a JOIN workflow_admissions w
      ON w.run_id=a.run_id AND w.attempt_id=a.dispatch_id AND w.task_id=a.task_id
      WHERE a.run_id=? AND a.task_id=? AND a.dispatch_id=? AND a.child_id=? AND a.state IN ('running','reported')
      AND w.session_id=? AND w.object_id=? AND w.root_id=? AND w.owner_epoch=?`)
      .get(runId, JSON.stringify([state.object, task]), attempt, "composite:" + attempt, state.session, state.object, state.rootId!, state.ownerEpoch!));
  }

  startCompositeStage(runId: string, generation: number, state: WorkflowState, task: string, attempt: string): void {
    this.writable();
    this.tx(() => {
      this.compositeOwner(runId, generation, state);
      const key = JSON.stringify([state.object, task]);
      const owner = this.workflowAdmission(runId, state.rootId!, key);
      if (owner?.attempt_id !== attempt || owner.owner_epoch !== state.ownerEpoch || owner.session_id !== state.session ||
          !state.swarm!.tasks.some(item => item.id === task && item.state === "reserved" && item.attempts[0]?.callId === attempt))
        throw new Error("composite reservation changed");
      // Logical stage IDs are root-local, unlike the globally unique child column.
      const result = this.db.prepare(`UPDATE attempts SET state='running',started_at=?,child_id=? WHERE run_id=? AND generation=?
        AND task_id=? AND dispatch_id=? AND state='reserved' AND stopped=0 AND child_id IS NULL`)
        .run(this.now(), "composite:" + attempt, runId, generation, key, attempt);
      if (result.changes !== 1) throw new Error("stage already published or superseded");
    });
  }

  takeCompositeTurn(runId: string, generation: number, state: WorkflowState, attempt: string): boolean {
    this.writable();
    return this.tx(() => {
      const { scope, auth, used } = this.compositeOwner(runId, generation, state);
      const limit = scope.record.proposal.maxTurns! - scope.stages.length;
      if (!Number.isSafeInteger(limit) || used < 0 || used >= limit || !this.db.prepare(`SELECT 1 FROM attempts a
          JOIN workflow_admissions w ON w.attempt_id=a.dispatch_id AND w.run_id=a.run_id
          WHERE a.run_id=? AND a.generation=? AND a.dispatch_id=? AND a.stopped=0 AND a.state='running'
          AND w.root_id=? AND w.object_id=? AND w.owner_epoch=?`).get(runId, generation, attempt, state.rootId!, state.object, state.ownerEpoch!)) return false;
      return this.db.prepare("UPDATE decisions SET composite_extra_turns=composite_extra_turns+1 WHERE decision_id=? AND composite_extra_turns=?")
        .run(auth.decisionId, used).changes === 1;
    });
  }

  /** Unresolved attempts still hold their seat after recovery. Older workflow
   * rows predate dispatch_seats, so derive their category from the owner. */
  activeSeats(runId: string, kind: ConcurrencyKind) {
    const rows = this.db.prepare(`SELECT a.dispatch_id AS id, coalesce(s.root_id,w.root_id) AS root, w.object_id AS objectId,
      s.kind, CASE WHEN s.kind IS NULL THEN f.state END AS legacy
      FROM attempts a LEFT JOIN dispatch_seats s USING(dispatch_id)
      LEFT JOIN workflow_admissions w ON w.run_id=a.run_id AND w.attempt_id=a.dispatch_id
      LEFT JOIN workflows f ON f.run_id=w.run_id AND f.session_id=w.session_id AND f.object_id=w.object_id
      WHERE a.run_id=? AND a.stopped=0 AND (s.kind=? OR (s.kind IS NULL AND w.attempt_id IS NOT NULL))`)
      .all(runId, kind) as { id: string; root?: string; objectId?: string; kind?: string; legacy?: string }[];
    return rows.filter(row => row.kind === kind || (row.legacy && workflowKind(JSON.parse(row.legacy)) === kind));
  }

  runConcurrency(runId: string, session: string, root: string): ConcurrencyLimit | undefined {
    const row = this.db.prepare("SELECT value FROM concurrency_overrides WHERE run_id=? AND session_id=? AND root_id=?")
      .get(runId, session, root) as { value: string } | undefined;
    if (!row) return;
    const value = JSON.parse(row.value);
    if (!validLimit(value)) throw new Error("invalid run concurrency");
    return value;
  }

  concurrencyOwner(runId: string, session: string, root: string): WorkflowState {
    const row = this.db.prepare("SELECT state FROM workflows WHERE run_id=? AND session_id=? AND coalesce(json_extract(state,'$.rootId'),json_extract(state,'$.swarm.runId'))=?")
      .get(runId, session, root) as { state: string } | undefined;
    if (!row || this.runInfo(runId)?.parent_session !== session) throw new Error("unknown concurrency owner");
    return JSON.parse(row.state);
  }

  setRunConcurrency(runId: string, generation: number, session: string, root: string, value?: ConcurrencyLimit) {
    this.tx(() => {
      this.controller(runId, generation);
      const owner = this.concurrencyOwner(runId, session, root);
      if (owner.stopped || owner.swarm?.state !== "active") throw new Error("inactive concurrency owner");
      if (value === undefined) {
        this.db.prepare("DELETE FROM concurrency_overrides WHERE run_id=? AND session_id=? AND root_id=?").run(runId, session, root);
      } else {
        if (!validLimit(value)) throw new Error("invalid run concurrency");
        this.db.prepare(`INSERT INTO concurrency_overrides VALUES(?,?,?,?) ON CONFLICT(run_id,session_id,root_id)
          DO UPDATE SET value=excluded.value`).run(runId, session, root, JSON.stringify(value));
      }
    });
  }

  admit(runId: string, generation: number, input: AdmitInput): AdmitResult {
    this.writable();
    for (const [name, value] of Object.entries(input)) if (name !== "claims" && name !== "nextWorkflowState") text(String(value), name);
    if (!Number.isSafeInteger(input.ownerEpoch) || input.ownerEpoch < 0 || !Number.isSafeInteger(input.attempt) || input.attempt < 1) throw new Error("invalid workflow admission epoch or attempt");
    const scopeRoot = input.workspaceRoot ? canonicalClaimPath(input.workspaceRoot) : null;
    const unknownWrite = input.unknownWrite === true, autoTask = input.autoTask === true;
    const merged = new Map<string, Claim["mode"]>();
    const order = { read: 0, write: 1, exclusive: 2 } as const;
    for (const claim of input.claims) {
      if (!claim || !["read", "write", "exclusive"].includes(claim.mode)) throw new Error("invalid workflow claim");
      const pathValue = canonicalClaimPath(claim.path), prior = merged.get(pathValue);
      if (!prior || order[claim.mode] > order[prior]) merged.set(pathValue, claim.mode);
    }
    const claims = [...merged].map(([pathValue, mode]) => ({ path: pathValue, mode }));
    const reserve = (): AdmitResult => {
      this.controller(runId, generation);
      const workflow = this.db.prepare("SELECT state,workflow_id FROM workflows WHERE run_id=? AND session_id=? AND object_id=?").get(runId, input.session, input.objectId) as { state: string; workflow_id: string } | undefined;
      if (!workflow) throw new Error("workflow changed before admission");
      const active = this.db.prepare("SELECT * FROM workflow_admissions WHERE run_id=? AND root_id=? AND task_id=?").get(runId, input.rootId, input.taskId) as { attempt_id: string; owner_epoch: number } | undefined;
      const savedRoot = JSON.parse(workflow.state) as WorkflowState;
      if (savedRoot.proposalKind === "composite") {
        const { scope, auth } = this.compositeOwner(runId, generation, savedRoot);
        const { dynamic } = input;
        const template = dynamic?.template ?? input.workflowTaskId;
        const stage = scope.stages.find(item => item.taskId === template);
        const definition = scope.record.proposal.tasks.find(item => item.id === template);
        if (!stage || !definition || input.decisionId !== auth.decisionId || input.rootId !== savedRoot.rootId ||
            input.ownerEpoch !== savedRoot.ownerEpoch || input.roleDigest !== savedRoot.roleDigests?.[stage.taskId] ||
            input.taskId !== JSON.stringify([savedRoot.object, input.workflowTaskId]) ||
            (!dynamic && (input.taskDefinition !== JSON.stringify({ stage, definition }) || input.claims.length)) ||
            input.role !== definition.agent || input.attempt !== 1 || active)
          throw new Error("composite stage does not match exclusive root owner");
        const task = savedRoot.swarm!.tasks.find(item => item.id === stage.taskId);
        if (dynamic) {
          const resources = new Set(dynamic.resources.map(file => canonicalClaimPath(path.resolve(scope.project, file))));
          if (!task || !scope.record.proposal.adapterId?.startsWith("dynamic.") || !this.dynamicCheckpoint(runId, input.rootId) ||
              !scopeRoot || scopeRoot !== scope.project || input.workflowTaskId !== `leaf.${input.attemptId}` ||
              !input.modelBinding || resources.size !== claims.length ||
              [...resources].some(file => !claims.some(c => c.mode !== "read" && c.path === file)) ||
              !definition.claims.every(c => dynamic.resources.some(file => file.toLowerCase() === c.path.toLowerCase())))
            throw new Error("dynamic stage scope mismatch");
          if (savedRoot.mode === "crew") {
            // Templates can occur repeatedly. Only expanded, pending stage instances participate.
            const { snapshot } = JSON.parse(this.dynamicCheckpoint(runId, input.rootId)!.checkpoint) as {
              snapshot: import("./workflows/dynamic/checkpoint-types.js").DynamicRoot<{
                engine: import("./workflows/dynamic/engine.js").EngineState;
                children: Record<string, NonNullable<WorkflowState["swarm"]>>;
              }>;
            };
            const unfinished: string[] = [];
            for (const instance of Object.values(snapshot.state.engine.instances)) {
              const i = instance.intent;
              if (instance.state !== "pending" || i?.step.op !== "stage") continue;
              for (const t of snapshot.state.children[i.key].tasks)
                if (t.state !== "accepted") unfinished.push(`g.${i.step.group}.${t.id}`);
            }
            const wave = savedRoot.wave?.[template];
            if (!wave || !unfinished.includes(template) || unfinished.some(id => !(savedRoot.wave?.[id]! >= wave)))
              throw new Error("waiting for current Dynamic Crew wave");
          }
          this.joiningDynamic = { runId, root: input.rootId };
          try { dynamic.commit(); } finally { this.joiningDynamic = undefined; }
        } else if (!task || task.state !== "ready" || task.attempts.length || definition.dependencies.some(id =>
            !savedRoot.swarm!.tasks.some(item => item.id === id && item.state === "accepted")) ||
            savedRoot.mode === "crew" && scope.record.proposal.tasks.some(other => (savedRoot.wave?.[other.id] ?? 1) < (savedRoot.wave?.[definition.id] ?? 1) &&
              !savedRoot.swarm!.tasks.some(item => item.id === other.id && item.state === "accepted")))
          throw new Error("composite prerequisites not accepted");
        if (!task) throw new Error("missing task");
        if (!dynamic) {
          task.state = "reserved";
          task.attempts.push({ number: 1, callId: input.attemptId, childId: stage.objectId, status: "reserved", agent: definition.agent });
        }
        savedRoot.generation++;
        if (JSON.stringify(savedRoot) !== input.nextWorkflowState) throw new Error("unexpected composite state transition");
      }
      if (active?.attempt_id === input.attemptId) {
        const priorAttempt = this.db.prepare("SELECT state FROM attempts WHERE dispatch_id=? AND run_id=?").get(input.attemptId, runId) as { state?: string } | undefined;
        let stateContainsAttempt = false;
        try {
          const saved = JSON.parse(workflow.state) as { ownerEpoch?: unknown; swarm?: { tasks?: Array<{ id?: unknown; attempts?: Array<{ callId?: unknown }> }> } };
          stateContainsAttempt = saved.ownerEpoch === input.ownerEpoch && saved.swarm?.tasks?.some(task => task.id === input.workflowTaskId && task.attempts?.some(attempt => attempt.callId === input.attemptId)) === true;
        } catch { stateContainsAttempt = false; }
        if (priorAttempt?.state === "reserved" && workflow.state === input.nextWorkflowState && active.owner_epoch === input.ownerEpoch && stateContainsAttempt) return { admitted: true as const, attemptId: input.attemptId, ownerEpoch: Number(active.owner_epoch), state: workflow.state };
        throw new Error("workflow admission replay does not match the durable attempt");
      }
      if (workflow.state !== input.expectedWorkflowState) throw new Error("workflow changed before admission");
      if (active && active.owner_epoch !== input.ownerEpoch) throw new Error("stable workflow task belongs to another owner epoch");
      const previous = this.db.prepare("SELECT dispatch_id,accepted,state,stopped,attempt FROM attempts WHERE run_id=? AND task_id=? ORDER BY attempt DESC LIMIT 1").get(runId, input.taskId) as { dispatch_id: string; accepted: number; state: string; stopped: number; attempt: number } | undefined;
      if (previous && (!previous.stopped || !["reported", "not-started"].includes(previous.state))) throw new Error("previous workflow attempt is unresolved");
      const kind = input.dynamic ? "dynamic" : workflowKind(savedRoot);
      const seats = this.activeSeats(runId, kind);
      const capacity = this.runConcurrency(runId, input.session, input.rootId) ?? input.sessionCapacity;
      const programSeats = savedRoot.mode === "solo" ? 1 : savedRoot.swarm?.seats;
      if ((capacity !== undefined && (!validLimit(capacity) || (capacity !== "unlimited" && seats.length >= capacity))) ||
          (programSeats !== undefined && seats.filter(s => s.root === input.rootId && (savedRoot.rootId || s.objectId === input.objectId)).length >= programSeats))
        throw new Error("waiting for a real seat release");
      if (previous && (previous.accepted || active?.attempt_id !== previous.dispatch_id)) throw new Error("workflow predecessor is accepted or not owned by this execution");
      if (previous) this.reserveWorkflowSuccessor(runId, input, previous.dispatch_id);
      if (previous && input.attempt !== previous.attempt + 1) throw new Error("workflow attempt number changed during admission");
      if (!input.workflowTaskId || !input.taskDefinition) throw new Error("workflow task definition is required");
      const taskRow = this.db.prepare("SELECT definition FROM tasks WHERE run_id=? AND task_id=?").get(runId, input.taskId) as { definition?: string } | undefined;
      if (taskRow && taskRow.definition !== input.taskDefinition) throw new Error("workflow task definition changed during admission");
      if (input.decisionId) {
        const decision = this.db.prepare("SELECT consumed,session_id,run_id,generation,workflow_id,action FROM decisions WHERE decision_id=?").get(input.decisionId) as { workflow_id: string; action: string; consumed: number; session_id: string; run_id: string; generation: number } | undefined;
        if (!decision || decision.consumed !== 1 || decision.session_id !== input.session || decision.run_id !== runId || decision.workflow_id !== workflow.workflow_id || decision.generation > generation) throw new Error("workflow authorization decision is not consumed by this owner epoch");
        if (decision.generation !== generation) {
          // Controller takeover never consumes a second decision. Only the same
          // durable execution may continue under its original owner epoch.
          const saved = JSON.parse(workflow.state);
          if (!["run", "approve_run"].includes(decision.action) || saved.executionAuthorization?.decisionId !== input.decisionId ||
              saved.executionAuthorization.session !== input.session || !Array.isArray(saved.consumed) || !saved.consumed.includes(input.decisionId) ||
              (saved.ownerEpoch ?? 1) !== input.ownerEpoch || saved.roleDigests?.[input.dynamic?.template ?? input.workflowTaskId] !== input.roleDigest || !input.roleDigest || saved.stopped || saved.paused)
            throw new Error("workflow authorization does not match recovered execution");
        }
      }
      const activeRows = this.db.prepare("SELECT a.dispatch_id,c.path,c.mode,a.scope_root,a.unknown_write,a.auto_task FROM attempts a LEFT JOIN claims c USING(dispatch_id) WHERE a.stopped=0 AND a.claims_released=0").all() as Array<{ dispatch_id: string; path?: string; mode?: string; scope_root?: string; unknown_write?: number; auto_task?: number }>;
      for (const active of activeRows) {
        if (active.dispatch_id === input.attemptId) continue;
        if (active.path && claims.some(claim => overlaps(claim.path, active.path!) && (claim.mode !== "read" || active.mode !== "read"))) throw new Error("resource conflict");
        if (unknownWrite && scopeRoot && active.path && active.mode !== "read" && overlaps(scopeRoot, active.path)) throw new Error("resource conflict");
        if (unknownWrite && active.unknown_write && scopeRoot && active.scope_root === scopeRoot && (autoTask || active.auto_task)) throw new Error("resource conflict");
        if (active.unknown_write && claims.some(claim => claim.mode !== "read" && (!active.scope_root || overlaps(claim.path, active.scope_root)))) throw new Error("resource conflict");
      }
      const currentState = JSON.parse(input.expectedWorkflowState) as { session?: unknown; object?: unknown; generation?: unknown };
      const nextState = JSON.parse(input.nextWorkflowState) as { session?: unknown; object?: unknown; generation?: unknown; ownerEpoch?: unknown; revision?: unknown; swarm?: { tasks?: Array<{ id?: unknown; state?: unknown; attempts?: Array<Record<string, unknown>>; rework?: { used?: unknown } }> } };
      if (currentState.session !== input.session || currentState.object !== input.objectId
        || nextState.session !== input.session || nextState.object !== input.objectId
        || nextState.ownerEpoch !== input.ownerEpoch
        || !Number.isSafeInteger(currentState.generation) || nextState.generation !== Number(currentState.generation) + 1) {
        throw new Error("workflow state owner epoch or generation mismatch");
      }
      const workflowTask = nextState.swarm?.tasks?.find(task => task.id === input.workflowTaskId);
      const admittedAttempt = workflowTask?.attempts?.find(attempt => attempt.callId === input.attemptId);
      if (input.dynamic ? savedRoot.proposalKind !== "composite" : (!workflowTask || workflowTask.state !== "reserved" || !admittedAttempt || admittedAttempt.status !== "reserved" || admittedAttempt.number !== input.attempt)) throw new Error("next workflow state does not contain the reserved task attempt");
      if (taskRow && taskRow.definition !== input.taskDefinition) throw new Error("workflow task definition changed during admission");
      const result = this.db.prepare("UPDATE workflows SET state=?,state_version=state_version+1,updated_at=? WHERE run_id=? AND session_id=? AND object_id=? AND state=?").run(input.nextWorkflowState, this.now(), runId, input.session, input.objectId, input.expectedWorkflowState);
      if (result.changes !== 1) throw new Error("workflow admission CAS failed");
      if (!taskRow) this.db.prepare("INSERT INTO tasks(run_id,task_id,definition) VALUES(?,?,?)").run(runId, input.taskId, input.taskDefinition);
      if (active) {
        const updated = this.db.prepare("UPDATE workflow_admissions SET session_id=?,object_id=?,attempt_id=?,owner_epoch=?,definition_digest=?,role=?,role_digest=?,model_provider=?,model_id=?,model_source=?,created_at=? WHERE run_id=? AND root_id=? AND task_id=? AND attempt_id=? AND owner_epoch=?").run(
          input.session, input.objectId, input.attemptId, input.ownerEpoch, input.definitionDigest, input.role, input.roleDigest,
          input.modelBinding?.provider ?? null, input.modelBinding?.modelId ?? null, input.modelBinding?.source ?? null, this.now(),
          runId, input.rootId, input.taskId, active.attempt_id, active.owner_epoch,
        );
        if (updated.changes !== 1) throw new Error("workflow task admission owner changed");
      } else {
        this.db.prepare("INSERT INTO workflow_admissions(run_id,session_id,object_id,root_id,task_id,attempt_id,owner_epoch,definition_digest,role,role_digest,model_provider,model_id,model_source,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(runId, input.session, input.objectId, input.rootId, input.taskId, input.attemptId, input.ownerEpoch, input.definitionDigest, input.role, input.roleDigest, input.modelBinding?.provider ?? null, input.modelBinding?.modelId ?? null, input.modelBinding?.source ?? null, this.now());
      }
      this.db.prepare("INSERT INTO attempts(dispatch_id,run_id,task_id,attempt,generation,state,request_id,scope_root,unknown_write,auto_task,reserved_at) VALUES(?,?,?,?,?,'reserved',?,?,?,?,?)").run(input.attemptId, runId, input.taskId, input.attempt, generation, input.requestId ?? null, scopeRoot, unknownWrite ? 1 : 0, autoTask ? 1 : 0, this.now());
      this.db.prepare("INSERT INTO dispatch_seats VALUES(?,?,?)").run(input.attemptId, kind, input.rootId);
      const insert = this.db.prepare("INSERT INTO claims VALUES(?,?,?)");
      for (const claim of claims) insert.run(input.attemptId, claim.path, claim.mode);
      if (input.requestId) {
        const now = this.now();
        this.db.prepare("INSERT INTO request_intents(run_id,request_id,digest,task_id,dispatch_id,state,reason,created_at,updated_at) VALUES(?,?,?,?,?,'reserved','workflow admission',?,?)").run(runId, input.requestId, input.definitionDigest, input.taskId, input.attemptId, now, now);
      }
      return { admitted: true, attemptId: input.attemptId, ownerEpoch: input.ownerEpoch, state: input.nextWorkflowState };
    };
    if (this.reservingLaunch) return reserve();
    const admitted = this.workflowTx({ object: input.objectId }, reserve);
    this.mirrorState(runId, admitted.state);
    return admitted;
  }
  persistSupervisedBinding(runId: string, generation: number, session: string, requestId: string, binding: { provider: string; modelId: string; source: string }): void {
    this.writable();
    text(session, "session"); text(requestId, "request"); text(binding.provider, "provider"); text(binding.modelId, "model"); text(binding.source, "binding source");
    this.tx(() => {
      this.controller(runId, generation);
      const run = this.db.prepare("SELECT parent_session FROM runs WHERE run_id=?").get(runId) as { parent_session?: string } | undefined;
      if (!run || run.parent_session !== session) throw new Error("supervised binding session mismatch");
      const prior = this.db.prepare("SELECT provider,model_id,source FROM supervised_bindings WHERE run_id=? AND session_id=? AND request_id=?").get(runId, session, requestId) as { provider: string; model_id: string; source: string } | undefined;
      if (prior) {
        if (prior.provider !== binding.provider || prior.model_id !== binding.modelId || prior.source !== binding.source) throw new Error("supervised request binding collision");
        return;
      }
      this.db.prepare("INSERT INTO supervised_bindings(run_id,session_id,request_id,provider,model_id,source,created_at) VALUES(?,?,?,?,?,?,?)").run(runId, session, requestId, binding.provider, binding.modelId, binding.source, this.now());
    });
  }
  supervisedBinding(runId: string, session: string, requestId: string): { provider: string; modelId: string; source: string } | undefined {
    const row = this.db.prepare("SELECT provider,model_id,source FROM supervised_bindings WHERE run_id=? AND session_id=? AND request_id=?").get(runId, session, requestId) as { provider?: string; model_id?: string; source?: string } | undefined;
    return row?.provider && row.model_id && row.source ? { provider: row.provider, modelId: row.model_id, source: row.source } : undefined;
  }
  workflowAdmission(runId: string, rootId: string, taskId: string): Readonly<Record<string, unknown>> | undefined {
    return this.db.prepare("SELECT * FROM workflow_admissions WHERE run_id=? AND root_id=? AND task_id=?").get(runId, rootId, taskId) as any;
  }
  // The UI signs the prior snapshot; ownership belongs to the resulting snapshot.
  // Keep both identities together without treating mutable object revisions as controller epochs.
  private executionBinding(state: WorkflowState): string {
    const auth = state.executionAuthorization;
    if (state.proposalKind === "composite" && state.composite && auth && auth.session === state.session &&
        auth.version === "sha256:" + auth.digest && auth.scope?.startsWith("launch:" + state.rootId + ":" + state.targetId + ":" + auth.digest + ":")) {
      // Dynamic execution is authorized independently. Keep the old empty slot
      // so ordinary runs survive attaching, pausing and removing supervision.
      const goalScope = state.composite.record.proposal.adapterId?.startsWith("dynamic.") ? undefined : state.goal?.authorization;
      const frozen = JSON.stringify([state.composite, state.roleDigests, state.swarm?.seats, goalScope,
        (state as WorkflowState & { sourceReceipt?: unknown }).sourceReceipt]);
      return JSON.stringify([state.object, state.ownerEpoch, state.mode, auth.digest, auth.version, auth.authorizedAt,
        createHash("sha256").update(frozen).digest("hex")]);
    }
    if (!auth || auth.session !== state.session || auth.version !== `sha256:${auth.digest}` ||
        auth.scope !== `launch:${state.rootId}:${state.targetId}:${auth.digest}`)
      throw new Error("invalid direct execution binding");
    return JSON.stringify([state.object, state.ownerEpoch, state.mode, auth.digest, auth.version, auth.authorizedAt]);
  }

  private bindExecution(id: string, state: WorkflowState): void {
    const auth = state.executionAuthorization;
    if (!auth || auth.decisionId !== id || !state.consumed.includes(id) ||
        this.db.prepare(`UPDATE decisions SET execution_binding=json_array(digest,shown_version,generation,?)
          WHERE decision_id=? AND session_id=? AND scope=? AND consumed=1 AND execution_binding IS NULL`)
          .run(this.executionBinding(state), id, state.session, auth.scope ?? "").changes !== 1)
      throw new Error("execution decision binding failed");
  }

  // Read-only eligibility for revision review. A quarantined claim cannot dispatch;
  // only the revision transaction may reconcile it after checking every receipt.
  assertRevisionOwner(runId: string, generation: number, state: WorkflowState) {
    const { scope } = this.compositeOwner(runId, generation, state, false, true);
    if (!scope.record.proposal.adapterId?.startsWith("dynamic.") || !this.dynamicCheckpoint(runId, state.rootId!))
      throw new Error("missing Dynamic checkpoint");
  }

  commitDynamicRevision(runId: string, generation: number, before: WorkflowState, root: string,
    initialize: () => { next: WorkflowState; succession: { predecessor: string; seq: number; review: string } }) {
    this.writable();
    this.workflowTx({ object: before.object }, () => {
      this.assertRevisionOwner(runId, generation, before);
      const { session, object, rootId: prior } = before, old = before.executionAuthorization!;
      const identity = this.workflowIdentity(runId, session, object), row = this.dynamicCheckpoint(runId, prior!);
      if (!identity || !row || this.dynamicCheckpoint(runId, root) || this.joiningDynamic)
        throw new Error("invalid revision cursor");
      const { snapshot } = JSON.parse(row.checkpoint);
      const state = snapshot.state;
      if (!state.error || !state.formatFailure || state.complete || state.control.frozen || state.control.paused ||
          state.control.flights.length || Object.keys(state.pending).length || state.control.ownerEpoch !== before.ownerEpoch ||
          state.budget.activeSince !== null || snapshot.definition.version !== before.composite!.record.digest)
        throw new Error("revision requires settled format failure");
      const ids = new Set<string>();
      for (const a of state.attempts) {
        const actual = this.row(a.dispatch), raw = this.receiptForDispatch(runId, a.dispatch);
        if (ids.has(a.dispatch) || actual.run_id !== runId || actual.stopped !== 1 || actual.state !== "reported" ||
            actual.child_id !== a.child || !a.stop || actual.stop_evidence !== a.stop || !raw || !a.receipt ||
            actual.observation_state === "unknown" || actual.observation_state === "blocked" ||
            actual.accepted !== Number(Boolean(a.acceptance)) || JSON.parse(raw).result !== a.receipt.result)
          throw new Error("unverified revision attempt");
        ids.add(a.dispatch);
      }
      const rows = this.db.prepare("SELECT attempt_id,owner_epoch FROM workflow_admissions WHERE run_id=? AND session_id=? AND object_id=? AND root_id=?")
        .all(runId, session, object, prior!);
      if (!rows.length || rows.some(r => r.owner_epoch !== before.ownerEpoch || !ids.has(String(r.attempt_id))))
        throw new Error("unsettled revision admission");
      // Reconcile inside the same transaction as freeze + successor creation.
      // The failed result stays unaccepted; rollback retains quarantine on any drift.
      const project = canonicalClaimPath(before.composite!.project), key = `claim:${before.targetId}`;
      const claim = this.getProjectDefinition(project, key)!;
      const priorClaim = readProjectDefinitionClaim(claim.value);
      if (priorClaim?.state === "unknown") {
        const resolved = reconcileProjectDefinitionRecord(priorClaim, session, prior!, runId,
          JSON.stringify([row.seq, snapshot.eventDigest, [...ids]]), this.now());
        if (!resolved) throw new Error("unverified revision claim");
        const nextClaim = claimProjectDefinitionRecord(resolved, session, prior!, runId, this.now());
        if (!nextClaim.claimed || this.db.prepare("UPDATE project_definitions SET revision=revision+1,value=?,updated_at=? WHERE project=? AND definition_id=? AND revision=?")
          .run(JSON.stringify({ ...resolved, ...nextClaim.value }), this.now(), project, key, claim.revision).changes !== 1)
          throw new Error("revision claim changed");
      }
      this.assertDynamicOwner(runId, generation, before);
      // Replay under the old owner; only the exact successor create may join.
      this.joiningDynamic = { runId, root, create: true };
      let result: ReturnType<typeof initialize>;
      try { result = initialize(); } finally { this.joiningDynamic = undefined; }
      const { next, succession } = result, auth = next.executionAuthorization!, created = this.dynamicCheckpoint(runId, root);
      const child = created && JSON.parse(created.checkpoint).snapshot;
      if (succession.predecessor !== prior || succession.seq !== row.seq || !child || created?.seq !== 1 ||
          JSON.stringify(child.definition.succession) !== JSON.stringify(succession) || child.definition.decisionId !== auth.decisionId ||
          child.definition.version !== next.composite?.record.digest || next.session !== session || next.object !== object ||
          JSON.stringify(next.goal) !== JSON.stringify(before.goal) || JSON.stringify(next.goalHistory) !== JSON.stringify(before.goalHistory) ||
          next.targetId !== before.targetId || next.rootId !== root || next.ownerEpoch !== before.ownerEpoch! + 1 ||
          next.generation !== before.generation + 1 || auth.digest !== old.digest || auth.authorizedAt !== old.authorizedAt ||
          child.state.budget.elapsedMs < state.budget.elapsedMs || JSON.stringify(child.state.budget.charged) !== JSON.stringify(state.budget.charged))
        throw new Error("invalid revision successor");
      this.assertDynamicOwner(runId, generation, before);
      const now = this.now(), operation = `superseded:${root}`;
      const event = JSON.stringify({ v: 1, operation, change: { root, review: succession.review } });
      const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
      state.control.frozen = true; snapshot.seq++; snapshot.eventDigest = hash(event); snapshot.generation = generation;
      this.joiningDynamic = { runId, root: prior! };
      try {
        if (!this.commitDynamic(runId, generation, prior!, row.seq, operation, event, () => JSON.stringify({ snapshot, hash: hash(snapshot) })))
          throw new Error("duplicate revision");
      } finally { this.joiningDynamic = undefined; }
      const activeClaim = this.getProjectDefinition(project, key)!;
      if (this.db.prepare("UPDATE project_definitions SET revision=revision+1,value=?,updated_at=? WHERE project=? AND definition_id=? AND revision=?")
          .run(JSON.stringify({ ...JSON.parse(activeClaim.value), executionId: root, updatedAt: now }), now, project, key, activeClaim.revision).changes !== 1)
        throw new Error("revision claim changed");
      this.db.prepare(`INSERT INTO decisions(decision_id,workflow_id,action,scope,digest,shown_version,session_id,run_id,generation,source,consumed,created_at,consumed_at,composite_extra_turns)
        SELECT ?,workflow_id,'run',?,digest,shown_version,session_id,run_id,?,'dynamic-derived',1,?,?,composite_extra_turns FROM decisions WHERE decision_id=? AND workflow_id=?`)
        .run(auth.decisionId, auth.scope!, generation, now, now, old.decisionId, identity.workflow_id);
      this.bindExecution(auth.decisionId, next);
      if (this.db.prepare("UPDATE workflows SET state=?,state_version=state_version+1,updated_at=? WHERE workflow_id=? AND run_id=? AND state=?")
          .run(JSON.stringify(next), now, identity.workflow_id, runId, JSON.stringify(before)).changes !== 1) throw new Error("revision owner changed");
      this.assertDynamicOwner(runId, generation, next);
    });
  }

  // Join the workflow CAS. A switch may rotate unanswered references, never an external action.
  private rotateDynamicOwner(runId: string, generation: number, before: WorkflowState, next: WorkflowState) {
    const root = before.rootId!, row = this.dynamicCheckpoint(runId, root);
    if (!row?.event) throw new Error("missing Dynamic switch cursor");
    type Live = import("./workflows/dynamic/checkpoint-types.js").Journal & {
      control: import("./workflows/dynamic/control.js").RootControl;
      engine: import("./workflows/dynamic/engine.js").EngineState;
      overlay?: import("./workflows/dynamic/hole.js").Overlay;
      budget: import("./workflows/dynamic/checkpoint-types.js").Budget;
      pending: Record<string, unknown>; error?: string; complete?: boolean;
    };
    const { snapshot } = JSON.parse(row.checkpoint) as { snapshot: import("./workflows/dynamic/checkpoint-types.js").DynamicRoot<Live> };
    const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
    const s = snapshot.state, epoch = next.ownerEpoch!, id = next.executionAuthorization!.decisionId;
    if (snapshot.v !== 1 || snapshot.session !== before.session || snapshot.project !== before.composite!.project ||
        snapshot.root !== root || snapshot.runId !== runId || snapshot.eventDigest !== hash(row.event) ||
        snapshot.definition.version !== before.composite!.record.digest || s.control.ownerEpoch !== before.ownerEpoch ||
        s.engine.ownerEpoch !== before.ownerEpoch || s.control.frozen || s.complete || s.error || s.control.flights.length ||
        Object.keys(s.pending).length || s.attempts.some(a => (!a.acceptance && !this.settledRetry(runId, s, a)) || !a.stop || !a.receipt))
      throw new Error("unresolved Dynamic owner or attempt");
    for (const a of s.attempts) {
      if (this.settledRetry(runId, s, a)) continue;
      const actual = this.row(a.dispatch);
      if (actual.run_id !== runId || actual.stopped !== 1 || actual.accepted !== 1 || !actual.stop_evidence ||
          actual.observation_state === "unknown" || actual.child_id !== a.child || !this.receiptForDispatch(runId, a.dispatch))
        throw new Error("unverified Dynamic switch evidence");
    }
    for (const instance of Object.values(s.engine.instances)) {
      const i = instance.intent;
      if (!i || instance.state !== "pending") continue;
      if (i.ownerEpoch !== before.ownerEpoch) throw new Error("stale Dynamic intent");
      i.ownerEpoch = epoch;
      if (i.step.op === "ask" || i.step.op === "hole") {
        const prior = i.requestId;
        i.requestId = `${i.key}:${epoch}`;
        if (i.site) {
          const priorId = hash(prior), nextId = hash(i.requestId);
          const site = i.site;
          const pending = s.overlay?.pending.find(p => p.staticSiteId === site.staticSiteId && p.instancePath === site.instancePath);
          const reservation = pending?.reservation ?? priorId;
          const charge = s.overlay?.charges.find(c => c.requestId === reservation);
          const index = s.budget.charged.indexOf(reservation);
          if (!pending || !charge || index < 0 || pending.ownerEpoch !== before.ownerEpoch ||
              pending.instancePath !== i.site.instancePath || pending.staticSiteId !== i.site.staticSiteId)
            throw new Error("unresolved Dynamic fill");
          i.site.ownerEpoch = pending.ownerEpoch = epoch;
          pending.requestId = nextId;
          pending.reservation = reservation;
        }
        for (const wait of s.control.waits) if (wait.requestId === prior) {
          wait.requestId = i.requestId; wait.generation = epoch;
        }
      }
    }
    s.control.ownerEpoch = s.engine.ownerEpoch = epoch;
    for (const a of s.attempts) a.producerDecision ??= snapshot.definition.decisionId;
    snapshot.definition.decisionId = id;
    const operation = `switch:${epoch}`, event = JSON.stringify({ v: 1, operation, change: { id, mode: next.mode, epoch } });
    snapshot.generation = generation; snapshot.eventDigest = hash(event); snapshot.seq++;
    this.joiningDynamic = { runId, root };
    try {
      if (!this.commitDynamic(runId, generation, root, row.seq, operation, event, () => JSON.stringify({ snapshot, hash: hash(snapshot) })))
        throw new Error("duplicate Dynamic handoff");
    } finally { this.joiningDynamic = undefined; }
  }

  freezeWorkflow(runId: string, generation: number, session: string, objectId: string, expectedState: string, nextState: string,
    ownerEpoch: number, reason: string, decision?: Decision): void {
    this.writable();
    this.workflowTx({ object: objectId }, () => {
      this.controller(runId, generation);
      const row = this.db.prepare("SELECT workflow_id,state FROM workflows WHERE run_id=? AND session_id=? AND object_id=?")
        .get(runId, session, objectId) as { workflow_id: string; state: string } | undefined;
      if (!row?.workflow_id || row.state !== expectedState) throw new Error("workflow freeze CAS failed");
      const before = JSON.parse(expectedState) as WorkflowState, next = JSON.parse(nextState) as WorkflowState;
      const old = before.executionAuthorization, auth = next.executionAuthorization, now = this.now();
      const composite = before.proposalKind === "composite" && before.composite;
      const dynamic = composite && composite.record.proposal.adapterId?.startsWith("dynamic.");
      const cursor = dynamic ? this.dynamicCheckpoint(runId, before.rootId!) : undefined;
      const suffix = composite ? ":" + createHash("sha256").update(JSON.stringify([old?.scope, cursor?.seq ?? 0])).digest("hex") : "";
      if (reason !== "switch" || !decision?.id || decision.source !== "trusted-ui" || decision.action !== "run" ||
          decision.session !== session || decision.object !== objectId || decision.generation !== before.generation ||
          !Number.isSafeInteger(decision.expiresAt) || decision.expiresAt! <= now || before.consumed.includes(decision.id) ||
          !old || !auth || old.session !== session || !before.consumed.includes(old.decisionId) || old.digest !== decision.digest ||
          old.version !== decision.shownVersion || auth.decisionId !== decision.id || auth.session !== session ||
          auth.version !== "sha256:" + auth.digest || !auth.digest || auth.scope !== decision.scope ||
          decision.scope !== "launch:" + before.rootId + ":" + before.targetId + ":" + auth.digest + suffix)
        throw new Error("invalid or expired switch decision");
      if (before.session !== session || before.object !== objectId || before.stopped || !before.rootId || !before.targetId ||
          (!composite && before.proposalKind !== "direct") || !before.swarm || before.swarm.state !== "active" || before.swarm.ownedChildren.length ||
          before.swarm.tasks.some(t => !["accepted", "ready", "failed"].includes(t.state) || t.decision === "unknown") ||
          !Number.isSafeInteger(before.ownerEpoch) || !Number.isSafeInteger(ownerEpoch) || before.ownerEpoch! + 1 !== ownerEpoch ||
          !Number.isSafeInteger(before.generation) || next.mode === before.mode || !["solo", "crew", "swarm"].includes(next.mode) ||
          next.paused !== before.paused || next.stopped !== before.stopped || next.swarm?.state !== before.swarm.state)
        throw new Error("freeze owner epoch or pending task mismatch");
      // Only scheduler policy and its matching approval may change. Controller
      // generation, object revision and execution ownership are distinct clocks.
      const allowed = structuredClone(before);
      allowed.mode = next.mode;
      if (next.mode === "crew") allowed.wave = next.wave; else delete allowed.wave;
      allowed.ownerEpoch = ownerEpoch; allowed.generation++;
      if (allowed.plan) allowed.approvedDigest = auth.digest;
      allowed.executionAuthorization = auth; allowed.consumed.push(decision.id);
      if (JSON.stringify(allowed) !== nextState) throw new Error("switch changed frozen execution scope");
      const original = this.db.prepare(`SELECT 1 FROM decisions WHERE decision_id=? AND workflow_id=? AND run_id=? AND session_id=?
        AND consumed=1 AND action='run' AND (source='trusted-ui' OR (source='dynamic-derived' AND decision_id=('revision-' || ?))) AND scope=? AND generation<=?
        AND execution_binding=json_array(digest,shown_version,generation,?)`)
        .get(old.decisionId, row.workflow_id, runId, session, dynamic ? before.rootId! : "", old.scope ?? "", generation, this.executionBinding(before));
      if (!original) throw new Error("original execution decision unavailable");
      if (composite) {
        const mode = this.getSessionModeRecord(composite.project, session, runId);
        if (auth.authorizedAt !== old.authorizedAt || composite.record.proposal.supervision !== "none" ||
            (mode && (mode.corrupt || mode.mode !== "normal")) || (mode?.epoch ?? 0) !== composite.modeEpoch)
          throw new Error("invalid composite switch authority");
        this.compositeOwner(runId, generation, before, true);
        if (dynamic) this.rotateDynamicOwner(runId, generation, before, next);
      }
      const unresolved = this.db.prepare(`SELECT 1 FROM workflow_admissions wa LEFT JOIN attempts a ON a.dispatch_id=wa.attempt_id AND a.run_id=wa.run_id
        WHERE wa.run_id=? AND wa.session_id=? AND wa.object_id=? AND NOT EXISTS (
        SELECT 1 FROM dynamic_roots d, json_each(d.checkpoint,'$.snapshot.state.attempts') j
          WHERE ?=1 AND d.run_id=wa.run_id AND d.root=wa.root_id AND d.root=? AND wa.owner_epoch=?
          AND json_extract(j.value,'$.dispatch')=a.dispatch_id AND json_extract(j.value,'$.rejectedForRetry')=1
          AND a.stopped=1 AND a.accepted=0 AND a.state='reported') AND NOT EXISTS (
        SELECT 1 FROM dynamic_roots d WHERE ?=1 AND d.run_id=wa.run_id AND d.root=wa.root_id AND d.root<>?
          AND a.stopped=1 AND a.state='reported' AND a.stop_evidence IS NOT NULL AND coalesce(a.observation_state,'') NOT IN ('unknown','blocked')
          AND json_extract(d.checkpoint,'$.snapshot.state.control.frozen')=1
          AND EXISTS (SELECT 1 FROM dynamic_events e WHERE e.run_id=d.run_id AND e.root=d.root AND e.seq=d.seq AND e.operation LIKE 'superseded:%'))
        AND (wa.owner_epoch<>? OR wa.root_id<>? OR a.dispatch_id IS NULL OR a.stopped<>1
        OR a.state IN ('reserved','running','unknown','blocked') OR a.observation_state='unknown' OR (a.state IN ('reported','accepted') AND a.accepted<>1)) LIMIT 1`)
        .get(runId, session, objectId, dynamic ? 1 : 0, before.rootId, before.ownerEpoch!, dynamic ? 1 : 0, before.rootId, before.ownerEpoch!, before.rootId);
      if (unresolved) throw new Error("workflow owner handoff blocked by unresolved attempt or writer");
      this.db.prepare("INSERT INTO decisions(decision_id,workflow_id,action,scope,digest,shown_version,session_id,run_id,generation,source,consumed,created_at,consumed_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,1,?,?,?)")
        .run(decision.id, row.workflow_id, decision.action, decision.scope, decision.digest, old.version, session, runId, generation, decision.source, now, now, decision.expiresAt!);
      if (composite) this.db.prepare(`UPDATE decisions SET composite_extra_turns=
        (SELECT composite_extra_turns FROM decisions WHERE decision_id=?) WHERE decision_id=?`).run(old.decisionId, decision.id);
      this.bindExecution(decision.id, next);
      const updated = this.db.prepare("UPDATE workflows SET state=?,state_version=state_version+1,updated_at=? WHERE run_id=? AND session_id=? AND object_id=? AND state=?")
        .run(nextState, now, runId, session, objectId, expectedState);
      if (updated.changes !== 1) throw new Error("workflow freeze CAS failed");
      const admissions = this.db.prepare("UPDATE workflow_admissions SET owner_epoch=? WHERE run_id=? AND session_id=? AND object_id=? AND root_id=? AND owner_epoch=?")
        .run(ownerEpoch, runId, session, objectId, before.rootId, before.ownerEpoch!);
      if (!admissions.changes && !(composite && composite.initialTaskIds?.length === 0)) throw new Error("workflow owner handoff has no prior admission to transfer");
    });
  }
  dynamicTemplates(runId: string, revision?: string) {
    const run = this.runInfo(runId);
    if (!run) throw new Error("unknown session run");
    return this.db.prepare("SELECT revision,value FROM dynamic_templates WHERE project=? AND (? IS NULL OR revision=?) ORDER BY revision")
      .all(canonicalClaimPath(run.project), revision ?? null, revision ?? null) as Array<{ revision: string; value: string }>;
  }
  saveDynamicTemplate(runId: string, generation: number, revision: string, value: string, definition?: ProjectFile, notes?: ProjectFile["notes"]): FileReceipt[] {
    this.writable();
    const project = canonicalClaimPath(this.runInfo(runId)!.project);
    this.tx(() => {
      this.controller(runId, generation);
      this.db.prepare("INSERT INTO dynamic_templates VALUES(?,?,?) ON CONFLICT(project,revision) DO NOTHING").run(project, revision, value);
      if (this.dynamicTemplates(runId, revision)[0]?.value !== value) throw new Error("dynamic revision conflict");
    });
    const items = [portableTemplate(revision, JSON.parse(value))];
    if (notes?.purpose || notes?.descriptions) items[0].notes = notes;
    if (definition) items.push(definition);
    if (runId !== this.fileOwner?.run) return items.flatMap(item => {
      const path = workflowRelativePath(item);
      const missing = { id: item.id, revision, path, error: "No project file owner; retry this revision in the original session." };
      return item.kind === "dynamic" ? [missing, { ...missing, path: path.replace("workflow.json", "workflow.md") }] : [missing];
    });
    return this.saveWorkflowFiles(project, items, false, true);
  }
  dynamicRoots(runId: string): string[] {
    return this.db.prepare("SELECT root FROM dynamic_roots WHERE run_id=? ORDER BY root").all(runId).map(row => String(row.root));
  }
  dynamicSuccessors(runId: string, predecessor: string): string[] {
    return this.db.prepare(`SELECT root FROM dynamic_roots WHERE run_id=? AND
      CASE WHEN json_valid(checkpoint) THEN json_extract(checkpoint,'$.snapshot.definition.succession.predecessor') END=? ORDER BY root`)
      .all(runId, predecessor).map(row => String(row.root));
  }
  dynamicCheckpoint(runId: string, root: string) {
    return this.db.prepare(`SELECT r.seq,r.checkpoint,e.event FROM dynamic_roots r LEFT JOIN dynamic_events e USING(run_id,root,seq)
      WHERE r.run_id=? AND r.root=?`).get(runId, root) as { seq: number; checkpoint: string; event: string | null } | undefined;
  }
  dynamicHistory(runId: string, root: string) {
    return this.db.prepare("SELECT seq,operation,event FROM dynamic_events WHERE run_id=? AND root=? ORDER BY seq")
      .all(runId, root) as Array<{ seq: number; operation: string; event: string }>;
  }
  dynamicEvent(runId: string, root: string, operation: string) {
    return this.db.prepare("SELECT seq,operation,event FROM dynamic_events WHERE run_id=? AND root=? AND operation=?")
      .get(runId, root, operation) as { seq: number; operation: string; event: string } | undefined;
  }
  // A duplicate never calls reduce. Reducers are synchronous and must not dispatch external work.
  commitDynamic(runId: string, generation: number, root: string, expected: number, operation: string, event: string,
    reduce: () => string): boolean {
    this.writable(); text(root, "dynamic root"); text(operation, "dynamic operation");
    let previousCheckpoint: string | undefined, nextCheckpoint: string | undefined;
    const commit = () => {
      this.controller(runId, generation);
      const prior = this.db.prepare("SELECT event FROM dynamic_events WHERE run_id=? AND root=? AND operation=?").get(runId, root, operation);
      if (prior) {
        if (prior.event !== event) throw new Error("conflicting dynamic operation");
        return false;
      }
      const current = this.dynamicCheckpoint(runId, root);
      if ((current?.seq ?? 0) !== expected || !Number.isSafeInteger(expected + 1)) throw new Error("stale dynamic cursor");
      const next = reduce(); text(next, "checkpoint");
      previousCheckpoint = current?.checkpoint; nextCheckpoint = next;
      if (!current) this.db.prepare("INSERT INTO dynamic_roots VALUES(?,?,1,?)").run(runId, root, next);
      else this.db.prepare("UPDATE dynamic_roots SET seq=seq+1, checkpoint=? WHERE run_id=? AND root=?").run(next, runId, root);
      this.db.prepare("INSERT INTO dynamic_events VALUES(?,?,?,?,?)").run(runId, root, expected + 1, operation, event);
      return true;
    };
    if (this.joiningDynamic?.runId === runId && this.joiningDynamic.root === root &&
        (this.joiningDynamic.create ? expected === 0 && operation === "create" : expected > 0)) return commit();
    if (this.reservingLaunch && expected === 0 && operation === "create") return commit();
    const changed = this.workflowTx({ root }, commit);
    if (changed && runId === this.fileOwner?.run) {
      try {
        const item = nextCheckpoint && checkpointFile(JSON.parse(nextCheckpoint).snapshot);
        const previous = previousCheckpoint && checkpointFile(JSON.parse(previousCheckpoint).snapshot);
        if (item && JSON.stringify(item) !== JSON.stringify(previous)) this.saveWorkflowFiles(this.runInfo(runId)!.project, [item]);
      } catch { /* committed checkpoint remains authoritative */ }
    }
    return changed;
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
      if (!run.owner) this.quarantineProjectClaimsForRun(runId);
      this.controls.set(runId, { owner, generation });
      return generation;
    });
  }
  releaseControl(runId: string, owner: string, generation: number): void {
    this.writable();
    this.tx(() => {
      this.controller(runId, generation);
      if (this.controls.get(runId)?.owner !== owner) throw new Error("owner mismatch");
      this.quarantineProjectClaimsForRun(runId);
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
      this.quarantineProjectClaimsForRun(runId);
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
  private readonly workflowListeners = new Set<(change: { object?: string; root?: string }) => void>();

  onWorkflowCommit(refresh: (change: { object?: string; root?: string }) => void): () => void {
    this.workflowListeners.add(refresh);
    return () => { this.workflowListeners.delete(refresh); };
  }

  // Nested launch admissions share the outer transaction. Never notify on rollback.
  private workflowTx<T>(change: { object?: string; root?: string }, fn: () => T): T {
    const result = this.tx(fn);
    for (const refresh of this.workflowListeners) {
      try { refresh(change); } catch { /* display cannot invalidate a committed write */ }
    }
    return result;
  }

  workflowFileIndex(project: string): ProjectFileIndexStore {
    const canonical = canonicalClaimPath(project);
    const ledger = this;
    return {
      get(kind, id) {
        const row = ledger.db.prepare("SELECT relative,content,summary,digest FROM project_file_index WHERE project=? AND kind=? AND object_id=?").get(canonical, kind, id) as { relative: string; content: string; summary?: string; digest: string } | undefined;
        if (!row || workflowDigestText(row.content) !== row.digest) return undefined;
        return { relative: row.relative, content: row.content, ...(row.summary === undefined ? {} : { summary: row.summary }) };
      },
      put(kind, id, index) {
        ledger.db.prepare("INSERT INTO project_file_index(project,kind,object_id,relative,digest,content,summary) VALUES(?,?,?,?,?,?,?) ON CONFLICT(project,kind,object_id) DO UPDATE SET relative=excluded.relative,digest=excluded.digest,content=excluded.content,summary=excluded.summary")
          .run(canonical, kind, id, index.relative, workflowDigestText(index.content), index.content, index.summary ?? null);
      },
    };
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
  /** A controller boundary makes an active cross-session project claim uncertain, never free. */
  private quarantineProjectClaimsForRun(runId: string): void {
    const run = this.db.prepare("SELECT project,parent_session FROM runs WHERE run_id=?").get(runId) as { project?: string; parent_session?: string } | undefined;
    if (!run?.project || !run.parent_session) return;
    const project = canonicalClaimPath(run.project);
    const rows = this.db.prepare("SELECT definition_id,revision,value FROM project_definitions WHERE project=? AND definition_id LIKE 'claim:%'").all(project) as Array<{ definition_id: string; revision: number; value: string }>;
    for (const row of rows) {
      const current = readProjectDefinitionClaim(row.value);
      if (!current || current.state !== "active" || (current.ownerRunId !== undefined && current.ownerRunId !== runId)) continue;
      if (current.ownerRunId === undefined && current.session !== run.parent_session) continue;
      const next = settleProjectDefinitionRecord(current, current.session, current.executionId, runId, "unknown", this.now());
      if (!next) continue;
      const updated = this.db.prepare("UPDATE project_definitions SET revision=?,value=?,updated_at=? WHERE project=? AND definition_id=? AND revision=?").run(row.revision + 1, JSON.stringify(next), this.now(), project, row.definition_id, row.revision);
      if (updated.changes !== 1) throw new Error("project definition claim changed during controller recovery");
    }
  }
  createRun(scope: RunScope): void {
    this.writable(); text(scope.runId, "run"); text(scope.project, "project"); text(scope.parentSession, "parent session");
    this.db.prepare("INSERT INTO runs(run_id,project,parent_session) VALUES(?,?,?)").run(scope.runId, scope.project, scope.parentSession);
  }
  /** Pi reserves the file name before its first assistant turn. Pin the
   * resulting file only to the already bound run, never to a different path. */
  materializeSessionRun(runId: string, file: string): void {
    this.writable();
    const stat = statSync(file, { bigint: true, throwIfNoEntry: false });
    if (!stat?.isFile() || !stat.ino || stat.birthtimeNs <= 0n) return;
    this.db.prepare("UPDATE run_origins SET file_id=? WHERE run_id=? AND session_path=? AND file_id IS NULL")
      .run(`${stat.dev}:${stat.ino}:${stat.birthtimeNs}`, runId, canonicalClaimPath(file));
  }
  /** Keep the original run key for handoff. Copies with the same host ID get
   * independent runs, including when both sessions are open concurrently. */
  bindSessionRun(project: string, session: string, file: string | undefined): string {
    this.writable();
    const base = runIdFor(project, session);
    const source = file ? canonicalClaimPath(file) : "";
    const stat = file ? statSync(file, { bigint: true, throwIfNoEntry: false }) : undefined;
    const id = stat?.isFile() && stat.ino && stat.birthtimeNs > 0n
      ? `${stat.dev}:${stat.ino}:${stat.birthtimeNs}` : null;
    return this.tx(() => {
      const bind = (run: string) => {
        const row = this.db.prepare("SELECT session_path,file_id FROM run_origins WHERE run_id=?").get(run) as
          { session_path: string; file_id: string | null } | undefined;
        if (!row) {
          this.db.prepare("INSERT INTO run_origins VALUES(?,?,?)").run(run, source, id);
          return true;
        }
        if (row.session_path !== source || (row.file_id && row.file_id !== id)) return false;
        if (!row.file_id && id) this.db.prepare("UPDATE run_origins SET file_id=? WHERE run_id=?").run(id, run);
        return true;
      };
      const legacy = this.db.prepare("SELECT 1 FROM runs WHERE run_id=? AND project=? AND parent_session=?").get(base, project, session);
      const known = this.db.prepare("SELECT 1 FROM run_origins WHERE run_id=?").get(base);
      // Old ledgers did not record a file origin. Neither a copy nor the first
      // file to open may claim their decisions or controller generation.
      if ((!legacy || known) && bind(base)) return base;
      const alternate = (identity: string | null) => createHash("sha256").update(JSON.stringify([base, source, identity])).digest("hex");
      const copy = alternate(null);
      if (bind(copy)) return copy;
      if (id && bind(alternate(id))) return alternate(id);
      return randomUUID();
    });
  }
  /** Historical unbound run is diagnostic only; do not attach its controller. */
  unverifiedSessionHistory(project: string, session: string) {
    const runId = runIdFor(project, session);
    if (this.db.prepare("SELECT 1 FROM run_origins WHERE run_id=?").get(runId)) return undefined;
    const row = this.db.prepare("SELECT run_id FROM runs WHERE run_id=? AND project=? AND parent_session=?").get(runId, project, session);
    if (!row) return undefined;
    return {
      run: this.runInfo(runId),
      workflows: this.db.prepare("SELECT state FROM workflows WHERE run_id=? AND session_id=? ORDER BY object_id").all(runId, session)
        .map((item: any) => JSON.parse(item.state)),
      attempts: this.attemptsForRun(runId), receipts: this.receiptsForRun(runId),
      controlRecoveries: this.controlRecoveries(runId),
      decisions: this.db.prepare("SELECT * FROM decisions WHERE run_id=? ORDER BY created_at").all(runId),
    };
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
      this.quarantineProjectClaimsForRun(runId);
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
  reserve(identity: Reservation, claims: Claim[], scope: { workspaceRoot?: string; unknownWrite?: boolean; autoTask?: boolean; seat?: { kind: ConcurrencyKind; root?: string; limit: ConcurrencyLimit } } = {}): void {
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
      this.db.prepare("INSERT INTO attempts(dispatch_id,run_id,task_id,attempt,generation,state,request_id,scope_root,unknown_write,auto_task,reserved_at,queued_at) VALUES(?,?,?,?,?,'reserved',?,?,?,?,?,?)").run(identity.dispatchId, identity.runId, identity.taskId, identity.attempt, identity.generation, identity.requestId ?? null, scopeRoot, unknownWrite ? 1 : 0, autoTask ? 1 : 0, this.now(), intent?.created_at ?? null);
      if (scope.seat) {
        const { kind, root, limit } = scope.seat;
        if (!validLimit(limit) || (limit !== "unlimited" && this.activeSeats(identity.runId, kind).length >= limit))
          throw new Error("waiting for a real seat release");
        this.db.prepare("INSERT INTO dispatch_seats VALUES(?,?,?)").run(identity.dispatchId, kind, root ?? null);
      }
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
    this.tx(() => { const r = this.row(dispatchId); this.current(r, generation); if (r.state !== "reserved" || !r.child_id) throw new Error("not startable"); this.db.prepare("UPDATE attempts SET state='running',started_at=? WHERE dispatch_id=?").run(this.now(), dispatchId); });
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
        // A receipt does not prove delivery or settlement of a Goal wake.
        // Keep that distinct responsibility pending for reconciliation.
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
      // A later controller or a manual clearance proves release, not when execution ended.
      const end = !r.stopped && r.unknown_since == null && r.observation_state !== "unknown" &&
        r.current_generation === r.generation && controllerRunId === undefined ? this.now() : null;
      this.db.prepare("UPDATE attempts SET stopped=1,stop_evidence=?,stopped_at=COALESCE(stopped_at,?) WHERE dispatch_id=?").run(evidence, end, dispatchId);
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
  // Preserve existing mode rows for canonical sessions and legacy callers.
  // An imported copy must neither inherit nor overwrite the original mode.
  private modeSession(project: string, session: string, runId?: string) {
    if (!runId || runId === runIdFor(project, session)) return session;
    return this.db.prepare("SELECT 1 FROM run_origins WHERE run_id=?").get(runId) ? `copy:${runId}` : session;
  }
  setSessionMode(runId: string, generation: number, mode: "normal" | "plan", selectedObject?: string): Readonly<{ mode: string; epoch: number }> {
    this.writable();
    if (mode !== "normal" && mode !== "plan") throw new Error("invalid session mode");
    if (selectedObject !== undefined && (typeof selectedObject !== "string" || !selectedObject.trim())) throw new Error("invalid selected object");
    return this.workflowTx({}, () => {
      this.controller(runId, generation);
      const run = this.db.prepare("SELECT project,parent_session FROM runs WHERE run_id=?").get(runId) as { project: string; parent_session: string } | undefined;
      if (!run) throw new Error("unknown run");
      const modeSession = this.modeSession(run.project, run.parent_session, runId);
      const prior = this.db.prepare("SELECT epoch FROM session_modes WHERE project=? AND session_id=?").get(run.project, modeSession) as { epoch: number } | undefined;
      const epoch = (prior?.epoch ?? 0) + 1;
      this.db.prepare("INSERT INTO session_modes(project,session_id,mode,epoch,updated_at,selected_object,corrupt) VALUES(?,?,?,?,?,?,0) ON CONFLICT(project,session_id) DO UPDATE SET mode=excluded.mode,epoch=excluded.epoch,updated_at=excluded.updated_at,selected_object=excluded.selected_object,corrupt=0").run(run.project, modeSession, mode, epoch, this.now(), selectedObject ?? null);
      return { mode, epoch };
    });
  }
  getSessionMode(project: string, session: string): Readonly<{ mode: string; epoch: number }> | undefined {
    const row = this.db.prepare("SELECT mode,epoch FROM session_modes WHERE project=? AND session_id=?").get(project, session) as { mode: string; epoch: number } | undefined;
    return row && { mode: row.mode, epoch: row.epoch };
  }
  /** Full explicit-mode row; invalid/corrupt stored values are surfaced, never inferred from drafts. */
  getSessionModeRecord(project: string, session: string, runId?: string): Readonly<{ mode: string; epoch: number; selectedObject?: string; corrupt: boolean }> | undefined {
    const row = this.db.prepare("SELECT mode,epoch,selected_object,corrupt FROM session_modes WHERE project=? AND session_id=?").get(project, this.modeSession(project, session, runId)) as { mode: string; epoch: number; selected_object: string | null; corrupt: number } | undefined;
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
        this.db.prepare("UPDATE messages SET delivery=COALESCE(?,delivery),successor_agent_id=COALESCE(?,successor_agent_id),reason=?,updated_at=? WHERE message_id=?").run(fields.delivery ?? null, fields.successorAgentId ?? null, fields.reason === undefined ? row.reason : fields.reason, now, messageId);
        return this.db.prepare("SELECT * FROM messages WHERE message_id=?").get(messageId) as any;
      }
      if (!allowed[row.phase]?.includes(toPhase)) {
        if (["observed", "notice", "cancelled", "rejected"].includes(row.phase)) return row;
        const e: any = new Error(`invalid message transition ${row.phase} -> ${toPhase}`); e.code = "stale_transition"; throw e;
      }
      const now = this.now();
      this.db.prepare("UPDATE messages SET phase=?,delivery=COALESCE(?,delivery),successor_agent_id=COALESCE(?,successor_agent_id),reason=?,updated_at=? WHERE message_id=?").run(toPhase, fields.delivery ?? null, fields.successorAgentId ?? null, fields.reason === undefined ? row.reason : fields.reason, now, messageId);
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
  unresolvedMessagesForTarget(runId: string, agentId: string): ReadonlyArray<Record<string, any>> {
    return this.db.prepare(`SELECT * FROM messages WHERE run_id=? AND phase IN ('pending','queued','submitting','submitted')
      AND COALESCE(successor_agent_id,agent_id)=?`).all(runId, agentId) as Array<Record<string, unknown>>;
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
      this.db.prepare("DELETE FROM continuation_claims WHERE run_id=? AND predecessor_id=? AND successor_id=? AND kind NOT LIKE 'workflow:%'").run(runId, predecessorId, successorId);
    });
  }
  getContinuationClaim(runId: string, predecessorId: string): Readonly<Record<string, unknown>> | undefined {
    return this.db.prepare("SELECT * FROM continuation_claims WHERE run_id=? AND predecessor_id=?").get(runId, predecessorId) as any;
  }

  /** Read-only inventory for diagnostics; never mutates or begins a write transaction. */
  stats(): Readonly<Record<string, unknown>> {
    const get = (sql: string) => { try { return (this.db.prepare(sql).get() as any)?.n ?? null; } catch { return null; } };
    let bytes: number | null = null;
    try {
      const pathValue = (this.db.prepare("PRAGMA database_list").all() as Array<{ name: string; file: string }>).find(row => row.name === "main")?.file;
      if (pathValue) bytes = statSync(pathValue).size;
    } catch { /* size unavailable */ }
    const earliest = get("SELECT MIN(rowid) AS n FROM runs");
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
      earliestRunRow: earliest,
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
          // A legacy interval has no proven end, even after detach or completion.
          if (state?.goal?.activeSince !== undefined || state?.goalHistory?.some((g: { activeSince?: number }) => g.activeSince !== undefined)) { openWorkflow = true; break; }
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
