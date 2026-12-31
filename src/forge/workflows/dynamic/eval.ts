import { Type } from "@sinclair/typebox";
import { resolvePermission } from "../../permission-mode.js";
import { realpathSync } from "node:fs";
import { decode, need, shape, text, type Fields } from "./data.js";
import { advanceEngine, type EngineState } from "./engine.js";
import { evaluateLocal, preflightLocal, hasReads } from "./local-read.js";
import { isLocal } from "./local.js";
import { parseLocalFragment } from "./program.js";

/** Common implementation for tool and command. The caller supplies trusted project and current read permission. */
export const evalParameters = Type.Object({ draft: Type.String() }, { additionalProperties: false });
export const evalDescription = "Trial read-only Dynamic v1 local steps before approval. draft JSON: {program,bindings} JSON strings; final:[], sample exit via int input. No dispatch or checks.";
export function dynamicEval(raw: string, project: string, trustedRoot: string | undefined, canRead: boolean, sessionId?: string) {
  need(trustedRoot, "eval.session");
  // The ledger folds Windows paths to lowercase. Resolve both to their on-disk spelling.
  const root = realpathSync.native(project);
  need(root === realpathSync.native(trustedRoot), "eval.permission");
  const permission = resolvePermission({ sessionId, project: root, projectTrusted: true });
  need(["standard", "readOnly", "yolo"].includes(permission.mode), "eval.permission");
  const input = decode<{ program: string; bindings: string }>(raw, "eval");
  shape(input, "eval", ["program", "bindings"]);
  text(input.program, "eval.program"); text(input.bindings, "eval.bindings");
  const preview = parseLocalFragment(input.program, input.bindings);
  need(canRead || !hasReads(preview.program.body), "eval.read");
  preflightLocal(realpathSync(project), preview.bindings, preview.program.body);
  let state: EngineState = { runId: "eval", revision: 1, ownerEpoch: 1, instances: {} };
  let transition = advanceEngine(preview, state);
  const results: Fields<unknown> = {};
  const start = Date.now();
  for (let count = 0; !transition.complete && count < preview.bounds.steps; count++) {
    need(Date.now() - start < preview.program.limits.seconds * 1000, "eval.deadline");
    const intent = Object.values(transition.state.instances).find(i => i.state === "pending")?.intent;
    need(intent && isLocal(intent.step), "eval", "fragment blocked");
    const step = intent.step;
    const args = step.op === "local.checkResult" ? { exit: preview.bindings.inputs[step.ref].value } : intent.args;
    const value = evaluateLocal(project, preview.bindings, step, args);
    need(Date.now() - start < preview.program.limits.seconds * 1000, "eval.deadline");
    results[intent.path] = value;
    state = transition.state;
    transition = advanceEngine(preview, state, { ...intent, kind: "local", raw: JSON.stringify(value), evidence: "trial" });
  }
  need(transition.complete, "eval", "fragment incomplete");
  const encoded = JSON.stringify(results);
  const large = Buffer.byteLength(encoded) > 8192;
  const omitted = Buffer.byteLength(JSON.stringify(transition.result)) > 4096;
  return { bounds: preview.bounds, limits: preview.program.limits, result: omitted ? undefined : transition.result,
    results: large ? {} : results, ...(large && { excerpt: encoded.slice(0, 1024) }),
    truncated: large || omitted || Object.values(results).some(v => (v as { truncated?: boolean })?.truncated),
    notice: "Read-only trial; sample exits are not check evidence or execution authorization." };
}
