import type { WorkflowLaunchServiceContract } from "./workflow-launch-types.js";

/** Bound by the host, never by model arguments. Decisions are supplied, not minted here. */
export function workflowBackend(service: WorkflowLaunchServiceContract, session: string) {
  type Service = WorkflowLaunchServiceContract;
  return {
    update(object: string, input: import("./arrangement.js").ArrangementUpdate) {
      if (!service.updateArrangement) throw Error("Run adjustment unavailable");
      return service.updateArrangement(session, object, input);
    },
    inspect: (object: string) => service.inspect(session, object),
    prepare: (input: Omit<Parameters<Service["prepare"]>[0], "session">) => service.prepare({ ...input, session }),
    prepared(ref: string) {
      const record = service.getPrepared(ref);
      if (!session || !record || record.sessionId !== session) throw new Error("Preparation is missing or belongs to another session");
      return record;
    },
    decide(...args: Parameters<Service["decide"]>) {
      if (!session || !args[2] || args[2].sessionId !== session) throw new Error("Current session decision required");
      return service.decide(...args);
    },
    control(...args: Parameters<Service["control"]>) {
      if (!session || args[2]?.sessionId !== session) throw new Error("Current session decision required");
      return service.control(...args);
    },
  };
}
