import { DynamicStore } from '../src/forge/workflows/dynamic/store.js';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, vi, it, expect } from 'vitest';
import { readFileSync, writeFileSync, unlinkSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { canonicalClaimPath, ForgeLedger } from '../src/forge/ledger.js';
import { fixture, launchFixture, proposal, sessionBasis, trustedEvent } from './workflow-admission-fixture.js';
import { fixture as dynamic } from './dynamic-store-fixture.js';
import { portableWorkflowState } from '../src/forge/workflows/project-workflow-files.js';

import { registerWorkflowCommands } from '../src/forge/workflows/commands.js';
import { workflowEntryActions } from '../src/forge/workflows/entry-actions.js';
vi.mock('../src/current-trust.js',()=>({currentTrust:()=>true}));
afterEach(()=>vi.unstubAllEnvs());

function pair() {
  const f = fixture({session:'B'}), project = canonicalClaimPath(f.directory), db = f.ledger;
  db.createRun({ runId:'A', parentSession:'A', project:f.directory });
  const a = db.acquireControl('A','owner-a');
  const attach = (run = f.runId) => db.attachFiles(run, () => project);
  attach();
  const service = launchFixture(f, { admission(request) {
    const state = f.workflows.getState(f.session, request.objectId), next = structuredClone(state);
    next.generation++;
    const task = next.swarm!.tasks[0]!;
    const attemptId='attempt-'+task.id;
    task.state = 'reserved'; task.attempts.push({number:1,callId:attemptId,status:'reserved',agent:'fixture-reader'});
    db.admit(f.runId, f.ownerGeneration, { ...request, taskId:JSON.stringify([request.objectId,task.id]), workflowTaskId:task.id,
      taskDefinition:'fixture',attemptId,attempt:1,role:'fixture-reader',roleDigest:'fixture',expectedWorkflowState:JSON.stringify(state),
      nextWorkflowState:JSON.stringify(next),claims:[],definitionDigest:'fixture',requestId:attemptId });
    return {admitted:1,blocked:[]};
  }});
  const owner = launchFixture({...f, session:'A',runId:'A',ownerGeneration:a});
  f.workflows.configureLaunch(service);
  const list = () => db.listProjectWorkflowFiles(project);
  const read = (path:string) => readFileSync(join(project,path));
  const save = (mode:'crew'|'swarm', description='A', version?:number) => {
    const def = proposal({mode,tasks:[{...proposal().tasks[0]!,description,...(mode==='crew'?{wave:1}:{})}]});
    attach('A'); owner.saveProjectDefinition(f.directory,'sample',version,sessionBasis('A'),def); attach();
    return def;
  };
  function start(def:ReturnType<typeof proposal>, definitionRevision?: number) {
    const p = service.prepare({session:'B',objectId:'job',targetId:'sample',basis:sessionBasis('B'),proposal:def, definitionRevision});
    if (p.status!=='prepared') throw Error(JSON.stringify(p));
    const outcome = service.decide(p.prepared.ref,'start',trustedEvent(p.prepared));
    expect(outcome,JSON.stringify(outcome)).toMatchObject({status:'started'});
    const state = f.workflows.getState('B','job');
    state.swarm!.tasks[0]!.state = 'accepted';
    db.workflowReplace(f.runId,f.ownerGeneration,'B','job',JSON.stringify(f.workflows.getState('B','job')),JSON.stringify(state));
    return state;
  }
  return { ...f,db,project,a,attach,owner,list,read,save,start,service };
}
function inventory(h:ReturnType<typeof pair>) {
  return h.list().map(({path,item})=>({path,id:item?.id,revision:item?.revision,bytes:h.read(path).length,sha256:createHash('sha256').update(h.read(path)).digest('hex')}));
}
it('goal approval, reopen and completion retain the original path',()=>{
  const h=pair(), draft={session:'B',object:'goal',goal:{description:'same'}}, approved={...draft,goal:{...draft.goal,id:'approved'}};
  h.db.workflowBind(h.runId,h.ownerGeneration,'B','goal',JSON.stringify(draft));
  const before=inventory(h);
  h.db.workflowReplace(h.runId,h.ownerGeneration,'B','goal',JSON.stringify(draft),JSON.stringify(approved));
  expect(h.list()).toHaveLength(1);
  expect(h.list()[0]!.path).toBe(before[0]!.path);
  const reopened=new ForgeLedger(join(h.project,'ledger.sqlite'));
  try {
    reopened.attachFiles(h.runId,()=>h.project);
    h.db.releaseControl(h.runId,'fixture-owner',h.ownerGeneration);
    const generation=reopened.acquireControl(h.runId,'new-owner');
    let current = JSON.stringify(approved);
    for (const fields of [{supervisionPaused:true},{supervisionPaused:false},{completed:true},{completed:true}]) {
      const next=JSON.stringify({...approved,goal:{...approved.goal,...fields}});
      reopened.workflowReplace(h.runId,generation,'B','goal',current,next);
      current=next;
      expect(h.list().map(x=>x.path)).toEqual([before[0]!.path]);
    }
    expect(h.list()[0]!.item?.progress).toContain('目标已核实完成');
    const completed=inventory(h)[0];
    reopened.workflowReplace(h.runId,generation,'B','goal',current,JSON.stringify({...draft,goal:{...draft.goal,id:'new'}}));
    h.attach('A'); h.db.workflowBind('A',h.a,'A','goal',JSON.stringify({...draft,session:'A'}));
    expect(h.list()).toHaveLength(3);
    expect(inventory(h)).toContainEqual(completed);
  } finally { reopened.close(); }
});
it.each(['crew','swarm'] as const)('%s independent execution does not mutate or reference a namesake',mode=>{
  const h=pair(), def=h.save(mode), before=inventory(h);
  def.tasks[0]!.description='different task';
  h.start(def);
  const row=h.db.listProjectDefinitions(h.project).items[0] as any;
  expect(inventory(h)).toContainEqual(before[0]);
  expect(row.lastExecution).toBeUndefined();
  expect(row.occupancy).toMatchObject({state:'active',session:'B'});
  const remove=()=>h.db.removeProjectDefinition('A',h.a,'A',h.project,'sample',1);
  expect(remove).toThrow(/active/);
  const root=h.workflows.getState('B','job').rootId!;
  expect(h.service.releaseProjectDefinition(h.directory,'sample','B',root,'released')).toBe(true);
  remove();
  expect(inventory(h)).toContainEqual(before[0]);
});
it('removed and recreated definitions have separate paths',()=>{
  const h=pair(); h.save('swarm'); const before=inventory(h);
  h.db.removeProjectDefinition('A',h.a,'A',h.project,'sample',1);
  h.service.saveProjectDefinition(h.directory,'sample',undefined,sessionBasis('B'),proposal({mode:'swarm'}));
  expect(h.list()).toHaveLength(2);
  const v2=h.list().find(x=>x.item?.revision===2)!;
  expect(v2.item!.id).not.toBe('sample');
  expect(()=>h.db.removeProjectDefinition('A',h.a,'A',h.project,'sample',1)).toThrow(/stale/);
  h.save('swarm','revised',2);
  expect(h.list().find(x=>x.item?.revision===3)?.path).toEqual(v2.path);
  const reopened=new ForgeLedger(join(h.project,'ledger.sqlite'));
  try {
    reopened.attachFiles(h.runId,()=>h.project);
    expect(reopened.exportProjectDefinitions(h.project,true).exported).toEqual([]);
    const file=join(h.project,v2.path);
    const original=h.read(v2.path);
    writeFileSync(file,'external');
    h.save('swarm','changed',3);
    expect(h.db.fileReceipts()[0]?.error).toMatch(/externally/);
    expect(h.read(v2.path).toString()).toBe('external');
    unlinkSync(file);
    h.save('swarm','after deletion',4);
    expect(h.db.fileReceipts()[0]?.error).toMatch(/deleted/);
    writeFileSync(file,original);
    const empty=new ForgeLedger(join(h.project,'empty.sqlite'));
    try {
      empty.attachFiles('new',()=>h.project);
      const x=h.list().find(x=>x.path===v2.path)!.item!;
      expect(empty.saveWorkflowFiles(h.project,[{...x,revision:5}])[0]?.error).toMatch(/unindexed|edited/);
      expect(h.read(v2.path)).toEqual(original);
    } finally { empty.close(); }
  } finally { reopened.close(); }
  expect(inventory(h)).toContainEqual(before[0]);
});

it.each(['crew','swarm'] as const)('%s explicit rebinding pins the saved revision independently of B’s basis',mode=>{
  const h=pair(), def=h.save(mode);
  const original=h.list()[0]!;
  const state=h.start(def,1), ref=state.definitionSource!;
  expect(ref).toMatchObject({project:h.project,definitionId:'sample',revision:1,fileId:'sample'});
  expect(ref.digest).not.toBe(ref.bindingDigest);
  expect(h.list().find(x=>x.path===original.path)?.item?.progress).toEqual(['task-1']);
  expect(h.db.listProjectDefinitions(h.project).items[0]).toMatchObject({lastExecution:{session:'B',accepted:1,total:1,lastStatus:'accepted'}});
  h.save(mode,'revised',1);
  const changed=h.read(original.path);
  h.db.workflowReplace(h.runId,h.ownerGeneration,'B','job',JSON.stringify(state),JSON.stringify({...state,paused:true}));
  expect(h.read(original.path)).toEqual(changed);
  expect(h.db.listProjectDefinitions(h.project).items[0]).not.toHaveProperty('lastExecution');
  expect(h.service.releaseProjectDefinition(h.directory,'sample','B',state.rootId!,'released')).toBe(true);
  expect(()=>h.db.removeProjectDefinition('A',h.a,'A',h.project,'sample',2)).toThrow(/referenced/);
  for (const definitionRevision of [1,2]) expect(h.service.prepare({session:'B',objectId:'later',targetId:'sample',basis:sessionBasis('B'),proposal:def,definitionRevision}).status).toBe('blocked');
});
it('legacy placeholder and supervised files remain separate; an unverified target is not a known reference',()=>{
  const h=pair(), draft={session:'B',object:'goal',goal:{description:'same'}};
  const items=[draft,{...draft,goal:{...draft.goal,id:'official'}}].flatMap(state=>portableWorkflowState(state,'legacy'));
  h.db.saveWorkflowFiles(h.project,items);
  const old=inventory(h);
  h.db.workflowBind(h.runId,h.ownerGeneration,'B','goal',JSON.stringify(draft));
  h.save('crew');
  h.db.workflowBind(h.runId,h.ownerGeneration,'B','legacy',JSON.stringify({object:'legacy',session:'B',targetId:'sample'}));
  expect(h.db.listProjectDefinitions(h.project).items[0]).toMatchObject({lastExecution:{source:'unknown'}});
  expect(()=>h.db.removeProjectDefinition('A',h.a,'A',h.project,'sample',1)).toThrow(/unknown/);
  expect(inventory(h)).toEqual(expect.arrayContaining(old));
});
it.each(['templates','dynamic','summary'])('local %s failure is individually recoverable with no rewrite of successful files',blocked=>{
  const f=dynamic(); f.ledger.attachFiles('run',()=>canonicalClaimPath(f.project));
  const dir=join(f.project,'.pi','forge');mkdirSync(dir,{recursive:true});
  let blocker=join(dir,blocked);
  if(blocked==='summary') {
    const reference=dynamic().store.save('example',f.preview);
    blocker=join(f.project,reference.files[2]!.path);
    mkdirSync(join(blocker,'..'),{recursive:true});
  }
  writeFileSync(blocker,'external');
  const save=()=>f.store.save('example',f.preview);
  const saved=save();
  expect(saved.ledger).toBe('saved');
  expect(saved.files.map(x=>!!x.error)).toEqual(blocked==='templates'?[true,false,false]:blocked==='dynamic'?[false,true,true]:[false,false,true]);
  expect(readFileSync(blocker,'utf8')).toBe('external');
  const successful=saved.files.filter(x=>!x.error).map(x=>join(f.project,x.path));
  const times=()=>successful.map(path=>statSync(path).mtimeMs);
  const before=times();
  unlinkSync(blocker);
  const recovered=save();
  expect(recovered.revision).toBe(saved.revision);
  expect(recovered.files.every(x=>!x.error)).toBe(true);
  expect(save()).toEqual(recovered);
  expect(times()).toEqual(before);
  expect(f.store.templates()).toHaveLength(1);
  expect(saved.files.some(x=>x.error)).toBe(true);
  expect(f.ledger.listProjectWorkflowFiles(f.project)).toHaveLength(2);
});

it.each(['dynamic','templates'])('command and RPC preview report actual %s failure and a local retry',async blocked=>{
  const h=pair(), {preview}=dynamic();
  vi.stubEnv('PI_CODING_AGENT_DIR',h.directory);
  const dir=join(h.project,'.pi','forge');mkdirSync(dir,{recursive:true});
  const blocker=join(dir,blocked);writeFileSync(blocker,'occupied');
  const commands=new Map<string,any>();
  const ctx={mode:'rpc',hasUI:true,cwd:h.directory,sessionManager:{getSessionId:()=>h.session},ui:{notify:vi.fn(),setWidget:vi.fn(),
    select:vi.fn().mockImplementationOnce(async (_title,choices:string[])=>choices[2]),input:async()=> 'example'}};
  registerWorkflowCommands({on(){},registerTool(){},registerCommand(name:string,cmd:any){commands.set(name,cmd)}} as never,h.workflows);
  const draft={objectId:'job',targetId:'task',objective:'test',source:{kind:'session'},program:JSON.stringify(preview.program),bindings:JSON.stringify(preview.bindings)};
  const save=async()=>{
    await commands.get('dynamic').handler('template save example '+JSON.stringify(draft),ctx);
    return JSON.parse(ctx.ui.notify.mock.calls.at(-1)![0]);
  };
  const first=await save();
  expect(first.ledger).toBe('saved');
  const failed=first.files.find((x:any)=>x.error);
  expect(failed.path).toContain('/'+blocked+'/');
  const record={sessionId:h.session,ref:'ref',objectId:'job',targetId:'task',rootId:'root',digest:'a'.repeat(64),basis:sessionBasis(h.session),
    proposal:proposal({kind:'composite',adapterId:'dynamic.fixture'}),version:1 as const,createdAt:1};
  const panels=workflowEntryActions({...h.workflows,getLaunchService:()=>({getPrepared:()=>record,preparedFor:()=>record})} as never,
    {main(){},async control(){},async decide(){}});
  panels.remember(record,{preview});ctx.ui.notify.mockClear();
  await panels.showPreview(ctx as never,'ref');
  expect(ctx.ui.notify.mock.calls).toEqual([[expect.stringContaining(failed.path),'warning']]);
  for(const row of first.files) expect(ctx.ui.notify.mock.calls[0]![0]).toContain(row.path);
  expect(ctx.ui.notify.mock.calls[0]![0]).toContain('retry');
  unlinkSync(blocker);
  const again=await save();
  expect(again.files.some((x:any)=>x.error)).toBe(false);
  expect(again.result.revision).toEqual(first.result.revision);
  expect(h.workflows.dynamicStore(h.session).templates()).toHaveLength(1);
  const dynamicCommand=commands.get('dynamic');
  await dynamicCommand.handler('template view '+again.result.revision,ctx);
  expect.soft(JSON.parse(ctx.ui.notify.mock.calls.at(-1)![0])).toEqual(again.result);
  await dynamicCommand.handler('template derive '+again.result.revision+' '+JSON.stringify(draft),ctx);
  const derived=JSON.parse(ctx.ui.notify.mock.calls.at(-1)![0]);
  expect(derived.ledger).toBe('saved');
  expect(derived.files).toHaveLength(3);
  await dynamicCommand.handler('template view '+derived.result.candidate.revision,ctx);
  expect(JSON.parse(ctx.ui.notify.mock.calls.at(-1)![0])).toEqual(derived.result.candidate);
  expect(h.workflows.dynamicStore(h.session).templates()).toHaveLength(2);
});

it.each(['0','1'])('goal commands preserve an unauthorized draft slot with auto-wake %s',async enabled=>{
  const h=pair();
  vi.stubEnv('PI_CODING_AGENT_DIR',h.directory);
  vi.stubEnv('PI_FORGE_AUTO_WAKE_ENABLED',enabled);
  h.db.createRun({runId:'goal-run',parentSession:h.session,project:h.project});
  const generation=h.db.acquireControl('goal-run','goal-owner');
  h.workflows.attach(h.db,'goal-run',generation,h.session);
  h.attach('goal-run');
  const commands=new Map<string,any>();
  const ctx={mode:'rpc',hasUI:true,cwd:h.directory,sessionManager:{getSessionId:()=>h.session},ui:{notify:vi.fn(),confirm:async()=>true}};
  registerWorkflowCommands({on(){},registerTool(){},registerCommand(name:string,cmd:any){commands.set(name,cmd)}} as never,h.workflows);
  const call=(args:string)=>commands.get('goal').handler(args,ctx);
  await call('write item '+JSON.stringify({description:'same',maxTurns:4,checks:[{kind:'contains',file:'proof.txt',text:'verified'}]}));
  const goal=()=>h.workflows.getState(h.session,'item').goal!;
  expect(goal().id).toBeUndefined();
  expect(goal().authorization).toBeUndefined();
  const before=inventory(h);
  await call('approve item');
  expect(goal().authorization).toBeTruthy();
  expect(!!goal().id).toBe(enabled==='1');
  expect(inventory(h)).toEqual(before);
  await call('pause item');
  expect(goal().supervisionPaused).toBe(true);
  if (enabled==='1') {
    await call('resume item');
    expect(goal().supervisionPaused).toBe(false);
    writeFileSync(join(h.directory,'proof.txt'),'verified');
    const complete=await h.workflows.completeGoal(h.session,'item');
    expect(complete.failures).toEqual([]);
    expect(goal().completed).toBe(true);
    expect(h.list()[0]?.item?.progress).toContain('目标已核实完成');
  }
  expect(h.list().map(x=>x.path)).toEqual(before.map(x=>x.path));
});

it.each(['crew','swarm'] as const)('D1 empty ledger cannot erase identical %s v1 progress',mode=>{
  const h=pair(), def=h.save(mode);
  h.start(def,1);
  const before=inventory(h);
  expect(h.list()[0]?.item?.progress).toEqual(['task-1']);
  const db=new ForgeLedger(join(h.directory,'empty.sqlite'));
  try {
    db.createRun({runId:'empty',project:h.directory,parentSession:'empty'});
    const ownerGeneration=db.acquireControl('empty','owner');
    db.attachFiles('empty',()=>h.project);
    const service=launchFixture({...h,ledger:db,runId:'empty',session:'empty',ownerGeneration});
    service.saveProjectDefinition(h.directory,'sample',undefined,sessionBasis('empty'),def);
    expect(inventory(h)).toEqual(before);
    expect(db.fileReceipts()[0]?.error).toMatch(/unindexed|conflict/);
  } finally {db.close();}
});

it.each(['templates','dynamic'])('D2 retrying A after %s failure and B cannot roll back B JSON or summary',blocked=>{
  const f=dynamic();f.ledger.attachFiles('run',()=>canonicalClaimPath(f.project));
  const dir=join(f.project,'.pi','forge');mkdirSync(dir,{recursive:true});
  const blocker=join(dir,blocked);writeFileSync(blocker,'busy');
  const a=f.store.save('same',f.preview);
  expect(a.files.map(x=>!!x.error)).toEqual(blocked==='templates'?[true,false,false]:[false,true,true]);
  unlinkSync(blocker);
  const next=structuredClone(f.preview);next.program.limits.seconds++;
  const b=f.store.save('same',next);
  expect(b.revision).not.toBe(a.revision);
  const bytes=()=>b.files.slice(1).map(x=>readFileSync(join(f.project,x.path),'utf8'));
  const times=()=>b.files.slice(1).map(x=>statSync(join(f.project,x.path)).mtimeMs);
  const mtime=times();
  const before=bytes();
  expect(before.every(x=>x.includes(b.revision))).toBe(true);
  f.ledger.releaseControl('run','owner',f.generation);
  const db=new ForgeLedger(f.file);
  try {
    db.attachFiles('run',()=>canonicalClaimPath(f.project));
    const store=new DynamicStore(db,'run',db.acquireControl('run','restart'),'session',f.project);
    const retry=store.save('same',f.preview);
    expect(retry.revision).toBe(a.revision);
    expect(bytes()).toEqual(before);
    expect(times()).toEqual(mtime);
    expect(retry.files.every(x=>!x.error)).toBe(true);
    expect(store.templates()).toHaveLength(2);
  } finally {db.close();}
});

it('D3 files use personal reports a blocked project template and local retry',async()=>{
  const h=pair(),f=dynamic();vi.stubEnv('PI_CODING_AGENT_DIR',h.directory);
  const saved=f.store.save('shared',f.preview);
  const dir=join(h.directory,'templates');mkdirSync(dir);
  writeFileSync(join(dir,saved.revision+'.json'),JSON.stringify(f.store.view(saved.revision)));
  const projectDir=join(h.directory,'.pi','forge');mkdirSync(projectDir,{recursive:true});
  const blocker=join(projectDir,'templates');writeFileSync(blocker,'occupied');
  const ctx={mode:'rpc',hasUI:true,cwd:h.project,sessionManager:{getSessionId:()=>h.session},ui:{notify:vi.fn()}};
  h.handlers.get('session_start')!({},ctx);
  h.db.createRun({runId:'use',parentSession:h.session,project:h.project});
  h.workflows.attach(h.db,'use',h.db.acquireControl('use','owner'),h.session);
  const commands=new Map<string,any>();
  registerWorkflowCommands({on(){},registerTool(){},registerCommand(name:string,cmd:any){commands.set(name,cmd)}} as never,h.workflows);
  const use=async()=>{
    await commands.get('workflow').handler('files use personal '+saved.revision,ctx);
    return JSON.parse(ctx.ui.notify.mock.calls.at(-1)![0]);
  };
  const result=await use();
  expect(h.workflows.dynamicStore(h.session).templates()).toHaveLength(1);
  expect(h.db.fileReceipts()[0]?.error).toMatch(/retry/);
  expect(result).toMatchObject({dispatched:false,ledger:'saved',files:[{path:expect.stringContaining('templates/'),error:expect.stringContaining('retry')}]});
  const direct=h.workflows.projectFileAction(h.session,'use personal '+saved.revision);
  expect.soft(direct).toMatchObject(result);
  unlinkSync(blocker);
  const retry=await use();
  expect(retry.files[0].error).toBeUndefined();
  expect(h.workflows.dynamicStore(h.session).templates()).toHaveLength(1);
  const broken='a'.repeat(64);
  writeFileSync(join(dir,broken+'.json'),'{');
  expect(h.workflows.projectFileAction(h.session,'templates')).toEqual(expect.arrayContaining([
    {scope:'personal',revision:broken,error:true},
    {scope:'personal',revision:saved.revision,name:'shared',parameters:{answer:'string'},required:['answer']},
    {scope:'project',revision:saved.revision,name:'shared',parameters:{answer:'string'},required:['answer']},
  ]));
});

it('D4 reusing a closed object preserves the previous exact execution summary after restart',()=>{
  const h=pair(),state=h.start(h.save('swarm'),1);
  const closed=structuredClone(state);closed.swarm!.state='closed';
  h.db.workflowReplace(h.runId,h.ownerGeneration,'B','job',JSON.stringify(state),JSON.stringify(closed));
  expect(h.service.releaseProjectDefinition(h.directory,'sample','B',state.rootId!,'released')).toBe(true);
  const before=inventory(h)[0];
  const p=h.service.prepare({session:'B',objectId:'job',targetId:'other',rootId:'another-root',basis:sessionBasis('B'),
    proposal:proposal({mode:'swarm',tasks:[{...proposal().tasks[0]!,id:'other'}]})});
  if(p.status!=='prepared')throw Error(JSON.stringify(p));
  const outcome=h.service.decide(p.prepared.ref,'start',trustedEvent(p.prepared,Date.now(),{eventId:'second'}));
  expect(outcome,JSON.stringify(outcome)).toMatchObject({status:'started'});
  expect(h.workflows.getState('B','job').targetId).toBe('other');
  const db=new ForgeLedger(join(h.project,'ledger.sqlite'));
  try {
    expect(inventory(h)).toContainEqual(before);
    expect(db.listProjectDefinitions(h.project).items[0]).toMatchObject({lastExecution:{session:'B',lastStatus:'accepted',accepted:1,total:1}});
    expect(()=>h.db.removeProjectDefinition('A',h.a,'A',h.project,'sample',1)).toThrow(/referenced/);
    h.save('swarm','new version',1);
    expect(db.listProjectDefinitions(h.project).items[0]).not.toHaveProperty('lastExecution');
  } finally {db.close();}
});

it('D5 reopens the actual legacy workflow with both goal files and no goal-file mapping',()=>{
  const h=pair(),draft={session:'B',object:'legacy',goal:{description:'same'}},approved={...draft,goal:{description:'same',id:'official'}};
  h.attach('A');
  h.db.workflowBind(h.runId,h.ownerGeneration,'B','legacy',JSON.stringify(draft));
  const id=h.db.workflowIdentity(h.runId,'B','legacy')!.workflow_id;
  const old=[draft,approved].flatMap(state=>portableWorkflowState(state,id));
  h.db.saveWorkflowFiles(h.project,old);
  const before=inventory(h);
  expect(before).toHaveLength(2);
  h.db.releaseControl(h.runId,'fixture-owner',h.ownerGeneration);
  const filename=join(h.directory,'ledger.sqlite'),raw=new DatabaseSync(filename);
  try {expect(raw.prepare('DELETE FROM meta WHERE key=?').run('goal-file:'+id).changes).toBe(1);}finally{raw.close();}
  const db=new ForgeLedger(filename);
  try {
    const gen=db.acquireControl(h.runId,'legacy-owner');db.attachFiles(h.runId,()=>h.project);
    expect(db.workflowIdentity(h.runId,'B','legacy')?.workflow_id).toBe(id);
    db.workflowReplace(h.runId,gen,'B','legacy',JSON.stringify(draft),JSON.stringify(approved));
    const done={...approved,goal:{...approved.goal,completed:true}};
    db.workflowReplace(h.runId,gen,'B','legacy',JSON.stringify(approved),JSON.stringify(done));
    expect(inventory(h)).toEqual(expect.arrayContaining(before));
    expect(h.list().filter(x=>x.item?.progress?.length)).toHaveLength(1);
  } finally {db.close();}
});
