/**
 * background-contract.ts — Leaf types shared by AgentManager and the
 * background command runtime. Kept import-free locally so the module graph
 * agent-manager → agent-runner → tool → background → contract stays acyclic.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export type BackgroundAdmissionFailureCode =
  | "dispatch"
  | "identity"
  | "role"
  | "permission"
  | "capacity"
  | "conflict"
  | "unconfirmed";

export type BackgroundRequesterSnapshot = {
  sessionId: string;
  project: string;
  worker?: string;
  workerType?: string;
  /** Opaque per-attempt token; rotates on resume or replacement of the same worker ID. */
  workerAttempt?: string;
  /** Per-ancestor attempt tokens aligned with `ancestors`. */
  ancestorAttempts?: string[];
  /** Authorization generation for the worker role; changes on observed revocation/reconfiguration. */
  roleEpoch?: number;
  ancestors: string[];
  roleFingerprint?: string;
  authDigest: string;
};

export type BackgroundRequesterInspection =
  | { ok: true; value: BackgroundRequesterSnapshot }
  | { ok: false; code: BackgroundAdmissionFailureCode; reason: string };

export type BackgroundCommandAdmission =
  | { ok: true; seatId: string; requester: BackgroundRequesterSnapshot; release: () => boolean }
  | { ok: false; code: BackgroundAdmissionFailureCode; reason: string };

export type BackgroundAuthorizationInput = {
  ctx: ExtensionContext;
  sessionId: string;
  project: string;
  worker?: string;
  workerType?: string;
  workerAttempt?: string;
  ancestorAttempts?: string[];
  roleEpoch?: number;
  ancestors?: string[];
  roleFingerprint?: string;
  /** Opaque binding digest captured at admission; revalidated when supplied. */
  authDigest?: string;
  /** Launch-time checks require the exact worker attempt to still be running. */
  requireActive?: boolean;
};

export type BackgroundAuthorizationResult =
  | { ok: true }
  | { ok: false; code: "dispatch" | "identity" | "revoked"; reason: string };

/** Live permission owner for a background request (root owner for Worker requests). */
export type BackgroundPermissionOwner = {
  sessionId?: string;
  project?: string;
  projectTrusted?: boolean;
  isProjectTrusted?: () => boolean;
};

export type BackgroundCapacitySnapshot = {
  active: number;
  max: number | "unlimited";
  running: number;
  starting: number;
  commands: number;
};

/**
 * Structural port implemented by AgentManager. The shell layer depends on
 * this interface rather than importing AgentManager (dependency inversion),
 * which keeps agent-manager → agent-runner → tool → background acyclic.
 */
export interface BackgroundManagerPort {
  setUnconfirmedShellProbe(probe: ((cwd: string) => boolean) | undefined): void;
  inspectBackgroundRequester?(ctx: ExtensionContext, worker?: string): BackgroundRequesterInspection;
  admitBackgroundCommand(input: {
    ctx: ExtensionContext;
    worker?: string;
    cwd: string;
    requestId: string;
  }): BackgroundCommandAdmission;
  /**
   * Adopt an already-running foreground command that reached its wait deadline.
   * Implementations must revalidate owner/cwd identity but must not run a new
   * approval dialog or start a second process.
   */
  adoptBackgroundCommand?(input: {
    ctx: ExtensionContext;
    worker?: string;
    cwd: string;
    requestId: string;
  }): BackgroundCommandAdmission;
  validateBackgroundAuthorization(input: BackgroundAuthorizationInput): BackgroundAuthorizationResult;
  /** Live owning permission owner; Worker requests resolve to the root main context. */
  resolveBackgroundPermissionOwner?(input: { ctx: ExtensionContext; worker?: string }): BackgroundPermissionOwner | undefined;
  onOwnerStopped(listener: (ownerId: string, reason: string) => void): () => void;
  getBackgroundCapacity(): BackgroundCapacitySnapshot;
}
