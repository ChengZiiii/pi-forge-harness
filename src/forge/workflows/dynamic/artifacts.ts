import { createHash } from "node:crypto";
import { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { need } from "./data.js";
import { attempt, type Journal } from "./recovery.js";
import { digest, type DynamicRoot } from "./store.js";

export class ArtifactError extends Error {
  constructor(key: string, path: string, reason: string) {
    super(`artifact ${key} (${path}): ${reason}`);
  }
}

function inspect(project: string, path: string) {
  const base = realpathSync(project);
  let file = base;
  for (const part of path.split(/[\\/]/)) {
    need(part && !/^\.{1,2}$|[:\x00-\x1f]|[. ]$/.test(part), "artifact path");
    file = join(file, part);
    need(!lstatSync(file).isSymbolicLink(), "artifact link");
  }
  need(relative(base, realpathSync(file)) === relative(base, resolve(file)), "artifact escape");
  const before = lstatSync(file, { bigint: true });
  need(before.isFile() && before.nlink === 1n && before.size <= BigInt(Number.MAX_SAFE_INTEGER), "artifact file");
  const fd = openSync(file, "r");
  try {
    const fingerprint = (s: typeof before) => [s.dev, s.ino, s.ctimeNs, s.mtimeNs, s.size].join(":");
    const identity = fingerprint(before);
    need(fingerprint(fstatSync(fd, { bigint: true })) === identity, "artifact changed");
    const hash = createHash("sha256"), block = Buffer.alloc(65536);
    let remaining = Number(before.size);
    while (remaining) {
      const n = readSync(fd, block, 0, Math.min(remaining, block.length), null);
      need(n, "artifact truncated");
      hash.update(block.subarray(0, n));
      remaining -= n;
    }
    need(fingerprint(lstatSync(file, { bigint: true })) === identity, "artifact replaced");
    return { path, size: Number(before.size), sha256: hash.digest("hex"), identity };
  } finally { closeSync(fd); }
}
export type Artifact = ReturnType<typeof inspect> & { provenance: string; key: string; instance: string; attempt: string; root: string; revision: string };
export type Check = { ref: string; attempt: string; root: string; revision: string; command: string; manifest: string; exit: number };
export type Delivery = Journal & { artifacts: Artifact[]; checks: Check[]; required: string[]; expansionComplete: boolean };

/** Register only from the trusted producer receipt, never by scanning for existing files. */
export function capture(current: DynamicRoot<Journal>, id: string, key: string): Artifact {
  const a = attempt(current.state, id), { revision, preview } = current.definition;
  need(a.receipt && a.stop && Object.hasOwn(preview.bindings.artifacts, key), "artifact producer");
  const { source, version, decisionId } = current.definition;
  const provenance = digest([current.project, current.session, current.runId, source, version, a.producerDecision ?? decisionId,
    a.dispatch, a.child, a.receipt, a.stop]);
  const path = preview.bindings.artifacts[key];
  try {
    return { provenance, key, instance: a.instance, attempt: id, root: current.root, revision, ...inspect(current.project, path) };
  } catch (error) {
    const reason = error instanceof Error && error.message.startsWith("artifact ") ? error.message : "missing or unreadable producer file";
    throw new ArtifactError(key, path, reason);
  }
}
export function checkInput(current: DynamicRoot<Delivery>, id: string, ref: string) {
  const { revision, preview } = current.definition;
  need(Object.hasOwn(preview.bindings.checks, ref), "unknown check");
  const command = preview.bindings.checks[ref];
  const a = attempt(current.state, id);
  const artifacts = command.artifacts.map(key => {
    const item = current.state.artifacts.find(entry => entry.key === key);
    if (!item || digest(item) !== digest(capture(current, item.attempt, key))) {
      throw new ArtifactError(key, preview.bindings.artifacts[key], item ? "changed since producer receipt" : "missing producer receipt");
    }
    return item;
  });
  return { ref, attempt: id, root: current.root, revision, command: digest(command), manifest: digest([a.instance, a.dispatch, artifacts]) };
}
export function deliverySummary(current: DynamicRoot<Delivery>) {
  const { state, definition, root } = current;
  const { source, version, revision, preview } = definition;
  need(state.expansionComplete && state.required.length && state.attempts.every(a => a.stop), "unsettled descendants");
  for (const instance of state.required) need(state.attempts.some(a => a.instance === instance && a.acceptance && a.receipt), "missing acceptance");
  const artifacts = state.artifacts.map(item => {
    const producer = attempt(state, item.attempt);
    if (!producer.acceptance || digest(item) !== digest(capture(current, item.attempt, item.key))) {
      throw new ArtifactError(item.key, item.path, "changed file or invalid provenance");
    }
    const { key, path, sha256, size, instance, attempt: id } = item;
    return { key, path, sha256, size, instance, attempt: id, receipt: producer.receipt!.id, provenance: item.provenance };
  });
  need(new Set(artifacts.map(a => a.key)).size === artifacts.length, "ambiguous artifacts");
  const checks = preview.program.final.map(ref => {
    const check = [...state.checks].reverse().find(c => c.ref === ref);
    need(check && check.exit === 0, `final ${ref}`, "missing successful check");
    const a = attempt(state, check.attempt);
    need(a.acceptance && a.receipt && digest(a.receipt.result) === digest(check) &&
      digest(check) === digest({ ...checkInput(current, a.id, ref), exit: 0 }), `final ${ref}`, "invalid evidence");
    return { ref, attempt: a.id, instance: a.instance, receipt: a.receipt.id, manifest: check.manifest, command: check.command };
  });
  return { root, source, version, revision, checks, artifacts, attempts: state.attempts.map(({ id, instance, dispatch }) => ({ id, instance, dispatch })) };
}
