import { get, need, type Owner } from "./data.js";
import { resizePool } from "./channels.js";
import type { EngineState } from "./engine.js";
import type { Preview } from "./program.js";

export function adjustPool(control: RootControl, engine: EngineState, preview: Preview, id: string, target: number, seats: number) {
  const { step, path } = get(preview.pools ?? {}, id, "pool");
  need(engine.runId === control.runId && engine.ownerEpoch === control.ownerEpoch && !control.frozen &&
    !cancelled(control, path.split("/")) && engine.channels, "pool owner");
  resizePool(engine.channels[step.channel], step, target, preview.program.limits.parallel, seats);
}

// Persist alongside the run. Paths are arrays so cancelling branch 1 cannot fence 10.
export type { Owner } from "./data.js";
export type Branch = readonly string[];
export type BranchWait = {
  path: Branch; requestId: string; generation: number; reason: "input" | "approval" | "background" | "capacity" | "hole";
  event: string; next: string;
};
export type Flight = { path: Branch; attempt: string; writes: string[]; stopping?: boolean };
export type RootControl = Owner & {
  runId: string; paused: boolean; supervisionPaused: boolean; frozen: boolean;
  cancelled: Branch[]; waits: BranchWait[]; flights: Flight[];
};
const covers = (a: Branch, b: Branch) => a.length <= b.length && a.every((s, i) => s === b[i]);
export const cancelled = (root: RootControl, path: Branch) => root.cancelled.some(p => covers(p, path));
export function ownedRoots(roots: RootControl[], owner: Owner) {
  return roots.filter(r => r.project === owner.project && r.session === owner.session && r.ownerEpoch === owner.ownerEpoch);
}
export function selectRoot(roots: RootControl[], owner: Owner, runId?: string) {
  const matches = ownedRoots(roots, owner).filter(r => runId === undefined || r.runId === runId);
  need(matches.length === 1, "runId", "specify one owned run");
  return matches[0];
}
export function engineControl(root: RootControl, state: import("./engine.js").EngineState): import("./engine.js").EngineControl {
  need(state.runId === root.runId && state.ownerEpoch === root.ownerEpoch, "control.owner");
  const stopped = cancelled(root, []);
  return { paused: root.paused || root.frozen || stopped, cancelledPaths: stopped
    ? Object.values(state.instances).map(i => i.path) : root.cancelled.map(path => path.join("/")) };
}
export function canAdvance(root: RootControl, path: Branch) {
  return !root.paused && !root.frozen && !cancelled(root, path) && !root.waits.some(w => covers(w.path, path));
}
export function canJoin(root: RootControl, required: Branch[]) {
  return required.every(path => canAdvance(root, path) && ![...root.cancelled, ...root.waits.map(w => w.path), ...root.flights.map(f => f.path)].some(p => covers(path, p)));
}
// Call only with authoritative ledger events, never a model-supplied approval.
export function resumeWait(root: RootControl, event: Pick<BranchWait, "requestId" | "generation" | "reason" | "event">) {
  const i = root.waits.findIndex(w => w.requestId === event.requestId && w.generation === event.generation && w.reason === event.reason && w.event === event.event);
  if (i === -1 || root.frozen || cancelled(root, root.waits[i].path)) return false;
  root.waits.splice(i, 1);
  return true;
}
// Commit the fence before sending these stop requests. Retain leases until positive stop evidence.
export function cancelBranch(root: RootControl, path: Branch) {
  if (cancelled(root, path)) return [];
  root.cancelled.push([...path]);
  root.waits = root.waits.filter(w => !covers(path, w.path));
  const stop = root.flights.filter(f => !f.stopping && covers(path, f.path));
  for (const f of stop) f.stopping = true;
  return stop.map(f => f.attempt);
}
export function settleFlight(root: RootControl, attempt: string, stopped: boolean) {
  const i = root.flights.findIndex(f => f.attempt === attempt);
  if (i === -1) return false;
  const f = root.flights[i];
  if (!stopped) return false;
  root.flights.splice(i, 1);
  return !root.frozen && !f.stopping && !cancelled(root, f.path);
}
// Transaction caller supplies canonical project resources and ALL live leases, including older epochs.
export function reserveFlight(roots: RootControl[], owner: Owner, runId: string, flight: Flight, sessionCapacity: number, rootCapacity: number) {
  const root = selectRoot(roots, owner, runId);
  const project = roots.filter(r => r.project === owner.project);
  const active = project.filter(r => r.session === owner.session).flatMap(r => r.flights);
  if (!canAdvance(root, flight.path) || !(active.length < sessionCapacity && root.flights.length < rootCapacity)) return false;
  const paths = flight.writes.map(p => p.toLowerCase().split(/[\\/]+/));
  if (project.some(r => r.flights.some(f => f.attempt === flight.attempt || f.writes.some(w => {
    const key = w.toLowerCase().split(/[\\/]+/);
    return paths.some(p => covers(key, p) || covers(p, key));
  })))) return false;
  root.flights.push(structuredClone(flight));
  return true;
}
