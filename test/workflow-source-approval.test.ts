import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { canonicalClaimPath } from "../src/forge/ledger.js";
import { bindWorkflowSourceSnapshot, verifyWorkflowSourceSnapshot } from "../src/forge/workflows/basis-adapter.js";
import { WorkflowLaunchService } from "../src/forge/workflows/launch-service.js";

it.each(["file", "openspec"] as const)("binds direct %s approval separately to one preparation", async kind => {
  const root = mkdtempSync(path.join(tmpdir(), "forge-approval-"));
  try {
    const project = canonicalClaimPath(root);
    const change = path.join(root, "openspec/changes/sample");
    mkdirSync(path.join(change, "specs/sample"), { recursive: true });
    for (const name of ["proposal.md", "design.md", "tasks.md", "specs/sample/spec.md"]) writeFileSync(path.join(change, name), "Fixture");
    const file = kind === "file" ? path.join(root, "brief.md") : path.join(change, "tasks.md");
    writeFileSync(file, "- [ ] Review  scope");
    const basis = bindWorkflowSourceSnapshot({ kind, project, trustedProject: project, changeId: "sample", path: "brief.md" });
    let generation = 1;
    const admission = vi.fn();
    const service = new WorkflowLaunchService({
      workflows: { snapshot: () => [], getMode: () => ({ mode: "normal", epoch: 1 }) } as never,
      ownerGeneration: () => generation, projectForSession: () => project,
      createContext: () => ({ cwd: root }) as never, isTrustedContext: () => true, isRoleAvailable: () => true,
      getAdmissionContext: admission,
      verifyBasis: source => ({ ...verifyWorkflowSourceSnapshot(source, project), approved: false }),
    });
    const prepare = (source = basis) => {
      const result = service.prepare({ session: "session", objectId: "sample", targetId: "target", basis: source,
        proposal: { kind: "direct", mode: "solo", objective: "Read  scope", seats: 1, supervision: "none",
          tasks: [{ id: "read", description: "Review  scope", dependencies: [], claims: [], acceptance: ["Report  scope"], agent: "reader" }] } });
      if (result.status !== "prepared") throw new Error(JSON.stringify(result));
      expect(result.prepared.proposal.objective).toBe("Read  scope");
      return result.prepared.ref;
    };
    const forged = prepare({ ...basis, approvalRef: "approved" });
    await expect(service.approveSource(forged, "session", async () => true)).rejects.toThrow(/verifier/);
    const ref = prepare();
    await expect(service.approveSource(ref, "other", async () => true)).rejects.toThrow(/session/);
    await expect(service.approveSource(ref, "session", async () => false)).resolves.toBe(false);
    expect(() => service.requireApprovedSource(ref)).toThrow(/approval/);
    await expect(service.approveSource(ref, "session", async detail => detail.includes(basis.digest))).resolves.toBe(true);
    expect(() => service.requireApprovedSource(ref)).not.toThrow();
    const replacement = prepare();
    expect(() => service.requireApprovedSource(replacement)).toThrow(/approval/);
    await expect(service.approveSource(replacement, "session", async () => { generation++; return true; })).rejects.toThrow(/changed/);
    const stale = prepare();
    await expect(service.approveSource(stale, "session", async () => { writeFileSync(file, "Different"); return true; })).rejects.toThrow(/changed/);
    expect(admission).not.toHaveBeenCalled();
  } finally { rmSync(root, { recursive: true, force: true }); }
});
