import { expect, it, vi } from "vitest";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalClaimPath } from "../src/forge/ledger.js";
import { dynamicRuntime } from "../src/forge/workflows/dynamic/runtime.js";
import { DynamicStore } from "../src/forge/workflows/dynamic/store.js";
import { createHash } from "node:crypto";
import { fixture, launchFixture, proposal, sessionBasis, trustedEvent } from "./workflow-admission-fixture.js";
import { goalDigest, type WorkflowState } from "../src/forge/workflows/index.js";
import { projectWorkflowWidget } from "../src/forge/workflows/workflow-widget.js";
import { renderGoalDashboard } from "../src/forge/workflows/goal-dashboard.js";
import { renderPlan } from "../src/forge/workflows/plan-file.js";
import { saveProjectWorkflowFile } from "../src/forge/workflows/project-workflow-files.js";
import { showWorkflowStatus, projectWorkflowStatus } from "../src/ui/workflow-status.js";
import { showWorkflowProject } from "../src/ui/workflow-project.js";

function goal(session = "B", turnsUsed = 1): WorkflowState {
  const state: WorkflowState = { session, object:"same", mode:"solo", generation:1, paused:false, stopped:false, consumed:[],
    goal:{ description:"same title", startedAt:1000, checks:[{kind:"contains",file:"out",text:"ok"}], elapsedMinutes:2, maxMinutes:30, turnsUsed,maxTurns:60,noProgress:0 } };
  state.goal!.authorization = goalDigest(state.goal!);
  return state;
}
const api = (items: unknown[] = [], templates: unknown[] = []) => ({ getDynamicHost:()=>undefined,
  getLaunchService:()=>({listProject:()=>({items})}), projectFileAction:()=>templates });
function rpc(cwd:string, select:Function = async()=>undefined) {
  const frames:string[][]=[];
  const ctx = { cwd, mode:"rpc", hasUI:true, isProjectTrusted:()=>true, sessionManager:{getSessionId:()=>"B"},
    ui:{ select, setWidget:(_:string, lines:string[])=>{if(lines)frames.push(lines);}, notify:vi.fn() } };
  return {ctx,frames};
}
it("isolates same-title goals and empty sessions",()=>{
  const states=[goal("A",27),goal()];
  const b=projectWorkflowStatus("goal","B",states), empty=projectWorkflowStatus("goal","C",states);
  console.log("session",b.rows.map(x=>x.summary),empty.counts);
  expect(empty.rows).toHaveLength(0);
  expect(b.rows).toHaveLength(1);
  expect(b.rows[0].summary).toContain("1/60");
  expect(JSON.stringify(b)).not.toContain("27/60");
  expect(projectWorkflowWidget(states,"B",2000,"en").lines.join(" ")).not.toContain("27/60");
});
it("does not count confirmed stop narration as a wait",()=>{
  const state = {...goal(),mode:"crew" as const,stopped:true};
  const view = projectWorkflowStatus("crew","B",[state],[],{inspect:()=>({reasons:["stopped"],progress:{accepted:0,total:1},stop:"stopped"})} as any);
  console.log("stopped",view.counts);
  expect(view.counts.waiting).toBe(0);
});
it("retains externally edited same-revision mirror",async()=>{
  const {directory}=fixture();
  saveProjectWorkflowFile(directory,{v:1,kind:"crew",id:"crew",title:"External",revision:2,definition:{objective:"External",tasks:[]},progress:["edited"]},{get:()=>undefined,put:()=>{}});
  const {ctx,frames}=rpc(directory);
  await showWorkflowProject(ctx as any,"crew",api([{definitionId:"crew",revision:2,value:{protocolVersion:1,proposal:{mode:"crew",objective:"Store",tasks:[]}}}]) as any,()=>true);
  console.log("sources",frames[0]?.slice(2));
  expect(frames.flat().join(" ")).toContain("External");
  expect(frames.flat().join(" ")).toContain("Store");
});
it("decodes each file once per refresh",async()=>{
  const f=attached(), {directory}=f;
  const total=Number(process.env.VIEW_COUNT??500), count=total/5;

  for(let i=0;i<total;i++) {
    const template=i<count, {revision,definition}=templateSample("probe-item-"+i);
    const folder=join(directory,".pi/forge",template?"templates":"dynamic/"+i);
    mkdirSync(folder,{recursive:true});
    const title="probe-item-"+i;

    writeFileSync(join(folder,template?revision+".json":"workflow.json"),"  "+JSON.stringify({v:1,kind:template?"template":"dynamic",revision,id:revision,title,definition}));
  }
  const {ctx,frames}=rpc(directory);
  let parses=0;
  f.handlers.get("session_start")!({},ctx);
  const original=JSON.parse, spy=vi.spyOn(JSON,"parse").mockImplementation((text,reviver)=>{
    if(text.startsWith("  {") && text.includes("probe-item-")) parses++;
    return original(text,reviver);
  });
  const before=performance.now();
  try { await showWorkflowProject(ctx as any,"dynamic",f.workflows,()=>true); } finally { spy.mockRestore(); }
  console.log({total,count,parses,ms:Math.round(performance.now()-before),lines:frames[0]?.length});
  expect(parses).toBe(total);
  expect(frames[0].length).toBeLessThanOrEqual(26);
},120000);

function attached() {
  const f=fixture({session:"B"}), runId="canonical-B";
  f.ledger.createRun({runId,project:canonicalClaimPath(f.directory),parentSession:f.session});
  const ownerGeneration=f.ledger.acquireControl(runId,"owner-B");
  f.workflows.attach(f.ledger,runId,ownerGeneration,f.session);
  return {...f,runId,ownerGeneration};
}
const plan = () => renderPlan({goal:"same title",context:"context",approach:"test",tasks:["one"],risks:"none",acceptance:["ok"]},"2026-12-27");
it("uses project-only ledger metadata for same-name attached and standalone goals without disclosing session authority",async()=>{
  const f=attached();
  f.ledger.createRun({runId:"prior",project:canonicalClaimPath(f.directory),parentSession:"private-A-session"});
  const gen=f.ledger.acquireControl("prior","prior-owner");
  f.ledger.workflowBind("prior",gen,"private-A-session","same",JSON.stringify({...goal("private-A-session",27),plan:plan(),consumed:["private-action"]}));
  f.ledger.workflowBind(f.runId,f.ownerGeneration,"B","same",JSON.stringify(goal()));
  let n=0;
  const {ctx,frames}=rpc(f.directory,async(_:string,options:string[])=>++n===1?options.find(x=>x.includes("attached")):undefined);
  f.handlers.get("session_start")!({},ctx);
  expect(f.workflows.trustedCheckRoot()).toBeTruthy();
  await showWorkflowProject(ctx as any,"goal",f.workflows,()=>true);
  const text=frames.flat().join(" ");
  expect(text).toContain("27/60");expect(text).toContain("standalone");expect(text).toContain("current status unverified");
  expect(text).not.toMatch(/private-A-session|private-action|authorization/i);
  expect(f.ledger.projectViewRecords(f.directory,"plan")).toHaveLength(1);
  expect(f.ledger.projectViewRecords(join(f.directory,"other"),"goal")).toHaveLength(0);
});
it("never offers cross-session or Plan/Goal dispatch controls, including delayed selections",async()=>{
  for(const kind of ["goal","plan"] as const) {
    const {directory}=fixture(); const control=vi.fn(), project=vi.fn();
    const all=[{...goal("A",27),plan:plan()},{...goal(),plan:plan()}];
    const options:string[][]=[];
    const {ctx,frames}=rpc(directory,async(_:string,rows:string[])=>{options.push(rows);return options.length===1?rows[0]:undefined;});
    await showWorkflowStatus(ctx as any,kind,{...api(),snapshot:()=>all} as any,{alive:()=>options.length<2,control,preview:vi.fn(),project});
    expect(options[1]).toEqual(["Project information","Back"]);
    expect(frames.flat().join(" ")).not.toContain("27/60");
    expect(control).not.toHaveBeenCalled();expect(project).not.toHaveBeenCalled();
  }
});
it("distinguishes draft, paused, exhausted, closed pending checks, failed, verified and unverified stops",()=>{
  const draft={...goal(),plan:plan()}; delete draft.goal!.authorization;
  const planView=projectWorkflowStatus("plan","B",[draft]);
  expect(planView.rows[0].summary).toMatch(/draft.*pending approval.*unapproved/);
  expect(planView.counts).toMatchObject({running:0,waiting:1});
  for(const [patch,label] of [[{supervisionPaused:true},"supervision paused"],[{turnsUsed:60},"turn budget"],[{completionRequested:true},"pending checks"],[{supervisionPaused:true,completionFailures:["bad"]},"supervision paused"],[{completed:true},"complete"]] as const){
    const state=goal(); Object.assign(state.goal!,patch);
    state.swarm={state:"closed",tasks:[],ownedChildren:[]} as any;
    const view=projectWorkflowStatus("goal","B",[state]);
    expect(view.counts.waiting).toBe(state.goal?.completed?0:1);
    expect(view.rows[0].summary).toContain(label);expect(view.rows[0].details.join(" ")).toContain("closed");
    expect(renderGoalDashboard([state])).toContain(label);
    if(!state.goal?.completed)expect(projectWorkflowWidget([state],"B",2000,"en").lines.join(" ")).toContain(label);
  }
  const pending={...goal(),stopped:true,swarm:{state:"stopped",tasks:[],ownedChildren:["flight"]} as any};
  expect(projectWorkflowStatus("goal","B",[pending]).counts.waiting).toBe(1);
});
it("reads file-only goals, distinguishes progress-only edits, isolates malformed personal and project templates",async()=>{
  const f=attached(); const {directory}=f;
  const index={get:()=>undefined,put:()=>{}};
  saveProjectWorkflowFile(directory,{v:1,kind:"goal",id:"file-only",revision:1,title:"Solo",definition:{description:"Solo"},pending:["recheck"]},index);
  const read=async(kind:"crew"|"goal"|"dynamic", registry:any,match:string)=>{
    let n=0;const {ctx,frames}=rpc(directory,async(_:string,rows:string[])=>++n===1?rows.find(x=>x.includes(match)):undefined);
    f.handlers.get("session_start")!({},ctx);
    await showWorkflowProject(ctx as any,kind,registry,()=>true);return frames.flat().join(" ");
  };
  expect(await read("goal",api(),"Solo")).toMatch(/goals.*unknown.*recheck/);
  saveProjectWorkflowFile(directory,{v:1,kind:"crew",id:"demo",revision:1,title:"demo",definition:{objective:"demo",tasks:[]},progress:["manual"]},index);
  const store=api([{definitionId:"demo",revision:1,value:{protocolVersion:1,proposal:{mode:"crew",objective:"demo",tasks:[]}}}]);
  expect(await read("crew",store,"Project file")).toMatch(/different definition or progress.*crews.*manual/);
  const {revision,definition}=templateSample("Twin");
  saveProjectWorkflowFile(directory,{v:1,kind:"template",id:revision,revision,title:"Twin",definition},index);
  mkdirSync(join(directory,"templates"));
  writeFileSync(join(directory,"templates",revision+".json"),JSON.stringify({...definition,revision}));
  writeFileSync(join(directory,"templates","b".repeat(64)+".json"),"{");
  writeFileSync(join(directory,".pi/forge/templates/bad.json"),"{");
  const text=await read("dynamic",f.workflows,"Project template");
  expect(text).toContain("Twin · Personal template");
  expect(text).toContain("Twin · Project template");
  for(const term of ["Twin","Personal template","Project template","bad.json","Unavailable source","bbbbbbbb"])expect(text).toContain(term);
});
it.each(["trust","session","cwd"])("drops delayed project selection on %s change",async field=>{
  const {directory}=fixture();const {ctx,frames}=rpc(directory,async(_:string,rows:string[])=>{
    if(field==="trust")ctx.isProjectTrusted=()=>false;
    if(field==="session")ctx.sessionManager.getSessionId=()=>"A";
    if(field==="cwd")ctx.cwd=join(directory,"sub");
    return rows[0];
  });
  await showWorkflowProject(ctx as any,"crew",api([{definitionId:"demo",revision:1,value:{protocolVersion:1,proposal:{mode:"crew",objective:"demo",tasks:[]}}}]) as any,()=>true);
  expect(frames).toHaveLength(1);
});

it("TUI End, narrow detail, return and refresh retain identity; title and ID filters work",async()=>{
  const {directory}=fixture(); const all=Array.from({length:42},(_,i)=>({definitionId:`key-${i}`,revision:1,value:{protocolVersion:1,proposal:{mode:"crew",objective:`Label-${i}`,tasks:[]}}}));
  const frames:string[]=[];
  const {ctx}=rpc(directory);
  Object.assign(ctx,{mode:"tui"});
  Object.assign(ctx.ui,{custom:async(factory:Function)=>{
    const panel=factory({terminal:{rows:18},requestRender:()=>{}},{fg:(_:string,s:string)=>s},{},()=>{});
    const input=(...keys:string[])=>{for(const key of keys)panel.handleInput(key);frames.push(panel.render(48).join(" "));};
    input(String.fromCharCode(27)+"[F");input(String.fromCharCode(13));input("q");
    all.unshift({...all[0],definitionId:"new"});input("r");input("/","key-41",String.fromCharCode(13));input("/","Label-19",String.fromCharCode(13));
  }});
  await showWorkflowProject(ctx as any,"crew",api(all) as any,()=>true);
  expect(frames[0]).toContain("> Label-41");expect(frames[1]).toContain("Revision");
  for(const index of [2,3,4])expect(frames[index]).toContain("> Label-41");
  expect(frames[4]).toContain("1/1");expect(frames[5]).toContain("> Label-19");
});
it("RPC moves between pages and filters without rereading the directory",async()=>{
  const {directory}=fixture();const registry=api(Array.from({length:22},(_,i)=>({definitionId:`id-${i}`,revision:1,value:{protocolVersion:1,proposal:{mode:"crew",objective:`Label-${i}`,tasks:[]}}})));
  const service=registry.getLaunchService();const spy=vi.spyOn(service,"listProject");registry.getLaunchService=()=>service;
  const pages:string[][]=[];
  const {ctx}=rpc(directory,async(_:string,opts:string[])=>{pages.push(opts);return ["Next page",opts.find(x=>x.includes("id-21")),"Back","Filter title / ID",undefined][pages.length-1];});
  Object.assign(ctx.ui,{input:async()=>"id-11"});
  await showWorkflowProject(ctx as any,"crew",registry as any,()=>true);
  expect(pages[1]).toContain("Previous page");expect(pages[2]).toEqual(["Back"]);expect(pages[3]).toEqual(pages[1]);
  expect(pages[4].join(" ")).toContain("Label-11");expect(spy).toHaveBeenCalledTimes(1);
});

const actions=()=>({alive:()=>true,control:vi.fn(),preview:vi.fn(),project:vi.fn()});
it.each(["selection","refresh"])("D1 drops late RPC %s on persistent revocation with cached trust",async trigger=>{
  vi.useFakeTimers();
  try {
    const {directory}=fixture();let revoked=false;let reads=0;const titles:string[]=[];
    const agentDir = join(directory, "agent");
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
    const {ctx,frames}=rpc(directory,async(title:string,opts:string[])=>{
      titles.push(title);if(revoked)return;
      revoked=true;
      new ProjectTrustStore(agentDir).set(directory, false);
      if(trigger==="refresh")await vi.advanceTimersByTimeAsync(1100);
      return opts[0];
    });
    const registry={...api(),snapshot:()=>{if(revoked)reads++;return [goal()];}};
    await showWorkflowStatus(ctx as any,"goal",registry as any,actions());
    expect(ctx.isProjectTrusted()).toBe(true);expect({reads,frames:frames.length,titles:titles.length}).toEqual({reads:0,frames:1,titles:1});
  }finally{vi.useRealTimers();vi.unstubAllEnvs();}
});
it.each(["crew","swarm","dynamic"] as const)("D2 actual file derive exposes %s draft only, no control",async kind=>{
  const f=attached();let n=0;const options:string[][]=[];
  const {ctx}=rpc(f.directory,async(_:string,rows:string[])=>{options.push(rows);return ++n===1?rows[0]:undefined;});
  f.handlers.get("session_start")!({},ctx);
  saveProjectWorkflowFile(f.directory,{v:1,kind,title:"Review",id:"old",revision:1,definition:{objective:"Review",tasks:[]}}, {get:()=>undefined,put:()=>{}});
  f.workflows.projectFileAction("B",`derive ${kind} old derived`);
  const view=projectWorkflowStatus(kind,"B",f.workflows.snapshot("B"));
  expect(view.rows).toHaveLength(1);expect(view.rows[0].summary).toMatch(/draft.*rebind/i);expect(view.rows[0].details.join(" ")).toContain("execution decision");
  expect(view.counts).toMatchObject({waiting:1,running:0});
  await showWorkflowStatus(ctx as any,kind,f.workflows,actions());
  expect(options[1]).toEqual(["Project information","Back"]);
});
it.each(["invalid or failed result","seconds","controller inactive"])("D3 does not infer a live Dynamic from %s",reason=>{
  const state={...goal(),goal:undefined,rootId:"r",mode:"swarm",executionAuthorization:{decisionId:"d"},composite:{record:{sessionId:"B",objectId:"same",rootId:"r",proposal:{adapterId:"dynamic.fixture",objective:"{}"}}}} as any;
  const f=attached();
  const service={inspect:()=>({sessionId:"B",objectId:"same",rootId:"r"})} as any;
  const runtime=dynamicRuntime({} as any,f.workflows,service,()=>({session:"B",ledger:f.ledger,runId:f.runId,generation:f.ownerGeneration,ctx:{cwd:f.directory}} as any));
  const snapshot={engine:{instances:{one:{state:"failed"}}},artifacts:[],control:{frozen:reason==="seconds"},
    budget:{blocked:reason==="seconds"?reason:undefined},error:reason==="invalid or failed result"?reason:undefined};
  const spy=vi.spyOn(DynamicStore.prototype,"read").mockReturnValue({state:snapshot} as any);
  const host={progress:runtime.progress,details:vi.fn()};
  let view;
  try {
    view=projectWorkflowStatus("dynamic","B",[state],[],service,host as any);
    expect(spy).toHaveBeenCalledTimes(1);
    const lines=projectWorkflowWidget([{...state,dynamic:runtime.progress("B","r")}],"B",2000,"en").lines;
    expect(lines.join(" ")).toContain(reason==="seconds"?"time budget exhausted":reason);
  } finally { spy.mockRestore();runtime.dispose(); }
  expect(view.counts).toMatchObject({running:0,waiting:1});expect(view.rows[0].summary).toContain(reason);expect(view.rows[0].details.join(" ")).toContain(reason);expect(host.details).not.toHaveBeenCalled();
});
it.each(["crew","swarm"] as const)("D4 real %s launch mirror agrees until its progress is erased",async mode=>{
  const f=attached(), project=canonicalClaimPath(f.directory);f.ledger.attachFiles(f.runId,()=>project);
  f.workflows.configureRoleResolver("B",role=>`fixture:${role}`);
  const service=launchFixture({...f,directory:project},{admission(request){
    const state=f.workflows.getState("B",request.objectId), next=structuredClone(state), task=next.swarm!.tasks[0];
    next.generation++;task.state="reserved";task.attempts.push({number:1,callId:"test-id",status:"reserved",agent:"fixture-reader"});
    f.ledger.admit(f.runId,f.ownerGeneration,{...request,taskId:JSON.stringify([request.objectId,task.id]),workflowTaskId:task.id,
      taskDefinition:"fixture",attemptId:"test-id",attempt:1,role:"fixture-reader",roleDigest:"fixture",expectedWorkflowState:JSON.stringify(state),
      nextWorkflowState:JSON.stringify(next),claims:[],definitionDigest:"fixture",requestId:"test-id"});
    return {admitted:1,blocked:[]};
  }});
  const def=proposal({mode,tasks:[{...proposal().tasks[0],...(mode==="crew"?{wave:1}:{})}]});
  service.saveProjectDefinition(project,"example",undefined,sessionBasis("B"),def);
  const prep=service.prepare({session:"B",objectId:"run",targetId:"example",basis:sessionBasis("B"),proposal:def,definitionRevision:1});
  if(prep.status!=="prepared")throw Error(JSON.stringify(prep));
  const result=service.decide(prep.prepared.ref,"start",trustedEvent(prep.prepared));
  expect(result.status,JSON.stringify(result)).toBe("started");
  const original=f.workflows.getState("B","run");expect(original.definitionSource,JSON.stringify(result)).toBeTruthy();
  const read=async()=>{const {ctx,frames}=rpc(f.directory);f.handlers.get("session_start")!({},ctx);await showWorkflowProject(ctx as any,mode,f.workflows,()=>true);return frames.flat().join(" ");};
  expect(f.ledger.listProjectWorkflowFiles(project).find(x=>x.item?.kind===mode)!.item!.pending).toEqual(["task-1"]);
  expect(await read()).toContain("same content");
  const mirror = f.ledger.listProjectWorkflowFiles(project).find(x=>x.item?.kind===mode)!;
  expect(mirror.item?.notes?.results).toContain("task-1: reserved");
  const agrees = () => f.workflows.projectOriginals("B", {path:mirror.path,status:"all"}).items[0]?.records?.[0]?.equal;
  expect(agrees()).toBe(true);
  const next=structuredClone(original);next.swarm!.tasks[0].state="accepted";
  f.ledger.workflowReplace(f.runId,f.ownerGeneration,"B","run",JSON.stringify(original),JSON.stringify(next));
  const file=f.ledger.listProjectWorkflowFiles(project).find(x=>x.item?.kind===mode)!;
  expect(file.item!.progress).toEqual(["task-1"]);
  expect(await read()).toContain("same content");
  const {readFileSync}=await import("node:fs");const path=join(project,file.path);
  const intact = readFileSync(path,"utf8");
  writeFileSync(path,intact.replaceAll("task-1: accepted", "task-1: stale"));
  expect(agrees()).toBe(false);
  expect(await read()).toContain("different definition or progress");
  writeFileSync(path,intact.replace(/^- task-1$/m,"- 无"));
  expect(f.ledger.listProjectWorkflowFiles(project).find(x=>x.item?.kind===mode)!.item!.progress).toEqual([]);
  expect(await read()).toContain("different definition or progress");
});
function templateSample(name:string){
  const definition={v:1,name,program:{v:1,limits:{steps:2,parallel:1,attempts:2,seconds:60},body:[{id:"inspect",op:"stage",group:"inspect",mode:"solo",args:{}}],final:["verify"]},parameters:{}};
  return {definition,revision:createHash("sha256").update(JSON.stringify(definition)).digest("hex")};
}
it("D5 flags changed semantic and missing template fields in both scopes",async()=>{
  const f=attached(),{ctx,frames}=rpc(f.directory);f.handlers.get("session_start")!({},ctx);
  mkdirSync(join(f.directory,"templates"));
  for(const name of ["no-program","no-parameters","changed"]){
    const {definition,revision}=templateSample(name);
    const broken:any={...definition};if(name==="changed")broken.program={...broken.program,final:["different"]};else delete broken[name.slice(3)];
    saveProjectWorkflowFile(f.directory,{v:1,kind:"template",id:revision,revision,title:name,definition:broken},{get:()=>undefined,put:()=>{}});
    writeFileSync(join(f.directory,"templates",revision+".json"),JSON.stringify({...broken,revision}));
  }
  await showWorkflowProject(ctx as any,"dynamic",f.workflows,()=>true);
  expect(frames[0].filter(line=>line.includes("Unavailable source"))).toHaveLength(6);
});
it.each(["actions","project"])("D6 restores selected object after %s",async action=>{
  const {directory}=fixture();const {ctx}=rpc(directory,async()=>"Back");ctx.mode="tui";
  const views:string[]=[];
  Object.assign(ctx.ui,{custom:async(factory:Function)=>{
    let result;const panel=factory({terminal:{rows:12},requestRender:()=>{}},{fg:(_:string,x:string)=>x},{},(x:any)=>result=x);
    views.push(panel.render(70).join(" "));
    if(views.length===1){for(let i=0;i<15;i++)panel.handleInput("j");if(action==="project")panel.handleInput("p");else{panel.handleInput(String.fromCharCode(13));panel.handleInput(String.fromCharCode(13));}}
    else panel.handleInput("q");return result;
  }});
  await showWorkflowStatus(ctx as any,"goal",{...api(),snapshot:()=>Array.from({length:16},(_,i)=>({...goal(),object:`item-${10+i}`}))} as any,actions());
  expect(views[1]).toContain("> same title · item-25");
});
