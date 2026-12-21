/**
 * workers-widget.ts — Read-only RPC worker summary (`pi-forge-workers`).
 *
 * Shows active Forge subagents for the current main RPC session as plain text
 * lines above the editor. Only the host session's registered active records
 * are counted; the projection never mutates records or triggers business
 * actions. TUI/print/json sessions are untouched.
 */

import { t } from "../i18n.js";
import { codepointWidth, visibleWidth } from "./tui-shim.js";

export const WORKERS_WIDGET_KEY = "pi-forge-workers";
export const WORKERS_WIDGET_PLACEMENT = "aboveEditor" as const;
export const WORKERS_REFRESH_MS = 1000;

const MAX_LISTED = 3;
const MAX_ROLE_COLUMNS = 24;
const ELLIPSIS = "…";
const SAFE_ROLE_RE = /^[\p{L}\p{N}\p{M} _-]+$/u;

export type WorkerStatus = "running" | "queued";

export interface WorkerSourceRecord {
  id?: unknown;
  type?: unknown;
  status?: unknown;
  startedAt?: unknown;
  spawnedAt?: unknown;
}

/** Raw value copies used by the pure projection/sort/render functions. */
export interface ActiveWorker {
  id: string;
  type: unknown;
  status: WorkerStatus;
  startedAt: unknown;
  spawnedAt: unknown;
}

export interface WorkersSnapshot {
  project: string;
  sessionId: string;
  workers: ActiveWorker[];
}

export interface WorkersProjectionInput {
  ctx: unknown;
  records: readonly WorkerSourceRecord[];
  owns: (id: string, ctx: unknown) => boolean;
}

export interface WorkersManagerLike {
  listAgents(): readonly WorkerSourceRecord[];
  ownsAgent(id: string, ctx: unknown): boolean;
}

export interface WorkersWidgetDeps {
  manager: WorkersManagerLike;
  now?: () => number;
  log?: (message: string, meta?: Record<string, unknown>) => void;
}

function sessionIdOf(ctx: any): string | undefined {
  try {
    const id = ctx?.sessionManager?.getSessionId?.();
    return typeof id === "string" && id.length > 0 ? id : undefined;
  } catch {
    return undefined;
  }
}

function isValidTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/**
 * Pure read-only snapshot: validates project/session identity, copies raw
 * active record fields, and excludes anything not owned by this session.
 */
export function buildWorkersSnapshot(input: WorkersProjectionInput): WorkersSnapshot | undefined {
  try {
    const ctx = input.ctx as any;
    const project = typeof ctx?.cwd === "string" ? ctx.cwd : "";
    if (!project.trim()) return undefined;
    const sessionId = sessionIdOf(ctx);
    if (!sessionId) return undefined;
    const workers: ActiveWorker[] = [];
    for (const record of input.records ?? []) {
      const id = typeof record?.id === "string" ? record.id : "";
      if (!id) continue;
      const status = record.status;
      if (status !== "running" && status !== "queued") continue;
      let owned = false;
      try {
        owned = input.owns(id, ctx) === true;
      } catch {
        owned = false;
      }
      if (!owned) continue;
      workers.push({
        id,
        type: record.type,
        status,
        startedAt: record.startedAt,
        spawnedAt: record.spawnedAt,
      });
    }
    return { project, sessionId, workers };
  } catch {
    return undefined;
  }
}

function roleClusters(text: string): string[] {
  try {
    const Segmenter = (Intl as any).Segmenter;
    if (typeof Segmenter === "function") {
      const segmenter = new Segmenter(undefined, { granularity: "grapheme" });
      return Array.from(segmenter.segment(text), (part: { segment: string }) => part.segment);
    }
  } catch {
    /* fall through to code points */
  }
  return Array.from(text);
}

function clusterWidth(cluster: string): number {
  let width = 0;
  for (const ch of cluster) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined) width += codepointWidth(cp);
  }
  return width;
}

/** Keep complete grapheme clusters within 24 visible columns, ellipsis included. */
function truncateRole(role: string): string {
  if (visibleWidth(role) <= MAX_ROLE_COLUMNS) return role;
  const budget = MAX_ROLE_COLUMNS - visibleWidth(ELLIPSIS);
  let out = "";
  let used = 0;
  for (const cluster of roleClusters(role)) {
    const width = clusterWidth(cluster);
    if (used + width > budget) break;
    out += cluster;
    used += width;
  }
  return out + ELLIPSIS;
}

/** Allow only short, safe role names; otherwise fall back to a neutral label. */
export function sanitizeWorkerRole(raw: unknown): string {
  if (typeof raw !== "string") return t("Agent", "子代理");
  const trimmed = raw.replace(/^ +| +$/g, "");
  if (!trimmed || !SAFE_ROLE_RE.test(trimmed)) return t("Agent", "子代理");
  return truncateRole(trimmed);
}

/** Floor elapsed seconds; invalid start => `--:--`, negative => zero. */
export function formatWorkerDuration(startedAt: unknown, now: number): string {
  if (!isValidTimestamp(startedAt)) return "--:--";
  const current = typeof now === "number" && Number.isFinite(now) ? now : 0;
  const elapsed = Math.max(0, Math.floor((current - startedAt) / 1000));
  const hours = Math.floor(elapsed / 3600);
  const minutes = Math.floor((elapsed % 3600) / 60);
  const seconds = elapsed % 60;
  const mm = String(minutes).padStart(2, "0");
  const ss = String(seconds).padStart(2, "0");
  if (hours >= 1) return `${String(hours).padStart(2, "0")}:${mm}:${ss}`;
  return `${mm}:${ss}`;
}

function compareId(a: ActiveWorker, b: ActiveWorker): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function compareTime(a: ActiveWorker, b: ActiveWorker, field: "startedAt" | "spawnedAt"): number {
  const av = a[field];
  const bv = b[field];
  const aValid = isValidTimestamp(av);
  const bValid = isValidTimestamp(bv);
  if (aValid && !bValid) return -1;
  if (!aValid && bValid) return 1;
  if (aValid && bValid) {
    const diff = (av as number) - (bv as number);
    if (diff !== 0) return diff;
  }
  return compareId(a, b);
}

/** Stable ordering: running first by startedAt, then queued by spawnedAt. */
export function sortActiveWorkers(workers: readonly ActiveWorker[]): ActiveWorker[] {
  const running = workers.filter((worker) => worker.status === "running");
  const queued = workers.filter((worker) => worker.status === "queued");
  running.sort((a, b) => compareTime(a, b, "startedAt"));
  queued.sort((a, b) => compareTime(a, b, "spawnedAt"));
  return [...running, ...queued];
}

/** Render up to five plain-text lines, or `undefined` when nothing is active. */
export function renderWorkersLines(workers: readonly ActiveWorker[], now: number): string[] | undefined {
  if (workers.length === 0) return undefined;
  const runningCount = workers.filter((worker) => worker.status === "running").length;
  const queuedCount = workers.length - runningCount;
  const sorted = sortActiveWorkers(workers);
  const listed = sorted.slice(0, MAX_LISTED);
  const lines = [t(
    `Forge workers  running ${runningCount}  queued ${queuedCount}`,
    `Forge 子代理  运行 ${runningCount}  排队 ${queuedCount}`,
  )];
  for (const worker of listed) {
    const role = sanitizeWorkerRole(worker.type);
    if (worker.status === "running") {
      lines.push(t(
        `running ${role} ${formatWorkerDuration(worker.startedAt, now)}`,
        `运行 ${role} ${formatWorkerDuration(worker.startedAt, now)}`,
      ));
    } else {
      lines.push(t(`queued ${role}`, `排队 ${role}`));
    }
  }
  const hidden = workers.length - listed.length;
  if (hidden > 0) lines.push(t(`${hidden} more not shown`, `另有 ${hidden} 名未显示`));
  return lines;
}

interface Owner {
  project: string;
  sessionId: string;
  ui: any;
}

interface Binding extends Owner {
  generation: number;
  ctx: any;
  timer: ReturnType<typeof setTimeout> | undefined;
  displayed: boolean;
  lastLinesKey: string | undefined;
  pendingEvent: boolean;
}

function captureOwner(ctx: any): Owner | undefined {
  try {
    if (!ctx || ctx.mode !== "rpc" || ctx.hasUI !== true) return undefined;
    const ui = ctx.ui;
    if (!ui || typeof ui.setWidget !== "function") return undefined;
    const project = typeof ctx.cwd === "string" ? ctx.cwd : "";
    if (!project.trim()) return undefined;
    const sessionId = sessionIdOf(ctx);
    if (!sessionId) return undefined;
    return { project, sessionId, ui };
  } catch {
    return undefined;
  }
}

export class WorkersWidget {
  private closed = false;
  private generation = 0;
  private binding: Binding | undefined;
  private readonly now: () => number;

  constructor(private readonly deps: WorkersWidgetDeps) {
    this.now = deps.now ?? (() => Date.now());
  }

  /** Bind or refresh the host session; only qualifying RPC main sessions start a timer. */
  bind(ctx: unknown): void {
    if (this.closed) return;
    let owner: Owner | undefined;
    try {
      owner = captureOwner(ctx);
    } catch {
      owner = undefined;
    }
    if (!owner) {
      if (this.binding) this.releaseBinding(this.binding);
      return;
    }
    if (
      this.binding &&
      this.binding.project === owner.project &&
      this.binding.sessionId === owner.sessionId &&
      this.binding.ui === owner.ui
    ) {
      this.binding.ctx = ctx;
      return;
    }
    if (this.binding) this.releaseBinding(this.binding);
    const binding: Binding = {
      ...owner,
      generation: ++this.generation,
      ctx,
      timer: undefined,
      displayed: false,
      lastLinesKey: undefined,
      pendingEvent: false,
    };
    this.binding = binding;
    this.sampleAndSend(binding);
    if (this.binding === binding && binding.generation === this.generation && !this.closed) {
      this.schedule(binding);
    }
  }

  /** Event notification: coalesced into the next periodic sample, never sent immediately. */
  update(): void {
    if (this.closed || !this.binding) return;
    this.binding.pendingEvent = true;
  }

  private schedule(binding: Binding): void {
    if (this.closed || this.binding !== binding || binding.generation !== this.generation) return;
    if (binding.timer) return;
    binding.timer = setTimeout(() => {
      binding.timer = undefined;
      if (this.closed || this.binding !== binding || binding.generation !== this.generation) return;
      this.sampleAndSend(binding);
      if (this.binding === binding && binding.generation === this.generation && !this.closed) {
        this.schedule(binding);
      }
    }, WORKERS_REFRESH_MS);
  }

  private isStillValid(binding: Binding): boolean {
    try {
      if (binding.ctx?.mode !== "rpc" || binding.ctx?.hasUI !== true) return false;
      if (typeof binding.ui?.setWidget !== "function") return false;
      if (binding.ctx?.cwd !== binding.project) return false;
      return sessionIdOf(binding.ctx) === binding.sessionId;
    } catch {
      return false;
    }
  }

  private releaseBinding(binding: Binding): void {
    if (binding.generation === this.generation) this.generation++;
    if (binding.timer) {
      clearTimeout(binding.timer);
      binding.timer = undefined;
    }
    if (this.binding === binding) this.binding = undefined;
    binding.pendingEvent = false;
    if (binding.displayed) {
      try {
        binding.ui.setWidget(WORKERS_WIDGET_KEY, undefined, { placement: WORKERS_WIDGET_PLACEMENT });
      } catch {
        /* best-effort withdrawal through the old channel */
      }
    }
    binding.displayed = false;
    binding.lastLinesKey = undefined;
  }

  private sampleAndSend(binding: Binding): void {
    if (this.closed || this.binding !== binding || binding.generation !== this.generation) return;
    binding.pendingEvent = false;
    if (!this.isStillValid(binding)) {
      this.releaseBinding(binding);
      return;
    }
    let records: readonly WorkerSourceRecord[];
    try {
      records = this.deps.manager.listAgents();
    } catch {
      return;
    }
    const snapshot = buildWorkersSnapshot({
      ctx: binding.ctx,
      records,
      owns: (id, ctx) => {
        try {
          return this.deps.manager.ownsAgent(id, ctx) === true;
        } catch {
          return false;
        }
      },
    });
    if (!snapshot) return;
    const now = this.now();
    let lines: string[] | undefined;
    try {
      lines = renderWorkersLines(snapshot.workers, now);
    } catch {
      return;
    }
    if (lines === undefined) {
      if (!binding.displayed) return;
      try {
        binding.ui.setWidget(WORKERS_WIDGET_KEY, undefined, { placement: WORKERS_WIDGET_PLACEMENT });
        binding.displayed = false;
        binding.lastLinesKey = undefined;
      } catch {
        this.log("workers widget withdraw failed");
      }
      return;
    }
    const key = lines.join("\n");
    if (binding.displayed && binding.lastLinesKey === key) return;
    try {
      binding.ui.setWidget(WORKERS_WIDGET_KEY, [...lines], { placement: WORKERS_WIDGET_PLACEMENT });
      binding.displayed = true;
      binding.lastLinesKey = key;
    } catch {
      this.log("workers widget update failed");
    }
  }

  private log(message: string): void {
    try {
      this.deps.log?.(message);
    } catch {
      /* logging is optional */
    }
  }

  /** Idempotent release: invalidate generation, stop timers, withdraw once. */
  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.binding) this.releaseBinding(this.binding);
    this.generation++;
  }
}
