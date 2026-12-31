import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager,
  type ExtensionToolContext, type InlineExtension, type CreateAgentSessionOptions, type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { bindBash } from "../src/forge/shell/tool.js";

/**
 * Pi Web same-name Bash compatibility (change: support-pi-web-bash).
 *
 * Pi Web (agegr/pi-web) registers a project bash through the public named
 * inline extension `pi-web-project-command-environment` with the native
 * parameter surface (command + optional timeout), hidden and inactive by
 * default. These tests simulate that host shape and verify Forge-only
 * arbitration: take over the host tool at session_start, yield to third-party
 * tools, preserve Pi Web's environment cleanup, keep current-context
 * cwd/shell semantics, and apply the prefix exactly once.
 */

const ctx = (cwd: string) => ({
  cwd, hasUI: false, sessionManager: { getSessionId: () => "web-test", getSessionFile: () => undefined },
}) as unknown as ExtensionToolContext;

/** Pi Web's project bash: named inline factory, hidden, native schema. */
function webProjectBash(): InlineExtension {
  return {
    name: "pi-web-project-command-environment",
    hidden: true,
    factory: pi => {
      pi.registerTool({
        name: "bash",
        label: "bash",
        description: "Project bash registered by the web host.",
        parameters: { type: "object", properties: { command: { type: "string" }, timeout: { type: "number" } } } as any,
        defaultActive: false,
        async execute() { throw new Error("plain host bash must not run once Forge owns bash"); },
      });
    },
  };
}

/** A user's third-party bash: distinct parameter surface (never preempted). */
function userCustomBash(): ToolDefinition<any> {
  return {
    name: "bash",
    label: "my bash",
    description: "User-authored bash replacement.",
    parameters: { type: "object", properties: { script: { type: "string" }, vendor_flag: { type: "string" } } } as any,
    async execute() { return { content: [{ type: "text" as const, text: "user tool ran" }] }; },
  };
}

/** Third-party inline bash with the exact native schema but different identity. */
function nativeThirdPartyBash(): { extension: InlineExtension; execute: ToolDefinition<any>["execute"] } {
  const execute: ToolDefinition<any>["execute"] = async () => ({
    content: [{ type: "text" as const, text: "third-party inline ran" }],
  });
  return {
    extension: {
      name: "third-party-native-bash",
      factory: pi => {
        pi.registerTool({
          name: "bash",
          label: "third-party bash",
          description: "Third-party inline bash replacement with the native parameter surface.",
          parameters: { type: "object", properties: { command: { type: "string" }, timeout: { type: "number" } } } as any,
          execute,
        });
      },
    },
    execute,
  };
}

let notifyLog: Array<{ message: string; type?: string }> = [];

async function withSession(
  options: CreateAgentSessionOptions,
  check: (session: Awaited<ReturnType<typeof createAgentSession>>["session"]) => Promise<void>,
  factories: InlineExtension[],
  settings: Record<string, unknown> = {},
) {
  const cwd = mkdtempSync(join(tmpdir(), "forge web shell "));
  const agentDir = join(cwd, "agent");
  const settingsManager = SettingsManager.inMemory({
    shellCommandPrefix: "export FROM_PREFIX=web", defaultTools: ["read"], ...settings,
  });
  const loader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, noThemes: true,
    noPromptTemplates: true, noContextFiles: true, extensionFactories: factories,
  });
  notifyLog = [];
  try {
    await loader.reload();
    const { session } = await createAgentSession({ cwd, agentDir, settingsManager, resourceLoader: loader, sessionManager: SessionManager.inMemory(cwd), ...options });
    // Route ui.notify into the log so arbitration messages are observable.
    const rawBind = (session as any).bindExtensions.bind(session);
    (session as any).bindExtensions = async (bindings: any) => {
      await rawBind({ ...bindings, uiContext: { ...bindings?.uiContext, notify: (message: string, type?: string) => notifyLog.push({ message, type }) } });
    };
    try { await session.bindExtensions({}); await check(session); }
    finally { session.dispose(); }
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}

describe("Pi Web same-name bash compatibility", () => {
  it("takes over a host-style plain project bash and executes through Forge budgets", async () => {
    await withSession({ tools: ["bash"] }, async session => {
      expect(session.getActiveToolNames()).toContain("bash");
      const tool = session.getToolDefinition("bash")!;
      // The model-facing schema carries the Forge budget/background surface.
      expect(tool.parameters).toHaveProperty("properties.run_in_background");
      const result = await tool.execute("call", { command: "printf $FROM_PREFIX" }, undefined, undefined, ctx(session.cwd));
      expect(result.structuredContent).toMatchObject({ status: "completed", output: "web", exit_code: 0 });
      // Ownership and path diagnostics on every result.
      expect(result.details?.shell).toMatchObject({
        owner: "forge", ownerSource: "inline",
        ownerPath: "<inline:pi-web-project-command-environment>", backend: "shell",
      });
    }, [bindBash, webProjectBash()]);
  });

  it("preserves Pi Web project environment cleanup after takeover", async () => {
    const names = ["PORT", "NODE_ENV", "NEXT_RUNTIME", "NEXT_PRIVATE_WORKER", "PI_WEB_PASSWORD", "PI_USER_SETTING"];
    const original = Object.fromEntries(names.map(name => [name, process.env[name]]));
    Object.assign(process.env, {
      PORT: "30141", NODE_ENV: "production", NEXT_RUNTIME: "nodejs", NEXT_PRIVATE_WORKER: "1",
      PI_WEB_PASSWORD: "web-login-password", PI_USER_SETTING: "preserved",
    });
    try {
      await withSession({ tools: ["bash"] }, async session => {
        const tool = session.getToolDefinition("bash")!;
        const probe = `node -e 'console.log(JSON.stringify({PORT:process.env.PORT,NODE_ENV:process.env.NODE_ENV,NEXT_RUNTIME:process.env.NEXT_RUNTIME,NEXT_PRIVATE_WORKER:process.env.NEXT_PRIVATE_WORKER,PI_WEB_PASSWORD:process.env.PI_WEB_PASSWORD,PI_USER_SETTING:process.env.PI_USER_SETTING,PI_SESSION_ID:process.env.PI_SESSION_ID}))'`;
        const result = await tool.execute("call", { command: probe }, undefined, undefined, ctx(session.cwd));
        const text = result.content.map(item => item.type === "text" ? item.text : "").join("");
        const env = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
        expect(env).toMatchObject({ PI_USER_SETTING: "preserved", PI_SESSION_ID: "web-test" });
        for (const key of ["PORT", "NODE_ENV", "NEXT_RUNTIME", "NEXT_PRIVATE_WORKER", "PI_WEB_PASSWORD"]) {
          expect(env[key], key).toBeUndefined();
        }
      }, [bindBash, webProjectBash()]);
    } finally {
      for (const name of names) {
        if (original[name] === undefined) delete process.env[name];
        else process.env[name] = original[name];
      }
    }
  });

  it("does not strip those variables from a native builtin shell outside Pi Web", async () => {
    const names = ["PORT", "NODE_ENV", "NEXT_RUNTIME", "PI_WEB_PASSWORD"];
    const original = Object.fromEntries(names.map(name => [name, process.env[name]]));
    Object.assign(process.env, { PORT: "30141", NODE_ENV: "production", NEXT_RUNTIME: "nodejs", PI_WEB_PASSWORD: "not-from-web" });
    try {
      await withSession({ tools: ["bash"] }, async session => {
        const tool = session.getToolDefinition("bash")!;
        const probe = `node -e 'console.log(JSON.stringify({PORT:process.env.PORT,NODE_ENV:process.env.NODE_ENV,NEXT_RUNTIME:process.env.NEXT_RUNTIME,PI_WEB_PASSWORD:process.env.PI_WEB_PASSWORD}))'`;
        const result = await tool.execute("call", { command: probe }, undefined, undefined, ctx(session.cwd));
        const text = result.content.map(item => item.type === "text" ? item.text : "").join("");
        const env = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
        expect(env).toMatchObject({ PORT: "30141", NODE_ENV: "production", NEXT_RUNTIME: "nodejs", PI_WEB_PASSWORD: "not-from-web" });
      }, [bindBash]);
    } finally {
      for (const name of names) {
        if (original[name] === undefined) delete process.env[name];
        else process.env[name] = original[name];
      }
    }
  });

  it("yields to a user third-party bash with a distinct schema and notifies without registering", async () => {
    const user = userCustomBash();
    // The user factory loads before Forge: the host keeps the first bash
    // registration per name, mirroring a user extension with higher load
    // precedence than Forge's package registration.
    await withSession({ tools: ["bash"] }, async session => {
      const tool = session.getToolDefinition("bash")!;
      expect(tool.execute).toBe(user.execute);
      expect(tool.parameters).not.toHaveProperty("properties.run_in_background");
      expect(notifyLog.some(entry => entry.type === "warning" && entry.message.includes("third-party"))).toBe(true);
    }, [pi => pi.registerTool(user), bindBash]);
  });

  it("does not claim bash during discovery, so a later third-party registration keeps priority", async () => {
    const user = userCustomBash();
    await withSession({ tools: ["bash"] }, async session => {
      const tool = session.getToolDefinition("bash")!;
      expect(tool.execute).toBe(user.execute);
      expect(notifyLog.some(entry => entry.type === "warning" && entry.message.includes("third-party"))).toBe(true);
    }, [bindBash, pi => pi.registerTool(user)]);
  });

  it.each(["first", "second"] as const)(
    "yields to a native-shaped third-party inline bash loaded %s",
    async order => {
      const third = nativeThirdPartyBash();
      const factories = order === "first"
        ? [third.extension, bindBash]
        : [bindBash, third.extension];
      await withSession({ tools: ["bash"] }, async session => {
        const tool = session.getToolDefinition("bash")!;
        expect(tool.execute).toBe(third.execute);
        expect(tool.parameters).not.toHaveProperty("properties.run_in_background");
        expect(notifyLog.some(entry => entry.type === "warning" && entry.message.includes("third-party"))).toBe(true);
      }, factories);
    },
  );

  it("preserves a user-disabled bash across repeated session_start and reload with an allow-list", async () => {
    await withSession({ tools: ["read", "bash"] }, async session => {
      expect(session.getActiveToolNames()).toContain("bash");
      session.setActiveToolsByName(["read"]);
      expect(session.getActiveToolNames()).not.toContain("bash");
      // A repeated session_start re-registers Forge Bash; host allow-list
      // refresh must not turn the user-disabled tool back on.
      await session.bindExtensions({});
      expect(session.getActiveToolNames()).not.toContain("bash");
      expect(session.getToolDefinition("bash")?.parameters).toHaveProperty("properties.run_in_background");
      // Host reload rebuilds the allow-list loadout before session_start;
      // taking over Bash again must still preserve the disabled selection.
      await session.reload();
      expect(session.getActiveToolNames()).not.toContain("bash");
      expect(session.getToolDefinition("bash")?.parameters).toHaveProperty("properties.run_in_background");
    }, [bindBash, webProjectBash()]);
  });

  it("preserves a user-disabled bash across reload", async () => {
    await withSession({}, async session => {
      expect(session.getActiveToolNames()).toContain("bash");
      session.setActiveToolsByName(session.getActiveToolNames().filter(name => name !== "bash"));
      expect(session.getActiveToolNames()).not.toContain("bash");
      await session.reload();
      expect(session.getActiveToolNames()).not.toContain("bash");
      expect(session.getToolDefinition("bash")?.parameters).toHaveProperty("properties.run_in_background");
    }, [bindBash, webProjectBash()], { defaultTools: ["read", "bash", "edit", "write"] });
  });

  it("applies the shell prefix exactly once per call", async () => {
    await withSession({ tools: ["bash"] }, async session => {
      const tool = session.getToolDefinition("bash")!;
      const result = await tool.execute("call", { command: 'printf %s "$FROM_PREFIX"' }, undefined, undefined, ctx(session.cwd));
      // The sentinel appends one "p" per application; a repeated prefix would
      // produce "pp".
      expect(result.structuredContent).toMatchObject({ status: "completed", output: "p" });
    }, [bindBash, webProjectBash()], { shellCommandPrefix: 'export FROM_PREFIX="${FROM_PREFIX:-}p"' });
  });

  it("uses the current session cwd, not the discovery-period cwd", async () => {
    const probe = mkdtempSync(join(tmpdir(), "forge web cwd "));
    const marker = "forge web cwd";
    try {
      await withSession({ tools: ["bash"] }, async session => {
        const tool = session.getToolDefinition("bash")!;
        const result = await tool.execute("call", { command: "basename \"$PWD\"" }, undefined, undefined, ctx(probe));
        expect(result.structuredContent).toMatchObject({ status: "completed" });
        const text = result.content.map(item => item.type === "text" ? item.text : "").join("");
        expect(text).toContain(marker);
      }, [bindBash, webProjectBash()]);
    } finally { rmSync(probe, { recursive: true, force: true }); }
  });

  it("survives reload with the same ownership, prefix-once and environment outcome", async () => {
    const names = ["PORT", "NODE_ENV", "NEXT_RUNTIME", "NEXT_PRIVATE_WORKER", "PI_WEB_PASSWORD", "PI_USER_SETTING"];
    const original = Object.fromEntries(names.map(name => [name, process.env[name]]));
    Object.assign(process.env, {
      PORT: "30141", NODE_ENV: "production", NEXT_RUNTIME: "nodejs", NEXT_PRIVATE_WORKER: "1",
      PI_WEB_PASSWORD: "web-login-password", PI_USER_SETTING: "preserved",
    });
    try {
      await withSession({ tools: ["bash"] }, async session => {
        for (const round of [0, 1]) {
          if (round === 1) await session.reload();
          const tool = session.getToolDefinition("bash")!;
          expect(tool.parameters).toHaveProperty("properties.run_in_background");
          const probe = `node -e 'console.log(JSON.stringify({FROM_PREFIX:process.env.FROM_PREFIX,PORT:process.env.PORT,NODE_ENV:process.env.NODE_ENV,NEXT_RUNTIME:process.env.NEXT_RUNTIME,NEXT_PRIVATE_WORKER:process.env.NEXT_PRIVATE_WORKER,PI_WEB_PASSWORD:process.env.PI_WEB_PASSWORD,PI_USER_SETTING:process.env.PI_USER_SETTING,PI_SESSION_ID:process.env.PI_SESSION_ID}))'`;
          const result = await tool.execute("call", { command: probe }, undefined, undefined, ctx(session.cwd));
          const text = result.content.map(item => item.type === "text" ? item.text : "").join("");
          const env = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
          expect(env).toMatchObject({ FROM_PREFIX: "p", PI_USER_SETTING: "preserved", PI_SESSION_ID: "web-test" });
          for (const key of ["PORT", "NODE_ENV", "NEXT_RUNTIME", "NEXT_PRIVATE_WORKER", "PI_WEB_PASSWORD"]) {
            expect(env[key], `${key} after round ${round}`).toBeUndefined();
          }
          expect(result.details?.shell).toMatchObject({ owner: "forge", ownerSource: "inline" });
        }
      }, [bindBash, webProjectBash()], { shellCommandPrefix: 'export FROM_PREFIX="${FROM_PREFIX:-}p"' });
    } finally {
      for (const name of names) {
        if (original[name] === undefined) delete process.env[name];
        else process.env[name] = original[name];
      }
    }
  }, 20000);

  it("keeps bash absent when the host exposes no bash at all", async () => {
    await withSession({ tools: ["read"] }, async session => {
      expect(session.getToolDefinition("bash")).toBeUndefined();
    }, [bindBash]);
  });
});
