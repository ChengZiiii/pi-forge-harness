import { beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, unlinkSync } from "node:fs";

const mocks = vi.hoisted(() => ({
  reloadCustomAgents: vi.fn(async (..._args: unknown[]) => {}),
  getAgentConfig: vi.fn((name: string) => ({ name, enabled: true })),
}));

vi.mock("../src/agent-registry.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, reloadCustomAgents: mocks.reloadCustomAgents };
});
vi.mock("../src/agent-types.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, getAgentConfig: mocks.getAgentConfig };
});

const {
  buildRoleSaveReceipt,
  formatRoleReceipt,
  getLastRoleReceipt,
  receiptHasFailure,
  receiptIsVerifiedActive,
  retryRoleReload,
} = await import("../src/forge/pool/role-receipt.js");
const { resolveRoleTarget } = await import("../src/forge/pool/role-target.js");
const { makeRoleTestEnv, readRole, rolePath, sha256, writeRole } = await import("./role-test-helpers.js");

const VALID = "---\ndescription: receipt role\ntools: read, grep\nprompt_mode: replace\n---\n\nBody\n";

beforeEach(() => {
  mocks.reloadCustomAgents.mockReset();
  mocks.reloadCustomAgents.mockResolvedValue(undefined);
  mocks.getAgentConfig.mockReset();
  mocks.getAgentConfig.mockImplementation((name: string) => ({ name, enabled: true }));
});

describe("RoleSaveReceipt separation of file/reload/effective/model", () => {
  it("reports saved file but failed reload without claiming verified state", async () => {
    const t = makeRoleTestEnv();
    try {
      const path = writeRole(t.env, "global", "receipt", VALID);
      const target = resolveRoleTarget(t.env, "receipt", "global");
      const receipt = await buildRoleSaveReceipt({
        operation: "edit",
        env: t.env,
        target,
        fileStatus: "saved",
        fileVersion: sha256(VALID),
        fileBytes: VALID.length,
        reloadOverride: { status: "failed", error: "loader boom" },
      });
      expect(receipt.file.status).toBe("saved");
      expect(receipt.file.version).toBe(sha256(VALID));
      expect(receipt.reload).toEqual({ status: "failed", error: "loader boom" });
      expect(receipt.effective.source).toBe("unknown");
      expect(receipt.effective.label).toMatch(/unverified/i);
      expect(receipt.targetStatus).toBe("not_loaded");
      expect(receipt.modelStatus).toBe("unverified");
      expect(receipt.limitations.join("\n")).toMatch(/reload/i);
      expect(receipt.nextActions).toContain("Retry reload only (does not rewrite the file)");
      expect(readRole(path)).toBe(VALID);
      expect(getLastRoleReceipt()).toEqual(receipt);
      expect(receiptHasFailure(receipt)).toBe(true);
      expect(receiptIsVerifiedActive(receipt)).toBe(false);
    } finally {
      t.cleanup();
    }
  });

  it("retries reload only, verifies active state, and never rewrites the file", async () => {
    const t = makeRoleTestEnv();
    try {
      const path = writeRole(t.env, "global", "retry", VALID);
      const target = resolveRoleTarget(t.env, "retry", "global");
      const initial = await buildRoleSaveReceipt({
        operation: "edit",
        env: t.env,
        target,
        fileStatus: "saved",
        fileVersion: sha256(VALID),
        reloadOverride: { status: "failed", error: "temporary failure" },
      });
      const retried = await retryRoleReload(initial, t.env);
      expect(mocks.reloadCustomAgents).toHaveBeenCalledTimes(1);
      expect(mocks.reloadCustomAgents).toHaveBeenCalledWith(t.env.cwd, {
        projectTrusted: true,
        agentDir: t.env.agentDir,
      });
      expect(readRole(path)).toBe(VALID);
      expect(retried.reload.status).toBe("succeeded");
      expect(retried.file.status).toBe("saved");
      expect(retried.effective.source).toBe("global");
      expect(retried.effective.path).toBe(path);
      expect(retried.targetStatus).toBe("active");
      expect(retried.modelStatus).toBe("inherit");
      expect(retried.limitations.join("\n")).toMatch(/Retry reload only/);
      expect(formatRoleReceipt(retried)).toContain("Reload: succeeded");
      expect(formatRoleReceipt(retried)).toContain("Effective source: Global");
    } finally {
      t.cleanup();
    }
  });

  it("refuses reload retry after a third-party modification or deletion", async () => {
    const t = makeRoleTestEnv();
    try {
      const path = writeRole(t.env, "project", "changed", VALID);
      const target = resolveRoleTarget(t.env, "changed", "project");
      const receipt = await buildRoleSaveReceipt({
        operation: "edit",
        env: t.env,
        target,
        fileStatus: "saved",
        fileVersion: sha256(VALID),
        reloadOverride: { status: "failed", error: "temporary" },
      });
      const external = VALID + "external edit\n";
      writeRole(t.env, "project", "changed", external);
      const retried = await retryRoleReload(receipt, t.env);
      expect(mocks.reloadCustomAgents).not.toHaveBeenCalled();
      expect(retried.reload.status).toBe("not_run");
      expect(retried.reload.error).toMatch(/version changed/i);
      expect(retried.targetStatus).toBe("conflict");
      expect(retried.file.status).toBe("saved");
      expect(retried.effective.source).toBe("unknown");
      expect(retried.limitations.join("\n")).toMatch(/No file was rewritten/);
      expect(readRole(path)).toBe(external);

      const deletedReceipt = await buildRoleSaveReceipt({
        operation: "edit",
        env: t.env,
        target,
        fileStatus: "saved",
        fileVersion: sha256(external),
        reloadOverride: { status: "failed", error: "temporary" },
      });
      writeRole(t.env, "project", "changed", external);
      const gone = (await import("node:fs")).unlinkSync(path);
      void gone;
      expect(existsSync(path)).toBe(false);
      const afterDelete = await retryRoleReload(deletedReceipt, t.env);
      expect(afterDelete.reload.status).toBe("not_run");
      expect(afterDelete.targetStatus).toBe("deleted");
      expect(afterDelete.reload.error).toMatch(/removed on disk/i);
      expect(mocks.reloadCustomAgents).not.toHaveBeenCalled();
    } finally {
      t.cleanup();
    }
  });

  it("checks noop receipt version before retrying reload", async () => {
    const t = makeRoleTestEnv();
    try {
      writeRole(t.env, "global", "noop", VALID);
      const target = resolveRoleTarget(t.env, "noop", "global");
      const receipt = await buildRoleSaveReceipt({
        operation: "edit",
        env: t.env,
        target,
        fileStatus: "noop",
        fileVersion: sha256(VALID),
        reloadOverride: { status: "failed", error: "temporary" },
      });
      writeRole(t.env, "global", "noop", VALID + "third party\n");
      const retried = await retryRoleReload(receipt, t.env);
      expect(retried.reload.status).toBe("not_run");
      expect(retried.targetStatus).toBe("conflict");
      expect(mocks.reloadCustomAgents).not.toHaveBeenCalled();
    } finally {
      t.cleanup();
    }
  });

  it("reports a saved global copy as shadowed by a trusted project override", async () => {
    const t = makeRoleTestEnv();
    try {
      const projectRaw = "---\ndescription: project wins\ntools: read, grep\nprompt_mode: replace\n---\n\nP\n";
      const globalRaw = "---\ndescription: global copy\ntools: read, grep\nprompt_mode: replace\n---\n\nG\n";
      writeRole(t.env, "project", "shadow", projectRaw);
      const globalPath = writeRole(t.env, "global", "shadow", globalRaw);
      const target = resolveRoleTarget(t.env, "shadow", "global");
      const receipt = await buildRoleSaveReceipt({
        operation: "edit",
        env: t.env,
        target,
        fileStatus: "saved",
        fileVersion: sha256(globalRaw),
      });
      expect(receipt.file.status).toBe("saved");
      expect(receipt.reload.status).toBe("succeeded");
      expect(receipt.effective.source).toBe("project");
      expect(receipt.effective.path).toBe(rolePath(t.env, "project", "shadow"));
      expect(receipt.targetStatus).toBe("shadowed");
      expect(receipt.limitations.join("\n")).toMatch(/not the active source.*Project|Project.*takes precedence/is);
      expect(receipt.nextActions).toContain("View effective copy");
      expect(receipt.targetKey).toBe(target.key);
    } finally {
      t.cleanup();
    }
  });

  it("reports disabled and parse-error copies distinctly", async () => {
    const t = makeRoleTestEnv();
    try {
      const disabledRaw = "---\ndescription: off\ntools: read, grep\nenabled: false\nprompt_mode: replace\n---\n\nB\n";
      writeRole(t.env, "global", "disabled", disabledRaw);
      const disabled = await buildRoleSaveReceipt({
        operation: "edit",
        env: t.env,
        target: resolveRoleTarget(t.env, "disabled", "global"),
        fileStatus: "saved",
        fileVersion: sha256(disabledRaw),
      });
      expect(disabled.targetStatus).toBe("disabled");
      expect(disabled.reload.status).toBe("succeeded");
      expect(disabled.nextActions).toContain("Enable role");

      const invalidRaw = "---\ndescription: [broken\n---\n";
      writeRole(t.env, "project", "broken", invalidRaw);
      const broken = await buildRoleSaveReceipt({
        operation: "edit",
        env: t.env,
        target: resolveRoleTarget(t.env, "broken", "project"),
        fileStatus: "saved",
        fileVersion: sha256(invalidRaw),
      });
      expect(broken.targetStatus).toBe("parse_error");
      expect(broken.diagnostics.join("\n")).toMatch(/Parse\/validation/i);
      expect(broken.nextActions).toContain("Continue fixing role");
    } finally {
      t.cleanup();
    }
  });

  it("reports actual effective source after reset/delete without claiming the deleted copy", async () => {
    const t = makeRoleTestEnv();
    try {
      const projectPath = writeRole(t.env, "project", "Explore", "---\ndescription: project override\nenabled: true\nprompt_mode: replace\n---\n\nP\n");
      const globalPath = writeRole(t.env, "global", "Explore", "---\ndescription: global override\nenabled: true\nprompt_mode: replace\n---\n\nG\n");
      const projectTarget = resolveRoleTarget(t.env, "Explore", "project");
      unlinkSync(projectPath);
      const deleted = await buildRoleSaveReceipt({
        operation: "reset",
        env: t.env,
        target: projectTarget,
        fileStatus: "deleted",
        fileVersion: projectTarget.version,
      });
      expect(deleted.file.status).toBe("deleted");
      expect(deleted.targetStatus).toBe("deleted");
      expect(deleted.effective.source).toBe("global");
      expect(deleted.effective.path).toBe(globalPath);
      expect(deleted.diagnostics.join("\n")).toMatch(/Effective source after reset: Global/);
      expect(deleted.diagnostics.join("\n")).not.toMatch(/Built-in/);
      expect(receiptIsVerifiedActive(deleted)).toBe(false);
      expect(existsSync(projectPath)).toBe(false);
      expect(readRole(globalPath)).toContain("global override");

      // Reset global override too -> embedded built-in is the actual source.
      const globalTarget = resolveRoleTarget(t.env, "Explore", "global");
      unlinkSync(globalPath);
      const builtinFallback = await buildRoleSaveReceipt({
        operation: "reset",
        env: t.env,
        target: globalTarget,
        fileStatus: "deleted",
        fileVersion: globalTarget.version,
      });
      expect(builtinFallback.effective.source).toBe("builtin");
      expect(builtinFallback.diagnostics.join("\n")).toMatch(/Effective source after reset: Built-in/);
      expect(existsSync(globalPath)).toBe(false);
    } finally {
      t.cleanup();
    }
  });
});
