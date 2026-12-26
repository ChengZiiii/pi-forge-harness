import { describe, expect, it } from "vitest";
import { registerWorkflows, planFile, goalFile, goalDigest, type WorkflowState } from "../../src/forge/workflows/index.js";
import { goalPresentation } from "../../src/forge/workflows/goal-dashboard.js";
import { ForgeLedger, canonicalClaimPath, runIdFor } from "../../src/forge/ledger.js";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
const project = canonicalClaimPath(join(tmpdir(), "forge-in-memory-workflow"));

const plan = () => planFile.renderPlan({ goal: "g", context: "c", approach: "a", tasks: ["t"], risks: "r", acceptance: ["ok"] }, new Date().toISOString());
const task = (id: string) => ({ id, description: id, dependencies: [] as string[], claims: [], acceptance: [], state: "ready" as const, attempts: [] });
const state = (): WorkflowState => ({ session: "a", object: "run", generation: 0, mode: "swarm", paused: false, stopped: false, consumed: [] });
function setup() { let handler: any; const api = { on: (name: string, h: any) => { if (name === "tool_call") handler = h; } } as unknown as ExtensionAPI; const w = registerWorkflows(api, { resolveRole: role => `fixture:${role}`, verifyDecision: d => d.id.startsWith("trusted"), verifySnapshot: () => true }); return { w, handler }; }
const ledger = () => ({ version: 1 as const, runId: "r", owner: "a", objective: "o", revision: 1, seats: 2, state: "active" as const, tasks: Array.from({length: 6}, (_, i) => task(String(i))), ownedChildren: [] });

describe("workflow facade", () => {
  for (const mode of ["solo", "crew", "swarm"] as const) for (const withPlan of [false, true]) for (const withGoal of [false, true]) it(`${mode} plan=${withPlan} goal=${withGoal}`, () => {
    const {w} = setup(); const s = state(); s.mode = mode; s.swarm = ledger(); if (mode === "crew") s.wave = Object.fromEntries(s.swarm.tasks.map((t, i) => [t.id, i < 2 ? 1 : 2])); if (withPlan) s.plan = plan(); if (withGoal) s.goal = { maxMinutes: 4320, elapsedMinutes: 0, maxTurns: 25, turnsUsed: 0, noProgress: 0 }; w.bind(s);
    if (withPlan) {
      expect(w.dispatch("a", "run")).toEqual([]);
      w.decide({ id: "trusted-approve", session: "a", object: "run", generation: 0, digest: w.decisionDigest("a", "run"), action: "approve" });
      expect(w.dispatch("a", "run")).toEqual([]); // approve-only starts nothing
      const current = w.getState("a", "run");
      w.decide({ id: "trusted-run", session: "a", object: "run", generation: current.generation, digest: w.decisionDigest("a", "run"), action: "run" });
    }
    // An approved Plan run is independent execution authority and must not be
    // blocked by an attached Goal that has no valid supervision authorization.
    expect(w.dispatch("a", "run")).toHaveLength(withGoal && !withPlan ? 0 : mode === "solo" ? 1 : 2);
  });
  it("rejects forged and replayed decisions and isolates sessions", async () => {
    const {w, handler} = setup(); const s = state(); s.plan = plan(); w.bind(s);
    const d = { id: "forged", session: "a", object: "run", generation: 0, digest: w.decisionDigest("a", "run"), action: "approve" as const };
    expect(() => w.decide(d)).toThrow();
    // A draft alone does not impose whole-session read-only mode.
    expect(await handler({toolName: "bash"}, {sessionManager: {getSessionId: () => "a"}})).toBeUndefined();
    w.setMode("a", "plan", "run");
    expect(await handler({toolName: "bash"}, {sessionManager: {getSessionId: () => "a"}})).toHaveProperty("block", true);
    expect(await handler({toolName: "bash"}, {sessionManager: {getSessionId: () => "b"}})).toBeUndefined();
    // Explicit run is refused while still in Plan Mode; exit first.
    w.decide({...d, id: "trusted-approve"}); expect(() => w.decide({...d, id: "trusted-approve"})).toThrow();
    expect(() => w.decide({...d, id: "trusted-run-early", generation: 1, digest: w.decisionDigest("a", "run"), action: "run"})).toThrow(/Exit Plan Mode/);
    w.setMode("a", "normal", undefined);
    w.decide({...d, id: "trusted-run", generation: 1, digest: w.decisionDigest("a", "run"), action: "run"});
    w.tick("a", "run", 1); const result = await w.accept("a", "run", [{criterion: "ok", pass: true, evidence: "proof"}]); expect(result.failures).toEqual([]); expect(planFile.parsePlan(result.state.plan!).status).toBe("done");
  });
  it("six tasks, two seats, refill and crew wave barrier", () => {
    for (const mode of ["swarm", "crew"] as const) { const {w} = setup(); const s = state(); s.mode = mode; const l = ledger(); l.tasks[0]!.state = "running" as any; l.tasks[1]!.state = "reported" as any; s.swarm = l; s.wave = Object.fromEntries(l.tasks.map((t, i) => [t.id, i < 2 ? 1 : 2])); w.bind(s); expect(w.dispatch("a", "run").map(t => t.id)).toEqual(mode === "swarm" ? ["2"] : []); }
  });
  it("persists attached state and rejects stale control", () => {
    const ledger = new ForgeLedger(":memory:"); ledger.createRun({runId:"r", project, parentSession:"a"}); const generation = ledger.acquireControl("r", "owner");
    const {w} = setup(); w.attach(ledger, "r", generation, "a"); w.bind(state());
    const changed = w.snapshot("a")[0]!; changed.paused = true; w.replace(changed, changed.generation);
    expect(() => w.replace(changed, changed.generation)).toThrow(/stale/);
    const other = setup().w; other.attach(ledger, "r", generation, "a"); expect(other.snapshot("a")[0]!.paused).toBe(true); expect(other.snapshot("b")).toEqual([]);
    ledger.releaseControl("r", "owner", generation); expect(() => w.replace(changed, generation)).toThrow(); ledger.close();
  });
  it("runs frozen checks in the canonical attached project and rechecks for goal completion", async () => {
    const root = mkdtempSync(join(tmpdir(), "forge-check-")); const db = new ForgeLedger(":memory:");
    try {
      writeFileSync(join(root, "proof.txt"), "verified");
      db.createRun({runId:"r", project:canonicalClaimPath(root), parentSession:"a"}); const generation = db.acquireControl("r", "owner");
      const {w} = setup(); w.attach(db, "r", generation, "a"); const s = state(); s.mode = "solo"; s.plan = planFile.renderPlan({goal:"g",context:"c",approach:"a",tasks:["t"],risks:"r",acceptance:["ok"],checks:[{kind:"contains",file:"proof.txt",text:"verified"}]}, new Date().toISOString()); s.goal = {maxMinutes:4320,elapsedMinutes:0,maxTurns:10,turnsUsed:0,noProgress:0,description:"goal",checks:[{kind:"contains",file:"proof.txt",text:"verified"}],startedAt:Date.now()}; s.goal.authorization=goalDigest(s.goal); w.bind(s);
      w.decide({id:"trusted-1",session:"a",object:"run",generation:0,digest:w.decisionDigest("a","run"),action:"approve_run"}); w.tick("a","run",1);
      expect((await w.accept("a","run",[{criterion:"ok",pass:true,evidence:"proof"}])).failures).toEqual([]);
      writeFileSync(join(root, "proof.txt"), "changed"); expect((await w.completeGoal("a","run")).failures).toHaveLength(1);
      writeFileSync(join(root, "proof.txt"), "verified"); expect((await w.completeGoal("a","run")).state.goal?.completed).toBe(true);
    } finally { db.close(); rmSync(root,{recursive:true,force:true}); }
  });
  it("allows only verified closed plans to settle goals without authorizing dispatch or plan edits", async () => {
    const api={on() {}} as unknown as ExtensionAPI;
    const make=()=>registerWorkflows(api,{resolveRole: role => `fixture:${role}`,verifySnapshot:()=>true,verifyDecision:()=>true,now:()=>1000,runChecks:async()=>[{pass:true,evidence:"proof"}]});
    const w=make(), s=state(); s.plan=planFile.renderPlan({goal:"g",context:"c",approach:"a",tasks:["t"],risks:"r",acceptance:["ok"],checks:[{kind:"contains",file:"x",text:"y"}]},new Date().toISOString());
    s.goal={maxMinutes:100,elapsedMinutes:0,maxTurns:10,turnsUsed:0,noProgress:0,description:"goal",checks:[{kind:"contains",file:"x",text:"y"}],startedAt:1000}; s.goal.authorization=goalDigest(s.goal); s.swarm=ledger(); s.swarm.tasks.forEach(t=>{t.state="accepted";}); s.swarm.state="closed"; w.bind(s);
    w.decide({id:"approve",session:"a",object:"run",generation:0,digest:w.decisionDigest("a","run"),action:"approve_run"}); w.tick("a","run",1);
    const closed=(await w.accept("a","run",[{criterion:"ok",pass:true,evidence:"proof"}])).state;
    expect(closed.approvedDigest).toBeUndefined(); expect(w.goalDecision("a").object).toBe("run"); expect(goalPresentation(closed,1000).status).not.toBe("blocked: plan not approved");
    expect(w.dispatch("a","run")).toEqual([]); expect(()=>w.tick("a","run",1)).toThrow();
    const variants: Array<(s: WorkflowState)=>void>=[s=>{delete s.planCompletion;},s=>{s.planCompletion!.digest="bad";},s=>{s.plan += "\nchanged";},s=>{s.planCompletion!.checks[0]!.pass=false;},s=>{s.planCompletion!.checks=[];},s=>{s.planCompletion!.evidence[0]!.evidence=" ";},s=>{s.planCompletion!.evidence=[];}];
    for (const corrupt of variants) { const bad=structuredClone(closed); corrupt(bad); const other=make(); other.bind(bad); expect(other.goalDecision("a").reason).toBe("plan-not-approved"); expect(goalPresentation(other.getState("a","run"),1000).status).toBe("blocked: plan not approved"); expect(()=>other.requestGoalCompletion("a","run")).toThrow(); await expect(other.completeGoal("a","run")).rejects.toThrow(/evidence/); expect(other.dispatch("a","run")).toEqual([]); }
    const before=w.getState("a","run").plan; w.requestGoalCompletion("a","run");
    const unclosed=w.getState("a","run"); unclosed.swarm=ledger(); w.replace(unclosed,unclosed.generation);
    const completed=await w.completeGoal("a","run").catch(error=>error); expect(String(completed)).toMatch(/execution not verified complete/);
    const next=w.getState("a","run"); next.swarm=undefined; w.replace(next,next.generation); expect((await w.completeGoal("a","run")).state.goal?.completed).toBe(true); expect(w.getState("a","run").plan).toBe(before);
  });
  it("rejects changed state while checks run", async () => {
    let finish!: (v: Array<{pass:boolean;evidence:string}>) => void;
    const api = {on() {}} as unknown as ExtensionAPI;
    const w = registerWorkflows(api,{verifyDecision: () => true, runChecks: () => new Promise(resolve => { finish = resolve; })});
    const s = state(); s.plan = planFile.renderPlan({goal:"g",context:"c",approach:"a",tasks:["t"],risks:"r",acceptance:["ok"],checks:[{kind:"contains",file:"x",text:"x"}]},new Date().toISOString()); w.bind(s);
    w.decide({id:"x",session:"a",object:"run",generation:0,digest:w.decisionDigest("a","run"),action:"approve_run"}); w.tick("a","run",1);
    const pending = w.accept("a","run",[{criterion:"ok",pass:true,evidence:"proof"}]); const next = w.getState("a","run"); next.paused = true; w.replace(next,next.generation); finish([{pass:true,evidence:"ok"}]);
    await expect(pending).rejects.toThrow(/changed/); expect(planFile.parsePlan(w.getState("a","run").plan!).status).toBe("approved");
  });
  it("independent approved goal completes only after frozen checks pass", async () => {
    const api = {on() {}} as unknown as ExtensionAPI; let pass = false;
    const w = registerWorkflows(api,{verifySnapshot:()=>true,runChecks:async()=>[{pass,evidence:"check"}],now:()=>1000}); const s = state(); s.mode="solo";
    s.goal = {maxMinutes:4320,elapsedMinutes:0,maxTurns:25,turnsUsed:0,noProgress:0,description:"independent",checks:[{kind:"contains",file:"x",text:"yes"}],startedAt:1000}; s.goal.authorization=goalDigest(s.goal); w.bind(s);
    expect(w.goalDecision("a").action).toBe("stop"); expect((await w.completeGoal("a","run")).failures).toHaveLength(1);
    pass=true; expect((await w.completeGoal("a","run")).state.goal?.completed).toBe(true); expect(w.goalDecision("a").reason).toBe("completed");
  });
  it("does not charge unbound turns or elapsed queue time", () => {
    let time=1000; const handlers = new Map<string,any>(); const api={on:(name:string,h:any)=>handlers.set(name,h)} as unknown as ExtensionAPI;
    const w=registerWorkflows(api,{verifySnapshot:()=>true,now:()=>time}); const ctx={sessionManager:{getSessionId:()=>"a"}};
    const s=state(); s.mode="solo"; s.goal={maxMinutes:5760,elapsedMinutes:100,turnsUsed:3,maxTurns:10,noProgress:0,description:"goal",checks:[{kind:"contains",file:"x",text:"y"}],startedAt:time}; s.goal.authorization=goalDigest(s.goal); w.bind(s);
    expect(w.goalDecision("a")).toMatchObject({action:"stop",reason:"supervision-unverified"});
    const before=w.getState("a","run");
    handlers.get("turn_end")({messageEntryId:"t1",toolResults:[]},ctx); handlers.get("turn_end")({messageEntryId:"t1",toolResults:[]},ctx);
    handlers.get("agent_settled")({aborted:false},ctx); handlers.get("agent_settled")({aborted:false},ctx);
    time += (5760-100)*60000; expect(w.getState("a","run")).toEqual(before);
    expect(w.goalDecision("a").reason).toBe("supervision-unverified");
  });
  it("does not attribute late events to either persisted queue head", () => {
    let time = 1000; const handlers = new Map<string, any>();
    const api = {on: (name: string, h: any) => handlers.set(name, h)} as unknown as ExtensionAPI;
    const db = new ForgeLedger(":memory:"); db.createRun({runId:"r",project,parentSession:"a"}); const generation = db.acquireControl("r", "owner");
    const make = () => { const w = registerWorkflows(api,{verifySnapshot:()=>true,now:()=>time}); w.attach(db,"r",generation,"a"); return w; };
    const w = make();
    for (const [object, startedAt] of [["z",1000],["a",2000]] as const) { const s=state(); s.object=object; s.mode="solo"; s.goal={maxMinutes:4320,elapsedMinutes:0,maxTurns:10,turnsUsed:0,noProgress:0,description:object,checks:[{kind:"contains",file:"x",text:"y"}],startedAt}; s.goal.authorization=goalDigest(s.goal); w.bind(s); }
    expect(w.goalDecision("a").object).toBe("z"); time += 60000;
    handlers.get("turn_end")({messageEntryId:"one",toolResults:[]},{sessionManager:{getSessionId:()=>"a"}});
    expect(w.getState("a","z").goal!.turnsUsed).toBe(0); expect(w.getState("a","a").goal!.turnsUsed).toBe(0);
    const first=w.getState("a","z"); first.paused=true; w.replace(first,first.generation);
    expect(make().goalDecision("a").object).toBe("a"); const snapshot=w.snapshot("a");
    handlers.get("turn_end")({messageEntryId:"one",toolResults:[]},{sessionManager:{getSessionId:()=>"a"}});
    handlers.get("agent_settled")({aborted:false},{sessionManager:{getSessionId:()=>"a"}});
    expect(w.snapshot("a")).toEqual(snapshot); expect(w.getState("a","z").goal!.elapsedMinutes).toBe(0); expect(w.getState("a","a").goal!.elapsedMinutes).toBe(0);
    db.close();
  });
  for (const minutes of [4320, 5760]) it(`retains ${minutes} minute budget while supervision is unavailable`, () => {
    let time=1000; const api={on() {}} as unknown as ExtensionAPI;
    const w=registerWorkflows(api,{verifySnapshot:()=>true,now:()=>time}); const s=state(); s.mode="solo";
    s.goal={maxMinutes:minutes,elapsedMinutes:0,maxTurns:10,turnsUsed:0,noProgress:0,description:"goal",checks:[{kind:"contains",file:"x",text:"y"}],startedAt:time}; s.goal.authorization=goalDigest(s.goal); w.bind(s);
    expect(w.goalDecision("a").action).toBe("stop"); time += 60*60000;
    const paused=w.getState("a","run"); paused.paused=true; w.replace(paused,paused.generation); expect(w.goalDecision("a").reason).toBe("paused");
    time += 20000*60000; const resumed=w.getState("a","run"); resumed.paused=false; w.replace(resumed,resumed.generation);
    time += minutes*60000; expect(w.goalDecision("a").reason).toBe("supervision-unverified"); expect(w.getState("a","run").goal!.elapsedMinutes).toBe(0);
  });
  it("runs checks only after an explicit completion signal", async () => {
    let calls=0; const api={on() {}} as unknown as ExtensionAPI;
    const w=registerWorkflows(api,{verifySnapshot:()=>true,now:()=>1000,runChecks:async()=>{calls++;return [{pass:true,evidence:"proof"}];}}); const s=state(); s.mode="solo";
    s.goal={maxMinutes:4320,elapsedMinutes:0,maxTurns:10,turnsUsed:0,noProgress:0,description:"goal",checks:[{kind:"contains",file:"x",text:"y"}],startedAt:1000}; s.goal.authorization=goalDigest(s.goal); w.bind(s);
    w.goalDecision("a"); w.goalDecision("a"); expect(calls).toBe(0); w.requestGoalCompletion("a","run"); expect(calls).toBe(0);
    const checking = w.completeGoal("a", "run");
    expect(w.goalChecksRunning("a", "run")).toBe(true);
    await expect(w.completeGoal("a", "run")).rejects.toThrow("Goal checks already running");
    expect((await checking).state.goal?.completed).toBe(true);
    expect(w.goalChecksRunning("a", "run")).toBe(false);
    expect(calls).toBe(1);
  });
  it("keeps queries read-only and attributes pending completion events to the original goal", async () => {
    let time=1000; const handlers=new Map<string,any>(); const api={on:(name:string,h:any)=>handlers.set(name,h)} as unknown as ExtensionAPI;
    const w=registerWorkflows(api,{verifySnapshot:()=>true,verifyDecision:()=>true,now:()=>time,runChecks:async()=>[{pass:true,evidence:"proof"}]});
    for (const [object,startedAt] of [["first",1000],["second",2000],["third",3000]] as const) { const s=state(); s.object=object; s.goal={maxMinutes:100,elapsedMinutes:0,maxTurns:10,turnsUsed:0,noProgress:0,description:object,checks:[{kind:"contains",file:"x",text:"y"}],startedAt}; s.goal.authorization=goalDigest(s.goal); w.bind(s); }
    const before=w.snapshot("a"); const first=w.getState("a","first");
    time+=60000; expect(w.goalDecision("a").object).toBe("first"); expect(w.goalDecision("a").object).toBe("first"); expect(w.snapshot("a")).toEqual(before);
    w.decide({id:"pause",session:"a",object:"first",generation:first.generation,digest:w.decisionDigest("a","first"),action:"pause"});
    expect(w.getState("a","first").goal!.elapsedMinutes).toBe(0); expect(w.goalDecision("a").object).toBe("second");
    const second=w.getState("a","second"); w.requestGoalCompletion("a","second"); time+=60000;
    const ctx={sessionManager:{getSessionId:()=>"a"}};
    handlers.get("turn_end")({messageEntryId:"last",toolResults:[]},ctx); handlers.get("agent_settled")({aborted:false},ctx);
    expect(w.getState("a","second").goal).toMatchObject({turnsUsed:0,noProgress:0,elapsedMinutes:0});
    expect(w.getState("a","first").goal!.turnsUsed).toBe(0); expect(w.getState("a","third").goal!.turnsUsed).toBe(0); expect(w.getState("a","third").goal!.noProgress).toBe(0); expect(w.goalDecision("a").action).toBe("stop");
    expect(second.generation).toBeLessThan(w.getState("a","second").generation);
    await w.completeGoal("a","second");
    const resume=w.getState("a","first"); w.decide({id:"resume",session:"a",object:"first",generation:resume.generation,digest:w.decisionDigest("a","first"),action:"resume"});
    expect(w.goalDecision("a").object).toBe("first"); time+=60000;
    const paused=w.getState("a","first"); paused.paused=true; w.replace(paused,paused.generation); expect(w.getState("a","first").goal!.elapsedMinutes).toBe(0);
  });
  for (const action of ["pause", "stop", "replace-pause", "replace-stop", "aborted", "recovered-pause", "recovered-stop"] as const) it(`releases a ${action} pending completion without blocking the next goal`, () => {
    let time=1000; const handlers=new Map<string,any>(); const api={on:(name:string,h:any)=>handlers.set(name,h)} as unknown as ExtensionAPI;
    const w=registerWorkflows(api,{verifySnapshot:()=>true,verifyDecision:()=>true,now:()=>time});
    for (const [object,startedAt] of [["first",1000],["second",2000]] as const) { const s=state(); s.object=object; s.goal={maxMinutes:100,elapsedMinutes:0,maxTurns:10,turnsUsed:0,noProgress:0,description:object,checks:[{kind:"contains",file:"x",text:"y"}],startedAt}; s.goal.authorization=goalDigest(s.goal); if (object === "first" && action.startsWith("recovered")) { s.goal.completionRequested=true; s.paused=action === "recovered-pause"; s.stopped=action === "recovered-stop"; } w.bind(s); }
    const ctx={sessionManager:{getSessionId:()=>"a"}};
    if (!action.startsWith("recovered")) {
      time+=60000; w.requestGoalCompletion("a","first");
      if (action === "aborted") {
        const pending=w.getState("a","first"); handlers.get("agent_settled")({aborted:true},ctx);
        expect(w.getState("a","first")).toEqual(pending);
        const pause=w.getState("a","first"); pause.paused=true; w.replace(pause,pause.generation);
      }
      else if (action.startsWith("replace")) { const s=w.getState("a","first"); s.paused=action === "replace-pause"; s.stopped=action === "replace-stop"; w.replace(s,s.generation); }
      else { const s=w.getState("a","first"); w.decide({id:action,session:"a",object:"first",generation:s.generation,digest:w.decisionDigest("a","first"),action:action as "pause" | "stop"}); }
      expect(w.getState("a","first").goal!.completionRequested).toBeUndefined();
    }
    expect(w.goalDecision("a").object).toBe("second");
    handlers.get("turn_end")({messageEntryId:"next",toolResults:[]},ctx);
    expect(w.getState("a","first").goal!.turnsUsed).toBe(0); expect(w.getState("a","second").goal!.turnsUsed).toBe(0);
    if (action.startsWith("recovered")) {
      const s=w.getState("a","first");
      w.decide({id:"resume",session:"a",object:"first",generation:s.generation,digest:w.decisionDigest("a","first"),action:"resume"});
      expect(w.getState("a","first").goal!.completionRequested).toBeUndefined();
      if (action === "recovered-pause") expect(w.goalDecision("a").object).toBe("first");
      else { expect(w.getState("a","first").stopped).toBe(true); expect(w.goalDecision("a").object).toBe("second"); }
    }
  });
  it("never starts an unauthorized goal", () => { const {w}=setup(); const s=state(); s.goal={maxMinutes:4320,elapsedMinutes:0,turnsUsed:0,maxTurns:5,noProgress:0}; w.bind(s); expect(w.goalDecision("a").reason).toBe("unauthorized"); });
  it("defaults to 72 hours and permits longer finite budgets", () => { expect(goalFile.DEFAULT_MAX_MINUTES).toBe(4320); expect(goalFile.validateGoalInput({goal:"g", criteria:["x"], checks:[{kind:"shell",cmd:"true"}], constraints:"c", maxMinutes:5760})).toEqual([]); });
  it("keeps attached workflows in the original session", () => {
    const db = new ForgeLedger(":memory:");
    db.createRun({runId:"ra", project, parentSession:"a"}); const gena = db.acquireControl("ra","ownerA");
    const {w} = setup(); w.attach(db,"ra",gena,"a"); w.bind(state());
    expect(() => w.handoff("a","run","b")).toThrow(/original session/);
    expect(w.snapshot("a")).toEqual([state()]);
    expect(() => w.getState("b","run")).toThrow();
    const rb = runIdFor(project,"b"); expect(db.openRun({runId:rb, project, parentSession:"b"})).toBe(0);
    const genb = db.acquireControl(rb,"ownerB"); const {w: wb} = setup(); wb.attach(db,rb,genb,"b");
    expect(wb.snapshot("b")).toEqual([]);
    expect(wb.snapshot("a")).toEqual([]);
    db.close();
  });
  it("refuses durable handoff even with a trusted decision id", () => {
    const db = new ForgeLedger(":memory:");
    db.createRun({runId:"ra", project, parentSession:"a"}); const gena = db.acquireControl("ra","ownerA");
    const {w} = setup(); w.attach(db,"ra",gena,"a"); w.bind(state());
    const decision = {id:"trusted-handoff", session:"a", object:"run", generation:0, digest:w.decisionDigest("a","run"), action:"handoff" as const, targetSession:"b"};
    expect(() => w.decide(decision)).toThrow(/original session/);
    expect(w.snapshot("a")).toEqual([state()]);
    expect(db.getDecision(decision.id)).toBeUndefined();
    expect(db.runInfo(runIdFor(project,"b"))).toBeUndefined();
    db.close();
  });
  it("keeps early tick/close from completing the plan or stopping dispatch and closes lower layers first", async () => {
    const api = {on() {}} as unknown as ExtensionAPI;
    const w = registerWorkflows(api, {resolveRole: role => `fixture:${role}`, verifySnapshot:()=>true, verifyDecision:()=>true, now:()=>1000, runChecks:async()=>[{pass:true,evidence:"check"}]});
    const s = state(); s.mode = "swarm";
    s.plan = planFile.renderPlan({goal:"g",context:"c",approach:"a",tasks:["t1","t2"],risks:"r",acceptance:["ok"],checks:[{kind:"contains",file:"x",text:"y"}]}, new Date().toISOString());
    const swarm = ledger(); swarm.seats = 2; swarm.tasks = swarm.tasks.slice(0, 2).map(t => ({ ...t, claims: [], acceptance: ["done"] }));
    s.swarm = swarm; s.wave = { "0": 1, "1": 1 };
    const goal: any = {maxMinutes:100,elapsedMinutes:0,maxTurns:10,turnsUsed:0,noProgress:0,description:"goal",checks:[{kind:"contains",file:"x",text:"y"}],startedAt:1000};
    goal.authorization = goalDigest(goal); s.goal = goal;
    w.bind(s);
    w.decide({id:"approve-run",session:"a",object:"run",generation:0,digest:w.decisionDigest("a","run"),action:"approve_run"});
    // Early tick while tasks are still ready: progress mark only, plan not done, dispatch intact.
    w.tick("a", "run", 1);
    let current = w.getState("a", "run");
    expect(planFile.parsePlan(current.plan!).status).toBe("approved");
    expect(w.dispatch("a", "run").map(t => t.id)).toEqual(["0", "1"]);
    const early = await w.accept("a", "run", [{criterion:"ok",pass:true,evidence:"premature"}]);
    expect(early.failures).toEqual(expect.arrayContaining(["Execution layer is not closed", "Execution tasks are not all accepted"]));
    current = w.getState("a", "run");
    expect(planFile.parsePlan(current.plan!).status).toBe("approved");
    expect(current.planCompletion).toBeUndefined();
    expect(w.dispatch("a", "run").map(t => t.id)).toEqual(["0", "1"]);
    // Legal close order: all tasks accepted -> execution close -> tick -> plan close -> goal close.
    const finishing = await (async () => {
      const stateNow = w.getState("a", "run");
      stateNow.swarm!.tasks.forEach(t => { t.state = "accepted"; });
      w.replace(stateNow, stateNow.generation);
      return w.closeExecution("a", "run", "swarm");
    })();
    expect(finishing.swarm!.state).toBe("closed");
    w.tick("a", "run", 2);
    const accepted = await w.accept("a", "run", [{criterion:"ok",pass:true,evidence:"independent"}]);
    expect(accepted.failures).toEqual([]);
    expect(planFile.parsePlan(accepted.state.plan!).status).toBe("done");
    expect(accepted.state.planCompletion).toBeDefined();
    w.requestGoalCompletion("a", "run");
    const completed = await w.completeGoal("a", "run");
    expect(completed.failures).toEqual([]);
    expect(completed.state.goal?.completed).toBe(true);
  });
  it("allows lower-layer execution close while goal settlement checks are pending", () => {
    const api = {on() {}} as unknown as ExtensionAPI;
    const w = registerWorkflows(api, {verifySnapshot:()=>true, verifyDecision:()=>true, now:()=>1000});
    const s = state(); s.mode = "swarm"; s.swarm = ledger();
    s.swarm.tasks.forEach(t => { t.state = "accepted"; });
    s.goal = {maxMinutes:100,elapsedMinutes:0,maxTurns:10,turnsUsed:0,noProgress:0,description:"goal",checks:[{kind:"contains",file:"x",text:"y"}],startedAt:1000,completionRequested:true} as any;
    s.goal.authorization = goalDigest(s.goal!);
    w.bind(s);
    const closed = w.closeExecution("a", "run", "swarm");
    expect(closed.swarm!.state).toBe("closed");
  });
  it("preserves gaps on cancelled or failed frozen checks without false completion", async () => {
    const api = {on() {}} as unknown as ExtensionAPI;
    let finish!: (value: Array<{pass:boolean;evidence:string}>) => void;
    let signalSeen: AbortSignal | undefined;
    const cancelling = registerWorkflows(api, {verifySnapshot:()=>true, verifyDecision:()=>true, now:()=>1000,
      runChecks:(_checks, signal) => { signalSeen = signal; return new Promise(resolve => { finish = resolve; signal?.addEventListener("abort", () => finish([{pass:true,evidence:"late pass"}])); }); }});
    const s = state(); s.mode = "solo";
    s.plan = planFile.renderPlan({goal:"g",context:"c",approach:"a",tasks:["t"],risks:"r",acceptance:["ok"],checks:[{kind:"contains",file:"x",text:"y"}]}, new Date().toISOString());
    cancelling.bind(s);
    cancelling.decide({id:"approve",session:"a",object:"run",generation:0,digest:cancelling.decisionDigest("a","run"),action:"approve_run"});
    cancelling.tick("a", "run", 1);
    const controller = new AbortController();
    const pending = cancelling.accept("a", "run", [{criterion:"ok",pass:true,evidence:"proof"}], controller.signal);
    controller.abort();
    finish([{pass:true,evidence:"late pass"}]);
    await expect(pending).rejects.toThrow(/cancelled/);
    expect(signalSeen?.aborted).toBe(true);
    const afterCancel = cancelling.getState("a", "run");
    expect(planFile.parsePlan(afterCancel.plan!).status).toBe("approved");
    expect(afterCancel.planCompletion).toBeUndefined();
    const failing = registerWorkflows(api, {verifySnapshot:()=>true, verifyDecision:()=>true, now:()=>1000, runChecks:async()=>[{pass:false,evidence:"bad"}]});
    const f = state(); f.mode = "solo";
    f.plan = planFile.renderPlan({goal:"g",context:"c",approach:"a",tasks:["t"],risks:"r",acceptance:["ok"],checks:[{kind:"contains",file:"x",text:"y"}]}, new Date().toISOString());
    failing.bind(f);
    failing.decide({id:"approve",session:"a",object:"run",generation:0,digest:failing.decisionDigest("a","run"),action:"approve_run"});
    failing.tick("a", "run", 1);
    const failed = await failing.accept("a", "run", [{criterion:"ok",pass:true,evidence:"proof"}]);
    expect(failed.failures).toContain("frozen checks failed or missing evidence");
    expect(planFile.parsePlan(failing.getState("a", "run").plan!).status).toBe("approved");
    expect(failing.getState("a", "run").planCompletion).toBeUndefined();
  });
});
