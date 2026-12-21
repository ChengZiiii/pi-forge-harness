/**
 * Pi host integration for the todo tool and `/todos` command.
 *
 * Registration is deferred until `session_start` so ownership of the tool and
 * command names can be checked against Pi's bound registry first. When another
 * provider already owns either entry (or ownership cannot be verified), Forge
 * fails closed: it does not register, warns with the conflicting owners, and
 * leaves the original provider untouched.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createTodoTool } from "../tools/todo.js";
import { TodoController, type TodoControllerDeps } from "./controller.js";

export interface TodoHostOptions extends TodoControllerDeps {
  pi: ExtensionAPI;
}

function safeSourceLabel(sourceInfo: any): string {
  if (!sourceInfo || typeof sourceInfo !== "object") return "unknown source";
  const source = typeof sourceInfo.source === "string" && sourceInfo.source ? sourceInfo.source : "unknown";
  const path = typeof sourceInfo.path === "string" && sourceInfo.path ? ` ${sourceInfo.path}` : "";
  return `${source}${path}`;
}

/** Stable ownership identity; missing/partial source metadata cannot prove ownership. */
function sourceIdentity(sourceInfo: any): string | undefined {
  if (!sourceInfo || typeof sourceInfo !== "object") return undefined;
  const path = sourceInfo.path;
  const source = sourceInfo.source;
  const scope = sourceInfo.scope;
  const origin = sourceInfo.origin;
  if (typeof path !== "string" || path.length === 0) return undefined;
  if (typeof source !== "string" || source.length === 0) return undefined;
  if (scope !== "user" && scope !== "project" && scope !== "temporary") return undefined;
  if (origin !== "package" && origin !== "top-level") return undefined;
  const baseDir = typeof sourceInfo.baseDir === "string" ? sourceInfo.baseDir : "";
  return JSON.stringify([path, source, scope, origin, baseDir]);
}

function notifyWarning(ctx: any, message: string): void {
  try {
    ctx?.ui?.notify?.(message, "warning");
  } catch {
    /* optional UI channel */
  }
}

function sessionIdOf(ctx: any): string | undefined {
  try {
    const id = ctx?.sessionManager?.getSessionId?.();
    return typeof id === "string" && id ? id : undefined;
  } catch {
    return undefined;
  }
}

export function registerTodoFeature(options: TodoHostOptions): TodoController {
  const { pi, ...deps } = options;
  const controller = new TodoController(deps);
  let registered = false;
  let toolIdentity: string | undefined;
  let commandIdentity: string | undefined;
  let conflictReason: string | undefined;
  let lastNotifiedKey: string | undefined;

  function setConflict(reason: string): void {
    conflictReason = reason;
    controller.setConflict(reason);
  }

  function clearConflict(): void {
    if (conflictReason !== undefined || controller.getConflict() !== undefined) {
      conflictReason = undefined;
      controller.setConflict(undefined);
      lastNotifiedKey = undefined;
    }
  }

  function preRegisterConflict(): string | undefined {
    let tools: any[];
    let commands: any[];
    try {
      const rawTools = (pi as any).getAllTools?.();
      const rawCommands = (pi as any).getCommands?.();
      if (!Array.isArray(rawTools) || !Array.isArray(rawCommands)) {
        return "Todo ownership could not be verified because Pi did not return tool and command registries; Forge todo is disabled rather than risk shadowing another provider.";
      }
      tools = rawTools;
      commands = rawCommands;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return `Todo ownership could not be verified (${message}); Forge todo is disabled rather than risk shadowing another provider.`;
    }

    const toolOwners = tools.filter(t => t && t.name === "todo");
    const commandOwners = commands.filter(
      c => c && typeof c.name === "string" && (c.name === "todos" || c.name.startsWith("todos:")),
    );
    if (toolOwners.length === 0 && commandOwners.length === 0) return undefined;

    const owners = [
      ...toolOwners.map(t => `todo tool (${safeSourceLabel(t.sourceInfo)})`),
      ...commandOwners.map(c => `/${c.name} (${safeSourceLabel(c.sourceInfo)})`),
    ];
    const unique = Array.from(new Set(owners));
    return `Todo entry conflict: ${unique.join(", ")} already exists. Forge todo is disabled for this session; choose a single provider by disabling or removing the other todo tool or /todos command, then reload.`;
  }

  function verifyRegistration(): string | undefined {
    let tools: any[];
    let commands: any[];
    try {
      const rawTools = (pi as any).getAllTools?.();
      const rawCommands = (pi as any).getCommands?.();
      if (!Array.isArray(rawTools) || !Array.isArray(rawCommands)) {
        return "Todo registration could not be verified because Pi did not return tool and command registries.";
      }
      tools = rawTools;
      commands = rawCommands;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return `Todo registration could not be verified (${message}).`;
    }

    const toolOwners = tools.filter(t => t && t.name === "todo");
    if (toolOwners.length === 0) {
      return "Todo entry conflict: the Forge todo tool is missing after registration; Forge todo is disabled. Choose one provider and reload.";
    }
    if (toolOwners.length > 1) {
      return `Todo entry conflict: multiple todo tools exist (${toolOwners.map(t => safeSourceLabel(t.sourceInfo)).join(", ")}). Forge todo is disabled; choose one provider and reload.`;
    }
    const tool = toolOwners[0];
    const toolId = sourceIdentity(tool.sourceInfo);
    if (!toolId) {
      return `Todo registration is unsafe: todo tool ownership could not be verified (${safeSourceLabel(tool.sourceInfo)}); Forge todo is disabled.`;
    }
    if (toolIdentity && toolId !== toolIdentity) {
      return `Todo entry conflict: the todo tool now belongs to ${safeSourceLabel(tool.sourceInfo)} instead of Forge. Forge todo is disabled; choose one provider and reload.`;
    }
    if (!toolIdentity) toolIdentity = toolId;
    if (tool.exposure !== "model-only") {
      return "Todo registration is unsafe: the registered todo tool is not model-only; Forge todo is disabled.";
    }

    const commandOwners = commands.filter(c => c && c.name === "todos");
    if (commandOwners.length === 0) {
      return "Todo entry conflict: /todos was renamed, removed, or replaced by the host or another extension. Forge todo is disabled; choose one provider and reload.";
    }
    if (commandOwners.length > 1) {
      return `Todo entry conflict: multiple /todos commands exist (${commandOwners.map(c => safeSourceLabel(c.sourceInfo)).join(", ")}). Forge todo is disabled; choose one provider and reload.`;
    }
    const ownCommand = commandOwners[0];
    const ownCommandId = sourceIdentity(ownCommand.sourceInfo);
    if (!ownCommandId) {
      return `Todo registration is unsafe: /todos ownership could not be verified (${safeSourceLabel(ownCommand.sourceInfo)}); Forge todo is disabled.`;
    }
    if (commandIdentity && ownCommandId !== commandIdentity) {
      return `Todo entry conflict: /todos now belongs to ${safeSourceLabel(ownCommand.sourceInfo)} instead of Forge. Forge todo is disabled; choose one provider and reload.`;
    }
    if (!commandIdentity) commandIdentity = ownCommandId;
    if (ownCommandId !== toolId) {
      return "Todo registration is unsafe: the todo tool and /todos do not share the same verified Forge source; Forge todo is disabled.";
    }

    const suffixed = commands.find(
      c => c && typeof c.name === "string" && c.name.startsWith("todos:"),
    );
    if (suffixed) {
      return `Todo entry conflict: multiple /todos commands exist (including /${suffixed.name} from ${safeSourceLabel(suffixed.sourceInfo)}). Forge todo is disabled; choose one provider and reload.`;
    }
    return undefined;
  }

  function ensureRegistered(_ctx: any): void {
    if (!registered) {
      const conflict = preRegisterConflict();
      if (conflict) {
        setConflict(conflict);
        return;
      }
      try {
        (pi as any).registerTool(createTodoTool(controller));
        (pi as any).registerCommand("todos", {
          description: "View the current branch todo list (read-only)",
          handler: async (_args: string, commandCtx: any) => {
            await controller.handleCommand(commandCtx);
          },
        });
        registered = true;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        setConflict(`Todo registration failed (${message}); Forge todo is disabled.`);
        return;
      }
    }

    const verifyError = verifyRegistration();
    if (verifyError) {
      setConflict(verifyError);
      return;
    }
    clearConflict();
  }

  pi.on("session_start", async (_event, ctx) => {
    ensureRegistered(ctx);
    controller.bindSession(ctx);
    const reason = conflictReason ?? controller.getConflict();
    if (reason) {
      const key = `${sessionIdOf(ctx) ?? "unknown"}:${reason}`;
      if (key !== lastNotifiedKey) {
        lastNotifiedKey = key;
        notifyWarning(ctx, reason);
      }
    }
  });

  pi.on("session_tree", async (_event, ctx) => {
    controller.reconcile(ctx);
  });

  pi.on("session_compact", async (_event, ctx) => {
    controller.reconcile(ctx);
  });

  pi.on("turn_end", async (event, ctx) => {
    controller.handleTurnEnd(event, ctx);
  });

  pi.on("agent_settled", async (_event, ctx) => {
    controller.handleAgentSettled(ctx);
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    controller.shutdown(ctx);
  });

  return controller;
}
