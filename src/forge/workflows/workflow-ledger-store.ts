import { canonicalClaimPath, type ForgeLedger } from "../ledger.js";
import { readProjectDefinitionClaim } from "./project-definition-storage.js";
import type { WorkflowStore } from "./workflow-launch-types.js";

export class LedgerWorkflowStore implements WorkflowStore {
  private readonly canonicalProject: string;
  constructor(private readonly ledger: ForgeLedger, private readonly runId: string, private readonly generation: () => number | undefined, project: string) {
    this.canonicalProject = canonicalClaimPath(project);
  }
  get(id: string): unknown {
    this.requireRunScope();
    const row = this.ledger.getProjectDefinition(this.canonicalProject, id);
    if (!row) return undefined;
    if (id.startsWith("claim:")) {
      const claim = readProjectDefinitionClaim(row.value);
      return { ...(claim ?? { state: "unknown" }), revision: row.revision };
    }
    try {
      const parsed = JSON.parse(row.value) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { state: "unknown", revision: row.revision };
      return { ...(parsed as Record<string, unknown>), revision: row.revision };
    } catch { return { state: "unknown", revision: row.revision }; }
  }
  claim(definitionId: string, session: string, executionId: string): { claimed: boolean; state: string; reason?: string } {
    const generation = this.generation();
    if (generation === undefined) return { claimed: false, state: "unknown", reason: "workflow store is read-only without current owner control" };
    try {
      const run = this.requireRunScope(session);
      if (!run) return { claimed: false, state: "unknown", reason: "workflow store project scope mismatch" };
      const result = this.ledger.claimProjectDefinition(this.runId, generation, this.canonicalProject, definitionId, session, executionId);
      return result.claimed ? { claimed: true, state: result.state } : { claimed: false, state: result.state, reason: result.reason };
    } catch (error) {
      return { claimed: false, state: "unknown", reason: error instanceof Error ? error.message : "project definition claim conflicted" };
    }
  }
  settleClaim(definitionId: string, session: string, executionId: string, state: "released" | "unknown"): boolean {
    const generation = this.generation();
    if (generation === undefined) throw new Error("workflow store is read-only without current owner control");
    this.requireRunScope(session);
    return this.ledger.settleProjectDefinition(this.runId, generation, this.canonicalProject, definitionId, session, executionId, state);
  }
  /** Resolve a quarantined claim only with identity-matched independent evidence. */
  reconcileClaim(definitionId: string, session: string, executionId: string, evidence: string): boolean {
    const generation = this.generation();
    if (generation === undefined) throw new Error("workflow store is read-only without current owner control");
    this.requireRunScope(session);
    return this.ledger.reconcileProjectDefinitionClaim(this.runId, generation, this.canonicalProject, definitionId, session, executionId, evidence);
  }
  put(id: string, expectedRevision: number | undefined, value: unknown): { revision: number } {
    const generation = this.generation();
    if (generation === undefined) throw new Error("workflow store is read-only without current owner control");
    this.requireRunScope();
    const encoded = JSON.stringify(value);
    if (typeof encoded !== "string") throw new Error("project definition must be JSON serializable");
    const revision = this.ledger.setProjectDefinition(this.runId, generation, this.canonicalProject, id, expectedRevision, encoded);
    return { revision };
  }
  list(cursor?: string, limit = 20): { items: unknown[]; nextCursor?: string } {
    this.requireRunScope();
    return this.ledger.listProjectDefinitions(this.canonicalProject, cursor, limit);
  }
  private requireRunScope(session?: string): true {
    const run = this.ledger.runInfo(this.runId);
    if (!run || canonicalClaimPath(run.project) !== this.canonicalProject || (session !== undefined && run.parent_session !== session)) {
      throw new Error("workflow store project scope mismatch");
    }
    return true;
  }
}

export function projectWorkflowStore(ledger: ForgeLedger, runId: string, generation: () => number | undefined, project: string): LedgerWorkflowStore {
  return new LedgerWorkflowStore(ledger, runId, generation, project);
}
