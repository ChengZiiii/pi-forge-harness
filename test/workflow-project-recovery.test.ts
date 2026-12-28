import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { ForgeLedger } from "../src/forge/ledger.js";
import { projectWorkflowStore } from "../src/forge/workflows/workflow-ledger-store.js";

it("isolates project reads and fences late settlements across controller recovery", () => {
  const root = mkdtempSync(path.join(tmpdir(), "forge-project-"));
  const file = path.join(root, "ledger.sqlite");
  const ledger = new ForgeLedger(file);
  let reopened: ForgeLedger | undefined;
  try {
    ledger.createRun({ runId: "a", parentSession: "A", project: root });
    ledger.createRun({ runId: "b", parentSession: "B", project: root });
    const ga = ledger.acquireControl("a", "owner-a");
    const gb = ledger.acquireControl("b", "owner-b");
    const a = projectWorkflowStore(ledger, "a", () => ga, root);
    const b = projectWorkflowStore(ledger, "b", () => gb, root);
    a.put("alpha", undefined, { title: "alpha" });
    a.put("beta", undefined, { title: "same method", template: "shared" });
    const wrong = projectWorkflowStore(ledger, "a", () => ga, path.dirname(root));
    expect(() => wrong.get("alpha")).toThrow(/scope mismatch/);
    expect(a.claim("alpha", "A", "first").claimed).toBe(true);
    expect(a.put("alpha", 1, { title: "same method", template: "shared" }).revision).toBe(2);
    expect(b.claim("alpha", "B", "renamed").claimed).toBe(false);
    expect(b.claim("alpha", "B", "second").claimed).toBe(false);
    expect(b.claim("beta", "B", "other").claimed).toBe(true);
    expect(b.list(undefined, 1).nextCursor).toBe("alpha");
    expect(b.list("alpha", 1)).toEqual({ items: [expect.objectContaining({ definitionId: "beta" })] });

    reopened = new ForgeLedger(file);
    const generation = reopened.recoverControl("a", "owner-a", ga, "replacement", "old controller stopped");
    const recovered = projectWorkflowStore(reopened, "a", () => generation, root);
    expect(b.get("claim:alpha")).toMatchObject({ state: "unknown" });
    expect(b.list(undefined, 1).items[0]).toMatchObject({ definitionId: "alpha", lastExecution: { session: "A", state: "unknown" } });
    expect(b.get("claim:beta")).toMatchObject({ state: "active" });
    expect(b.claim("alpha", "B", "second").claimed).toBe(false);
    expect(recovered.settleClaim("alpha", "A", "first", "released")).toBe(false);
    expect(recovered.reconcileClaim("alpha", "A", "first", "verified no outstanding writes")).toBe(true);
    expect(b.claim("alpha", "B", "second").claimed).toBe(true);
    expect(recovered.settleClaim("alpha", "A", "first", "released")).toBe(false);
    expect(b.get("claim:alpha")).toMatchObject({ state: "active", executionId: "second" });
    expect(b.settleClaim("alpha", "B", "second", "released")).toBe(true);
    expect(ledger.attemptsForRun("b")).toEqual([]);
  } finally {
    reopened?.close();
    ledger.close();
    rmSync(root, { recursive: true, force: true });
  }
});
