import { expect, it } from "vitest";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fixture } from "./dynamic-store-fixture.js";
import { attempt, claimCheckSend, preparedCheck, reserve } from "../src/forge/workflows/dynamic/recovery.js";
import { instanceKey } from "../src/forge/workflows/dynamic/store.js";

it("only an explicit fixed-check preparation survives a restart and two stale contenders get one send", () => {
  const f = fixture();
  f.create();
  const id = "gate", ref = "suite", root = "a", file = join(f.project, "writes");
  const instance = instanceKey(root, f.store.read(root).definition.revision, ref, ["final"]);
  const change = { id, ref, instance, generation: f.generation };
  f.store.commit(root, 1, `prepare-check:${id}`, change, (s, c) => { reserve(s, c, ref, ["final"], id, id); });
  const reopened = f.restart();
  const { snapshot, events } = reopened.history(root);
  const a = attempt(snapshot.state, id);
  expect(preparedCheck(a, events[1].change, f.generation, ref)).toBe(true);
  for (const proof of [undefined, { ...change, generation: 0 }, { ...change, instance: "other" }])
    expect(preparedCheck(a, proof, f.generation, ref)).toBe(false);
  expect(() => claimCheckSend(reopened, root, snapshot.seq, id, true, () => { throw Error("revoked"); })).toThrow("revoked");
  for (let n = 0; n < 2; n++) {
    if (claimCheckSend(reopened, root, snapshot.seq, id, true, () => {})) appendFileSync(file, "x");
  }
  const again = f.restart().read(root);
  expect(preparedCheck(attempt(again.state, id), change, f.generation, ref)).toBe(false);
  expect(again.state.attempts).toHaveLength(1);
  expect(again.seq).toBe(snapshot.seq + 1);
  expect(readFileSync(file, "utf8")).toBe("x");
});
