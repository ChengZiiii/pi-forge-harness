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
import { TodoController, type TodoControllerDeps } from "./controller.js";
export interface TodoHostOptions extends TodoControllerDeps {
    pi: ExtensionAPI;
}
export declare function registerTodoFeature(options: TodoHostOptions): TodoController;
