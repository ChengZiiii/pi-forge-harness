import type { Preview } from "./program.js";

export type Succession = { predecessor: string; seq: number; review: string };
export type Definition = { sourceDraft?: import("./typed-adapter.js").SourceDraft; succession?: Succession; source: string; version: string; decisionId: string; revision: string; preview: Preview };
export type DynamicRoot<T> = {
  v: 1; project: string; session: string; runId: string; root: string; definition: Definition;
  seq: number; generation: number; eventDigest: string; state: T;
};

export type Attempt = {
  rejectedForRetry?: boolean;
  producerDecision?: string; // Preserved by the trusted switch transaction only.
  id: string; instance: string; dispatch: string; child?: string; sent: boolean; resumed: boolean;
  receipt?: { id: string; result: unknown }; stop?: string; acceptance?: string; recoveryEvidence?: string;
};
export type Journal = { instances: string[]; attempts: Attempt[] };

// Mutate only the draft checkpoint in a sequence-checked root transaction.
export type Budget = {
  v: 1; limitMs: number; elapsedMs: number; last: number; activeSince: number | null;
  maxAttempts: number; charged: string[]; blocked?: "clock" | "seconds";
};
