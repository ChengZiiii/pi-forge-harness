import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rpcHarness = readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../tests/offline/workflow-launch-rpc.mjs"), "utf8");

describe("workflow question acceptance matrix", () => {
  it("keeps the ordinary Worker scenario and proves only its addressed calls resume", () => {
    expect(rpcHarness).toContain("'restart-question'");
    expect(rpcHarness).toContain("async function incrementalQuestions");
    expect(rpcHarness).toContain("only the addressed attempt resumes before next answer");
  });

  it.each(["crew-question", "swarm-question"] as const)("correlates %s attempts by composite task key and validates completed receipts", (scenario) => {
    expect(rpcHarness).toContain(`'${scenario}'`);
    expect(rpcHarness).toContain("snapshot.attempts.find(a => a.run_id === original.run_id && a.task_id === original.task_id && a.dispatch_id === original.dispatch_id)");
    expect(rpcHarness).toContain("const task = workflowTask(tasks, original)");
    expect(rpcHarness).toContain("taskKey('question-run', task.id) === attempt.task_id");
    expect(rpcHarness).toContain("after.receipts.find(r => r.dispatch_id === original.dispatch_id)");
    expect(rpcHarness).toContain("row?.stopped === 1 && row.accepted === 1 && task?.state === 'accepted'");
    expect(rpcHarness).toContain("receipt.outcome, 'executed'");
    expect(rpcHarness).toContain("proof submitted separately");
  });

  it("retains the Swarm independent-branch progression while the question is pending", () => {
    expect(rpcHarness).toContain("independent report while blocked");
    expect(rpcHarness).toContain("/swarm accept question-run branch");
  });
});
