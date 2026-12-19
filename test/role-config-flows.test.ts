import { describe, expect, it } from "vitest";
import { existsSync, writeFileSync } from "node:fs";
import {
  CONFIG_OPTION,
  openRoleTarget,
  runRoleConfigurator,
  runRolePool,
  showReceiptMenu,
} from "../src/ui/role-config-ui.js";
import {
  createEditRoleDraft,
} from "../src/forge/pool/role-draft.js";
import { buildRoleEffectiveViews } from "../src/forge/pool/role-effective.js";
import { buildRoleSaveReceipt } from "../src/forge/pool/role-receipt.js";
import { parseRoleDocument } from "../src/forge/pool/role-document.js";
import { readRoleFile } from "../src/forge/pool/role-store.js";
import { resolveRoleTarget } from "../src/forge/pool/role-target.js";
import { PreviewComponent } from "../src/ui/role-preview.js";
import { RolePoolComponent } from "../src/ui/role-pool.js";
import {
  createScriptedCtx,
  makeRoleTestEnv,
  readRole,
  rolePath,
  sha256,
  writeRole,
} from "./role-test-helpers.js";

const EXISTING = [
  "---",
  "description: original",
  "tools: read",
  "custom_field:",
  "  nested: true",
  "prompt_mode: append",
  "---",
  "",
  "Line body",
  "",
].join("\n");

function configPick(prefix: string) {
  return (title: string, options: string[]) => {
    if (!title.includes("Role configuration —")) {
      throw new Error(`Expected configuration page, got: ${title.split("\n")[0]}`);
    }
    const found = options.find((option) => option.startsWith(prefix));
    if (!found) throw new Error(`Missing config option '${prefix}' in: ${options.join(" | ")}`);
    return found;
  };
}

function pick(titlePart: string, prefix: string) {
  return (title: string, options: string[]) => {
    if (!title.includes(titlePart)) {
      throw new Error(`Expected dialog '${titlePart}', got: ${title.split("\n")[0]}`);
    }
    const found = options.find((option) => option.startsWith(prefix));
    if (!found) throw new Error(`Missing option '${prefix}' in: ${options.join(" | ")}`);
    return found;
  };
}

async function makeDraft(env: any, scope: "project" | "global", name: string) {
  const target = resolveRoleTarget(env, name, scope);
  const disk = await readRoleFile(env, target);
  return createEditRoleDraft(env, { ...target, version: disk.version }, parseRoleDocument(disk.raw), {
    operation: "edit",
  });
}

interface CustomStep {
  type: any;
  keys?: string[];
  capture?: (lines: string[]) => void;
}

function driveCustom(customCtx: any, steps: CustomStep[]): void {
  let index = 0;
  customCtx.ui.custom = async (factory: any) => {
    const step = steps[index++];
    if (!step) throw new Error(`Unexpected custom invocation #${index}`);
    return await new Promise((resolve, reject) => {
      let settled = false;
      const done = (value: any) => {
        if (!settled) {
          settled = true;
          resolve(value);
        }
      };
      const tui = { terminal: { rows: 24, columns: 80 }, requestRender() {} };
      const component = factory(tui, {}, {}, done);
      if (!(component instanceof step.type)) {
        reject(new Error(`Custom invocation #${index}: expected ${step.type.name}, got ${component?.constructor?.name}`));
        return;
      }
      if (step.capture) step.capture(component.render(80));
      for (const key of step.keys ?? []) {
        if (settled) break;
        component.handleInput(key);
      }
      if (!settled) reject(new Error(`Custom invocation #${index} did not settle via keys`));
    });
  };
}

describe("conflict recovery through the configuration controller", () => {
  it("retains the draft on external modification, shows differences, then saves an explicit manual merge", async () => {
    const t = makeRoleTestEnv();
    try {
      const path = writeRole(t.env, "global", "conflict", EXISTING);
      const draft = await makeDraft(t.env, "global", "conflict");
      const ctx = createScriptedCtx({ env: t.env });
      const external = EXISTING.replace("description: original", "description: external change") + "external body line\n";
      let mergeSeenDisk = "";
      ctx.answer(
        "select",
        configPick(CONFIG_OPTION.description),
        configPick(CONFIG_OPTION.preview),
        (title: string, options: string[]) => {
          expect(title).toContain("Preview — confirm before save");
          writeFileSync(path, external, "utf8");
          return options.find((option) => option === "Confirm save")!;
        },
        pick("Conflict — conflict", "View baseline / disk / draft differences"),
        (title: string, options: string[]) => {
          expect(title).toContain("Conflict review is read-only");
          expect(options).toEqual(["Back to editor"]);
          mergeSeenDisk = readRole(path);
          return "Back to editor";
        },
        pick("Conflict — conflict", "Manual merge (base is latest disk)"),
        pick("Preview — confirm before save", "Confirm save"),
        pick("Operation:", "Back to Role Pool"),
      );
      ctx.answer("input", "my edit");
      ctx.answer("editor", (title: string) => {
        expect(title).toContain("Manual merge — base is the latest disk version");
        return external.replace("description: external change", "description: merged result");
      });
      const exit = await runRoleConfigurator(ctx as any, draft, undefined, { resolveEnv: () => t.env });
      expect(exit).toEqual({ action: "back" });
      expect(ctx._calls.editor[0]?.prefill).toBe(external);
      expect(mergeSeenDisk).toContain("external change");
      expect(mergeSeenDisk).not.toContain("my edit");
      const raw = readRole(path);
      const parsed = parseRoleDocument(raw);
      expect(parsed.data.description).toBe("merged result");
      expect(raw).toContain("external body line");
      expect(raw).toContain("custom_field");
      // The conflict menu offered compare/reload/merge/discard/back options.
      const conflictSelect = ctx._calls.select.find((call) => call.title.startsWith("Conflict — conflict"))!;
      expect(conflictSelect.options).toEqual([
        "Return to editor",
        "Reload disk and review my changes",
        "Manual merge (base is latest disk)",
        "View baseline / disk / draft differences",
        "Discard my draft and reload",
      ]);
    } finally {
      t.cleanup();
    }
  });

  it("reloads the latest disk as a new baseline without overwriting third-party changes", async () => {
    const t = makeRoleTestEnv();
    try {
      const path = writeRole(t.env, "global", "conflict2", EXISTING);
      const draft = await makeDraft(t.env, "global", "conflict2");
      const ctx = createScriptedCtx({ env: t.env });
      const external = EXISTING.replace("description: original", "description: external two");
      ctx.answer(
        "select",
        configPick(CONFIG_OPTION.description),
        configPick(CONFIG_OPTION.preview),
        (title: string, options: string[]) => {
          expect(title).toContain("Preview — confirm before save");
          writeFileSync(path, external, "utf8");
          return options.find((option) => option === "Confirm save")!;
        },
        pick("Conflict — conflict2", "Reload disk and review my changes"),
        pick("Preview — confirm before save", "Back to editor"),
        (title: string, options: string[]) => {
          expect(title).toContain("Role configuration — conflict2");
          expect(title).toMatch(/Modified: yes/);
          expect(options.find((option) => option.startsWith(CONFIG_OPTION.description))).toContain("my edit");
          return CONFIG_OPTION.back;
        },
        pick("Unsaved changes", "Discard changes"),
      );
      ctx.answer("input", "my edit");
      const exit = await runRoleConfigurator(ctx as any, draft, undefined, { resolveEnv: () => t.env });
      expect(exit).toEqual({ action: "discard" });
      expect(readRole(path)).toBe(external);
    } finally {
      t.cleanup();
    }
  });
});

describe("toggle, delete and reset through the controller", () => {
  it("enables and disables only the selected copy through preview and receipt", async () => {
    const t = makeRoleTestEnv();
    try {
      const raw = "---\n# keep me\ndescription: toggle role\nenabled: true\ntools: read\n---\n\nBody stays\n";
      const path = writeRole(t.env, "global", "toggle-role", raw);

      const ctxOff = createScriptedCtx({ env: t.env });
      ctxOff.answer(
        "select",
        configPick(CONFIG_OPTION.toggle),
        pick("Preview — confirm before save", "Confirm save"),
        pick("Operation:", "Back to Role Pool"),
      );
      const exitOff = await runRoleConfigurator(
        ctxOff as any,
        await makeDraft(t.env, "global", "toggle-role"),
        undefined,
        { resolveEnv: () => t.env },
      );
      expect(exitOff).toEqual({ action: "back" });
      const afterDisable = readRole(path);
      expect(afterDisable).toContain("# keep me");
      expect(afterDisable).toContain("Body stays");
      expect(parseRoleDocument(afterDisable).data.enabled).toBe(false);

      const ctxOn = createScriptedCtx({ env: t.env });
      ctxOn.answer(
        "select",
        (title: string, options: string[]) => {
          expect(title).toContain("Role configuration — toggle-role");
          const toggle = options.find((option) => option.startsWith(CONFIG_OPTION.toggle));
          expect(toggle).toMatch(/Enable selected copy/);
          return toggle!;
        },
        pick("Preview — confirm before save", "Confirm save"),
        pick("Operation:", "Back to Role Pool"),
      );
      const exitOn = await runRoleConfigurator(
        ctxOn as any,
        await makeDraft(t.env, "global", "toggle-role"),
        undefined,
        { resolveEnv: () => t.env },
      );
      expect(exitOn).toEqual({ action: "back" });
      const afterEnable = readRole(path);
      expect(afterEnable).toContain("# keep me");
      expect(parseRoleDocument(afterEnable).data.enabled).toBe(true);
    } finally {
      t.cleanup();
    }
  });

  it("rejects a stale toggle plan, reloads the latest copy without writing, and returns to the pool", async () => {
    const t = makeRoleTestEnv();
    try {
      const path = writeRole(t.env, "global", "toggle-conflict", "---\ndescription: toggle conflict\nenabled: true\ntools: read\n---\n\nBody\n");
      const draft = await makeDraft(t.env, "global", "toggle-conflict");
      const ctx = createScriptedCtx({ env: t.env });
      const external = "---\ndescription: external toggle\ntools: read\nenabled: true\n---\n\nExternal body\n";
      ctx.answer(
        "select",
        configPick(CONFIG_OPTION.toggle),
        (title: string, options: string[]) => {
          expect(title).toContain("Preview — confirm before save");
          writeFileSync(path, external, "utf8");
          return options.find((option) => option === "Confirm save")!;
        },
        pick("Disable conflict", "Reload latest copy and continue"),
        (title: string, options: string[]) => {
          expect(title).toContain("Role configuration — toggle-conflict");
          expect(options.find((option) => option.startsWith(CONFIG_OPTION.description))).toContain("external toggle");
          return CONFIG_OPTION.back;
        },
      );
      const exit = await runRoleConfigurator(ctx as any, draft, undefined, { resolveEnv: () => t.env });
      expect(exit).toEqual({ action: "back" });
      expect(readRole(path)).toBe(external);
      expect(ctx._calls.notify.some((n) => /Disable rejected — no file written/i.test(n.message))).toBe(true);
    } finally {
      t.cleanup();
    }
  });

  it("resets only the selected project override and reports the real effective global source", async () => {
    const t = makeRoleTestEnv();
    try {
      const projectPath = writeRole(t.env, "project", "Explore", "---\ndescription: project explore\ntools: read\nenabled: true\n---\n\nP\n");
      const globalPath = writeRole(t.env, "global", "Explore", "---\ndescription: global explore\ntools: read, grep\nenabled: true\n---\n\nG\n");
      const globalBefore = sha256(readRole(globalPath));
      const draft = await makeDraft(t.env, "project", "Explore");
      const ctx = createScriptedCtx({ env: t.env });
      ctx.answer(
        "select",
        configPick(CONFIG_OPTION.deleteReset),
        pick("Delete / Reset — Explore", "Reset override"),
        pick("Preview — confirm before save", "Confirm save"),
        (title: string, options: string[]) => {
          expect(title).toContain("Operation: reset");
          expect(title).toContain("Effective source: Global");
          expect(options.some((option) => option.startsWith("View effective copy"))).toBe(true);
          return options.find((option) => option.startsWith("View effective copy"))!;
        },
      );
      const exit = await runRoleConfigurator(ctx as any, draft, undefined, { resolveEnv: () => t.env });
      expect(exit.action).toBe("open-effective");
      if (exit.action === "open-effective") {
        expect(exit.target.scope).toBe("global");
        expect(exit.target.path).toBe(globalPath);
      }
      expect(existsSync(projectPath)).toBe(false);
      expect(sha256(readRole(globalPath))).toBe(globalBefore);
      // The reset menu only offered reset because the target had a built-in definition.
      const subMenu = ctx._calls.select.find((call) => call.title.startsWith("Delete / Reset — Explore"))!;
      expect(subMenu.options).toEqual([
        "Reset override (delete only this selected copy; report actual effective source)",
        "Delete selected copy (protected version check)",
        "Cancel",
      ]);
    } finally {
      t.cleanup();
    }
  });

  it("deletes a custom copy with a protected version check and offers no stale edit action in the receipt", async () => {
    const t = makeRoleTestEnv();
    try {
      const path = writeRole(t.env, "global", "custom-del", EXISTING);
      const draft = await makeDraft(t.env, "global", "custom-del");
      const ctx = createScriptedCtx({ env: t.env });
      ctx.answer(
        "select",
        configPick(CONFIG_OPTION.deleteReset),
        pick("Delete / Reset — custom-del", "Delete selected copy"),
        pick("Preview — confirm before save", "Confirm save"),
        (title: string, options: string[]) => {
          expect(title).toContain("Operation: delete");
          expect(title).toContain("Target status: deleted");
          expect(options).not.toContain("Continue editing saved role");
          return "Back to Role Pool";
        },
      );
      const exit = await runRoleConfigurator(ctx as any, draft, undefined, { resolveEnv: () => t.env });
      expect(exit).toEqual({ action: "back" });
      expect(existsSync(path)).toBe(false);
    } finally {
      t.cleanup();
    }
  });
});

describe("receipt menu", () => {
  it("retries reload only without rewriting, then returns or re-enters editing", async () => {
    const t = makeRoleTestEnv();
    try {
      const path = writeRole(t.env, "global", "receipt-role", EXISTING);
      const before = sha256(readRole(path));
      const target = resolveRoleTarget(t.env, "receipt-role", "global");
      const initial = await buildRoleSaveReceipt({
        operation: "edit",
        env: t.env,
        target,
        fileStatus: "saved",
        fileVersion: sha256(EXISTING),
        reloadOverride: { status: "failed", error: "temporary failure" },
      });
      const ctx = createScriptedCtx({ env: t.env });
      ctx.answer(
        "select",
        pick("Operation: edit", "Retry reload only"),
        pick("Operation: edit", "Back to Role Pool"),
      );
      const result = await showReceiptMenu(ctx as any, initial, () => t.env);
      expect(result.action).toBe("back");
      expect(result.receipt.reload.status).toBe("succeeded");
      expect(result.receipt.effective.source).toBe("global");
      expect(result.receipt.targetStatus).toBe("active");
      expect(sha256(readRole(path))).toBe(before);
      expect(ctx._calls.select[0]?.options).toContain("Retry reload only (no file write)");
      expect(ctx._calls.select[1]?.title).toContain("Reload: succeeded");

      const editCtx = createScriptedCtx({ env: t.env });
      editCtx.answer("select", "Continue editing saved role");
      const editResult = await showReceiptMenu(editCtx as any, result.receipt, () => t.env);
      expect(editResult.action).toBe("edit");
    } finally {
      t.cleanup();
    }
  });
});

describe("openRoleTarget repair and built-in flows", () => {
  it("loops on invalid repair text until valid, then saves through the shared controller", async () => {
    const t = makeRoleTestEnv();
    try {
      const path = writeRole(t.env, "global", "broken", "---\ndescription: [broken\n---\n\nBad body\n");
      const target = resolveRoleTarget(t.env, "broken", "global");
      const ctx = createScriptedCtx({ env: t.env });
      ctx.answer(
        "select",
        configPick(CONFIG_OPTION.preview),
        pick("Preview — confirm before save", "Confirm save"),
        pick("Operation:", "Back to Role Pool"),
      );
      ctx.answer(
        "editor",
        "---\ndescription: [still broken\n---\n",
        "---\ndescription: fixed\ntools: read\n---\n\nBody fixed\n",
      );
      const result = await openRoleTarget(ctx as any, t.env, target, undefined, () => t.env);
      expect(result).toEqual({});
      expect(ctx._calls.editor.length).toBe(2);
      expect(ctx._calls.notify.some((n) => /still invalid/i.test(n.message))).toBe(true);
      const raw = readRole(path);
      expect(parseRoleDocument(raw).valid).toBe(true);
      expect(parseRoleDocument(raw).data.description).toBe("fixed");
      expect(raw).toContain("Body fixed");

      const badPath = writeRole(t.env, "global", "broken2", "---\ndescription: [broken again\n---\n\nBad body\n");
      const badTarget = resolveRoleTarget(t.env, "broken2", "global");
      const cancelCtx = createScriptedCtx({ env: t.env });
      cancelCtx.answer("editor", undefined);
      const before = readRole(badPath);
      expect(await openRoleTarget(cancelCtx as any, t.env, badTarget, undefined, () => t.env)).toEqual({});
      expect(readRole(badPath)).toBe(before);
      expect(cancelCtx._calls.editor.length).toBe(1);
    } finally {
      t.cleanup();
    }
  });

  it("creates a pure disabled built-in stub and ejects a built-in override without tools: all", async () => {
    const t = makeRoleTestEnv();
    try {
      const builtin = resolveRoleTarget(t.env, "Explore", "builtin");
      expect(builtin.scope).toBe("builtin");

      const disableCtx = createScriptedCtx({ env: t.env });
      disableCtx.answer(
        "select",
        pick("Built-in role: Explore", "Disable (create a pure enabled:false stub)"),
        pick("Disable built-in", "Project"),
        pick("Preview — confirm before save", "Confirm save"),
        pick("Operation:", "Back to Role Pool"),
      );
      await openRoleTarget(disableCtx as any, t.env, builtin, undefined, () => t.env);
      const explorePath = rolePath(t.env, "project", "Explore");
      expect(existsSync(explorePath)).toBe(true);
      const disabledRaw = readRole(explorePath);
      expect(disabledRaw).toContain("enabled: false");
      expect(disabledRaw).not.toContain("tools: all");
      expect(parseRoleDocument(disabledRaw).valid).toBe(true);

      // Remove the stub and eject instead.
      const { unlinkSync } = await import("node:fs");
      unlinkSync(explorePath);
      const ejectCtx = createScriptedCtx({ env: t.env });
      ejectCtx.answer(
        "select",
        pick("Built-in role: Explore", "Eject into an editable override"),
        pick("Choose override scope", "Project"),
        configPick(CONFIG_OPTION.preview),
        (title: string, options: string[]) => {
          expect(title).toContain("Preview — confirm before save");
          return options.find((option) => option.startsWith("Confirm"))!;
        },
        pick("Operation:", "Back to Role Pool"),
      );
      await openRoleTarget(ejectCtx as any, t.env, builtin, undefined, () => t.env);
      expect(existsSync(explorePath)).toBe(true);
      const ejectRaw = readRole(explorePath);
      expect(ejectRaw).not.toContain("tools: all");
      const parsed = parseRoleDocument(ejectRaw);
      expect(parsed.valid).toBe(true);
      expect(String(parsed.data.description ?? "").length).toBeGreaterThan(0);
    } finally {
      t.cleanup();
    }
  });
});

describe("unified role pool controller", () => {
  it("opens a role with fallback selection and returns to the pool", async () => {
    const t = makeRoleTestEnv();
    try {
      writeRole(t.env, "project", "alpha", "---\ndescription: alpha project\n---\n\nA\n");
      writeRole(t.env, "global", "beta", "---\ndescription: beta global\n---\n\nB\n");
      const ctx = createScriptedCtx({ env: t.env });
      ctx.answer(
        "select",
        (title: string, options: string[]) => {
          expect(title).toMatch(/Role Pool \(\d+\)/);
          return options.find((option) => option.startsWith("beta [Global"))!;
        },
        configPick(CONFIG_OPTION.back),
        (title: string) => {
          expect(title).toMatch(/Role Pool \(\d+\)/);
          return undefined;
        },
      );
      await runRolePool(ctx as any, undefined, { resolveEnv: () => t.env });
      const configCalls = ctx._calls.select.filter((call) => call.title.includes("Role configuration — beta"));
      expect(configCalls.length).toBe(1);
    } finally {
      t.cleanup();
    }
  });

  it("supports search, source filtering, refresh and new-role creation with the custom pool component", async () => {
    const t = makeRoleTestEnv();
    try {
      writeRole(t.env, "project", "alpha", "---\ndescription: alpha project\n---\n\nA\n");
      writeRole(t.env, "global", "beta", "---\ndescription: beta global\n---\n\nB\n");

      const searchCtx = createScriptedCtx({ env: t.env });
      let searchLines: string[] = [];
      driveCustom(searchCtx, [
        { type: RolePoolComponent, keys: ["/"] },
        {
          type: RolePoolComponent,
          capture: (lines) => {
            searchLines = lines;
          },
          keys: ["q"],
        },
      ]);
      searchCtx.answer("input", "beta");
      await runRolePool(searchCtx as any, undefined, { resolveEnv: () => t.env });
      expect(searchLines.some((line) => line.includes("beta"))).toBe(true);
      expect(searchLines.some((line) => line.includes("alpha"))).toBe(false);
      expect(searchLines.some((line) => line.includes("Explore"))).toBe(false);

      const scopeCtx = createScriptedCtx({ env: t.env });
      let projectLines: string[] = [];
      let globalLines: string[] = [];
      driveCustom(scopeCtx, [
        { type: RolePoolComponent, keys: ["t"] },
        {
          type: RolePoolComponent,
          capture: (lines) => {
            projectLines = lines;
          },
          keys: ["t"],
        },
        {
          type: RolePoolComponent,
          capture: (lines) => {
            globalLines = lines;
          },
          keys: ["q"],
        },
      ]);
      await runRolePool(scopeCtx as any, undefined, { resolveEnv: () => t.env });
      expect(projectLines.some((line) => line.includes("alpha"))).toBe(true);
      expect(projectLines.some((line) => line.includes("beta"))).toBe(false);
      expect(globalLines.some((line) => line.includes("beta"))).toBe(true);
      expect(globalLines.some((line) => line.includes("alpha"))).toBe(false);

      const refreshCtx = createScriptedCtx({ env: t.env });
      let refreshLines: string[] = [];
      driveCustom(refreshCtx, [
        { type: RolePoolComponent, keys: ["r"] },
        {
          type: RolePoolComponent,
          capture: (lines) => {
            refreshLines = lines;
          },
          keys: ["q"],
        },
      ]);
      await runRolePool(refreshCtx as any, undefined, { resolveEnv: () => t.env });
      expect(refreshLines.some((line) => line.includes("alpha"))).toBe(true);
      expect(refreshLines.some((line) => line.includes("beta"))).toBe(true);

      const newCtx = createScriptedCtx({ env: t.env });
      let afterNewLines: string[] = [];
      driveCustom(newCtx, [
        { type: RolePoolComponent, keys: ["n"] },
        { type: PreviewComponent, keys: ["enter"] },
        {
          type: RolePoolComponent,
          capture: (lines) => {
            afterNewLines = lines;
          },
          keys: ["q"],
        },
      ]);
      newCtx.answer(
        "select",
        pick("Create role — choose scope", "Project"),
        configPick(CONFIG_OPTION.preview),
        pick("Operation:", "Back to Role Pool"),
      );
      newCtx.answer("input", "pool-new", "created from pool");
      await runRolePool(newCtx as any, undefined, { resolveEnv: () => t.env });
      expect(existsSync(rolePath(t.env, "project", "pool-new"))).toBe(true);
      expect(afterNewLines.some((line) => line.includes("pool-new"))).toBe(true);
    } finally {
      t.cleanup();
    }
  });
});
