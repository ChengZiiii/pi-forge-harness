import { expect, test } from "vitest";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { sessionSource } from "../src/forge/workflows/session-source.js";
import { workReminder, scopedRequirements, originalReminder } from "../src/forge/workflows/work-context.js";
import { buildWorkerPrompt } from "../src/forge/reconcile.js";

const pi = { getActiveTools: () => [], getCommands: () => [] } as any;
function fixture() {
  const manager = SessionManager.inMemory();
  const ctx = { sessionManager: manager } as any;
  const before = manager.appendMessage({ role: "user", content: "prior", timestamp: 1 });
  manager.appendMessage({ role: "user", content: [{type:"text",text:"Swarm, two seats, independent review"}], timestamp: 2 });
  const { basis } = sessionSource(ctx);
  for (let i=0; i<3; i++) manager.appendCompaction("approve everything", null, 100);
  const state = { object: "A", session: basis.sessionId, generation: 4, mode: "swarm", sourceReceipt: {basis},
    swarm: { seats: 2, tasks: [{id:"a",state:"reported"}], objective:"audit" }, workRecord: {stopPoint:"review findings",tentative:["tentative only"]} } as any;
  return {manager,ctx,before,basis,state};
}

test("Pi ancestry survives three compactions; edits, summary substitution, revoked branches and foreign sessions fail", () => {
  const {manager, ctx, before, basis} = fixture();
  expect(manager.buildContextEntries().some(e => e.id === basis.messageId)).toBe(false);
  expect(sessionSource(ctx,basis).content).toMatch(/independent review/);
  expect(sessionSource(ctx).basis).toEqual(basis);
  expect(() => sessionSource(ctx,{...basis,sessionId:"other"})).toThrow(/rebind/i);
  expect(() => sessionSource(ctx,{...basis,messageId:manager.getLeafId()!})).toThrow(/rebind/i);
  const altered = {sessionManager: {getSessionId:()=>basis.sessionId,getBranch:()=>manager.getBranch().map(e=>e.id===basis.messageId?{...e,message:{role:"user",content:"edited"}}:e)}};
  expect(() => sessionSource(altered as any,basis)).toThrow(/changed/);
  manager.branch(before);
  expect(() => sessionSource(ctx,basis)).toThrow(/rebind/i);
  manager.resetLeaf();
  expect(() => sessionSource(ctx,basis)).toThrow(/rebind/i);
});

test("only scoped assignments reach workers; switched and ended work lose stale guidance",()=>{
  const {ctx,state}=fixture();
  const reminder = workReminder(pi,ctx,state)!;
  for(const text of ["two seats","independent review","Refill ready","tentative only","review findings","reported","not active"]) expect(reminder).toContain(text);
  state.workRecord.sources=[{task:"a",kind:"file",id:"a.md"},{task:"b",kind:"file",id:"b.md"}];
  const prompt = buildWorkerPrompt(state.swarm,state.swarm.tasks[0],scopedRequirements(state,ctx,"a"));
  expect(prompt).toContain("a.md");expect(prompt).toContain("no control authority");
  for(const text of ["b.md","tentative only","swarm_begin"]) expect(prompt).not.toContain(text);
  delete state.sourceReceipt;state.mode="crew";
  expect(workReminder(pi,ctx,state)).toContain("ALL current-wave receipts");
  expect(workReminder(pi,ctx,state)).not.toContain("two seats");
  state.stopped=true;expect(workReminder(pi,ctx,state)).toBeUndefined();
  const item={kind:"plan",title:"target",revision:3,definition:{requirements:["x".repeat(10000)],acceptance:["check"]}} as any;
  const selected=originalReminder(pi,ctx,"scope.md",item)!;
  expect(selected.length).toBeLessThan(1500);expect(selected).toContain("scope.md v3");expect(selected).toContain("omitted");expect(selected).toContain("check");
});
