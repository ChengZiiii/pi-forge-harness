/**
 * Forge runtime state machine.
 *
 * Owns readiness/fencing for the Forge capability set. The extension registers
 * tools/commands lazily but must not dispatch work, execute workflows, schedule
 * jobs, or touch SQLite until a session has acquired durable control and the
 * runtime has reached `ready`. Failures degrade instead of tearing down Pi.
 */

export type ForgeRuntimeState =
  | "disabled"
  | "initializing"
  | "ready"
  | "degraded"
  | "stopping"
  | "stopped";

export interface ForgeRuntimeStatus {
  state: ForgeRuntimeState;
  enabled: boolean;
  epoch: number;
  sessionId?: string;
  project?: string;
  dataRoot?: string;
  runId?: string;
  owner?: string;
  generation?: number;
  ledgerOpen: boolean;
  reason?: string;
  updatedAt: number;
}

export class ForgeRuntime {
  private state: ForgeRuntimeState = "disabled";
  private epoch = 0;
  private sessionId?: string;
  private project?: string;
  private dataRoot?: string;
  private runId?: string;
  private owner?: string;
  private generation?: number;
  private ledgerOpen = false;
  private reason?: string;
  private updatedAt = Date.now();
  private readonly listeners = new Set<(status: ForgeRuntimeStatus) => void>();

  /** Whether the master switch allows Forge to initialize. */
  static enabled(env: NodeJS.ProcessEnv = process.env): boolean {
    return env.PI_FORGE_ENABLED !== "0";
  }

  getState(): ForgeRuntimeState { return this.state; }
  getEpoch(): number { return this.epoch; }
  isReady(): boolean { return this.state === "ready" && this.ledgerOpen; }
  isDegraded(): boolean { return this.state === "degraded" || this.state === "disabled" || this.state === "stopped"; }
  getReason(): string | undefined { return this.reason; }

  status(): ForgeRuntimeStatus {
    return {
      state: this.state,
      enabled: this.state !== "disabled",
      epoch: this.epoch,
      sessionId: this.sessionId,
      project: this.project,
      dataRoot: this.dataRoot,
      runId: this.runId,
      owner: this.owner,
      generation: this.generation,
      ledgerOpen: this.ledgerOpen,
      reason: this.reason,
      updatedAt: this.updatedAt,
    };
  }

  onChange(listener: (status: ForgeRuntimeStatus) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private setState(state: ForgeRuntimeState, reason?: string): void {
    this.state = state;
    this.reason = reason;
    this.updatedAt = Date.now();
    const snapshot = this.status();
    for (const listener of [...this.listeners]) {
      try { listener(snapshot); } catch { /* listeners must not break state transitions */ }
    }
  }

  /** Start an initialization epoch. Any earlier epoch becomes stale immediately. */
  begin(sessionId: string, project: string, dataRoot: string): number {
    this.epoch++;
    this.sessionId = sessionId;
    this.project = project;
    this.dataRoot = dataRoot;
    this.runId = undefined;
    this.owner = undefined;
    this.generation = undefined;
    this.ledgerOpen = false;
    this.setState("initializing");
    return this.epoch;
  }

  /** Confirm an initialization step still belongs to the current epoch. */
  assertEpoch(epoch: number): void {
    if (epoch !== this.epoch) throw new Error("stale forge runtime epoch");
    if (this.state !== "initializing" && this.state !== "ready") throw new Error(`forge runtime ${this.state}${this.reason ? `: ${this.reason}` : ""}`);
  }

  bind(epoch: number, binding: { runId: string; owner: string; generation: number; ledgerOpen?: boolean }): void {
    this.assertEpoch(epoch);
    this.runId = binding.runId;
    this.owner = binding.owner;
    this.generation = binding.generation;
    if (binding.ledgerOpen !== undefined) this.ledgerOpen = binding.ledgerOpen;
  }

  markReady(epoch: number): boolean {
    if (epoch !== this.epoch || !this.ledgerOpen || !this.runId || !this.owner || this.generation === undefined) return false;
    if (this.state !== "initializing") return false;
    this.setState("ready");
    return true;
  }

  /** Mark the runtime unusable without throwing into Pi; fences all dispatch. */
  degrade(reason: string, epoch?: number): void {
    if (epoch !== undefined && epoch !== this.epoch) return;
    this.ledgerOpen = false;
    this.setState("degraded", reason || "unknown runtime failure");
  }

  beginStopping(epoch?: number): void {
    if (epoch !== undefined && epoch !== this.epoch) {
      // A stale epoch must not stop a newer session, but shutdown of the
      // current session is allowed to fence everything.
      return;
    }
    this.setState("stopping");
  }

  markStopped(): void {
    this.ledgerOpen = false;
    this.setState("stopped");
  }

  /** A degraded/stopped runtime never silently resumes without a new begin(). */
  resetDisabled(): void {
    this.ledgerOpen = false;
    this.runId = undefined;
    this.owner = undefined;
    this.generation = undefined;
    this.setState("disabled");
  }

  canDispatch(): { ok: boolean; reason?: string } {
    if (this.state === "disabled") return { ok: false, reason: "Forge is disabled (PI_FORGE_ENABLED=0)" };
    if (this.state === "initializing") return { ok: false, reason: "Forge runtime is still initializing" };
    if (this.state === "degraded") return { ok: false, reason: `Forge runtime degraded: ${this.reason ?? "unknown failure"}` };
    if (this.state === "stopping" || this.state === "stopped") return { ok: false, reason: "Forge runtime is stopping" };
    if (this.state !== "ready" || !this.ledgerOpen) return { ok: false, reason: "Forge runtime not ready: durable ledger unavailable" };
    return { ok: true };
  }

  assertDispatchable(): void {
    const check = this.canDispatch();
    if (!check.ok) throw new Error(`Forge runtime not ready: ${check.reason}`);
  }

  isCurrent(epoch: number): boolean {
    return epoch === this.epoch && this.state === "ready" && this.ledgerOpen;
  }
}
