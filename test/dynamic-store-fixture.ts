import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import { ForgeLedger } from "../src/forge/ledger.js";
import { DynamicStore, digest } from "../src/forge/workflows/dynamic/store.js";
import { parseProgram } from "../src/forge/workflows/dynamic/program.js";
import type { Delivery } from "../src/forge/workflows/dynamic/artifacts.js";

const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });
export function fixture(path = "report.txt") {
  const project = mkdtempSync(join(tmpdir(), "dynamic-store-"));
  const file = join(project, "ledger.sqlite");
  let ledger = new ForgeLedger(file);
  cleanup.push(() => { ledger.close(); rmSync(project, { recursive: true, force: true }); });
  ledger.createRun({ runId: "run", project, parentSession: "session" });
  let generation = ledger.acquireControl("run", "owner");
  const open = () => new DynamicStore<Delivery>(ledger, "run", generation, "session", project);
  const bindings = { inputs: { answer: { type: "string", value: "private-answer" } }, groups: {
    write: { mode: "solo", inputs: {}, result: "job", tasks: { job: { role: "reader", description: "write report", acceptance: ["receipt"], attempts: 1, dependencies: [], resources: [], output: "bool" } } }
  }, roles: ["reader"], modules: {},
    questions: { input: { prompt: "Continue?", answer: "bool" } }, artifacts: { report: path },
    checks: { suite: { entry: "check.mjs", args: [], cwd: ".", timeout: 3, artifacts: ["report"] } } };
  const preview = parseProgram(JSON.stringify({ v: 1, limits: { steps: 8, attempts: 8, seconds: 10, parallel: 1 },
    body: [{ id: "write", op: "stage", mode: "solo", group: "write", args: {} }], final: ["suite"] }), JSON.stringify(bindings));
  const definition = { source: "proposal", version: "v1", decisionId: "trusted", revision: digest(preview.program), preview };
  const store = open();
  function create(root = "a") {
    store.create(root, definition, { attempts: [], instances: [], artifacts: [], checks: [], required: [], expansionComplete: false });
  }
  function restart() {
    ledger.releaseControl("run", "owner", generation);
    ledger.close();
    ledger = new ForgeLedger(file);
    generation = ledger.acquireControl("run", "owner");
    return open();
  }
  return { project, file, ledger, generation, store, create, restart, preview, bindings };
}
