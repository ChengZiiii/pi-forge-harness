import { DEFAULT_AGENTS } from '../src/default-agents.js';
import { isReadOnlyRoleName } from '../src/forge/pool/role-effective.js';
import { advanceEngine } from '../src/forge/workflows/dynamic/engine.js';
import { planSuccession, type RevisionFacts } from '../src/forge/workflows/dynamic/revision.js';
import { checkValue, runFrozenCheck, freezeCheck } from '../src/forge/workflows/dynamic/check.js';
import { capture, checkInput } from '../src/forge/workflows/dynamic/artifacts.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { it, expect } from 'vitest';
import { registerWorkflowCommands } from '../src/forge/workflows/commands.js';
import { readCandidate, prepareDynamic } from '../src/forge/workflows/dynamic/entry.js';
import { parseLocalFragment, parseProgram } from '../src/forge/workflows/dynamic/program.js';
import { prepareAuthoringEnvelope } from '../src/forge/workflows/dynamic/typed-adapter.js';
import { childLedger } from '../src/forge/workflows/dynamic/dispatch.js';
import { fullScopeWithPrevious, workflowScopeText } from '../src/ui/workflow-preview.js';
const json = JSON.stringify;
const blocks = (name: string) => Array.from(readFileSync(`skills/dynamic-workflow/references/${name}.md`, 'utf8').matchAll(/```json\r?\n([\s\S]*?)```/g), m => JSON.parse(m[1]));
function draft(name = 'four-modules') {
  const [program, bindings] = blocks(name);
  return { objectId:'demo', targetId:'review', objective:'Inspect', source:{kind:'session'}, program:json(program), bindings:json(bindings) };
}
function definition(deferred: boolean) {
  let found: any;
  registerWorkflowCommands({ on(){}, registerCommand(){}, registerTool(tool:any){ if(tool.name==='dynamic_prepare') found=tool; } } as never, {} as never, undefined, undefined, undefined, undefined, undefined, deferred);
  return found;
}
function scope(raw = draft(), project?: string) {
  const {input,...parsed}=readCandidate(json(raw),'s');
  let prepared: any;
  const result=prepareDynamic({ registerCompositeAdapter:()=>()=>{},prepare({proposal}:any){prepared={proposal,basis:{kind:'session',messageId:'u'}}; return {status:'prepared',prepared,warnings:[]};} } as never,
    {...parsed,...input,session:'s',basis: {kind:'session'} as never}, {isWorker:()=>false,candidate:()=>'',adapter:()=>{
      const {bindings}=parsed.preview;
      const manifest=project ? Object.keys(bindings.checks).map(ref=>freezeCheck(project,bindings,ref)) : {};
      return {initialTaskIds:[],interpreter:{manifest}} as never;
    }});
  return {prepared,warnings:result.warnings, text:workflowScopeText(prepared), ...parsed.preview};
}
it('probes registered definitions, nested inputs and dispatch projection',()=>{
  const d=draft(), p=JSON.parse(d.program), b=JSON.parse(d.bindings);
  const {text,bindings}=scope();
  const dispatch=Object.keys(bindings.modules).map(module=>childLedger('r','o',bindings.groups.inspect,bindings.modules,{module},2).tasks[0].claims[0].path);
  b.groups.inspect.tasks.job.acceptance=['report'];
  const inspect=(raw:any)=>{try{return scope(raw).bounds;}catch(e){return String(e);}};
  const evidence={direct:definition(false).description,deferred:definition(true).exposure, migration:inspect(draft('migration')),session:inspect(d),source:inspect({...d,source:{kind:'chat'}}),final:inspect({...d,program:json({...p,final:[]})}),acceptance:inspect({...d,bindings:json(b)}),dispatch,visible:dispatch.filter(path=>text.includes(path)),fixed:text.includes('delivery.md')};
  if(process.env.FORGE_DRAFT_PROBE) console.log(json(evidence));
  expect(evidence.visible).toEqual(['slow.txt','fast.txt','repair.txt','last.txt']);
  expect(evidence.fixed).toBe(true);
  expect(evidence.acceptance).toMatch(/acceptance:.*receipt/);
  expect(evidence.session).toMatchObject({attempts:14});
  expect(evidence.migration).toMatchObject({attempts:5});
});

it('publishes the same contract directly and on discovery and parses the complete session example',async()=>{
  const tool=definition(false), deferred=definition(true);
  expect(deferred.exposure).toBe('deferred');
  expect(deferred.description).toBe(tool.description);
  for(const field of ['session','file + path','openspec + changeId','plan','JSON strings','program.final','bindings.checks','receipt']) expect(tool.description).toContain(field);
  const [{draft:raw}]=blocks('session');
  const envelope=await prepareAuthoringEnvelope(raw);
  expect(readCandidate(envelope.raw,'s').preview.bounds).toMatchObject({steps:2,attempts:2});
  for(const source of [{kind:'session'},{kind:'plan'},{kind:'file',path:'brief.md'},{kind:'openspec',changeId:'demo'}]){
    expect(readCandidate(json({...JSON.parse(raw),source}),'s').input.source).toEqual(source);
  }
  for(const field of ['bindings','program']) expect(()=>readCandidate(json({...JSON.parse(raw),[field]:{}}),'s')).toThrow(`draft.${field}: expected JSON string`);
  await expect(prepareAuthoringEnvelope(json(raw))).rejects.toThrow(/draft: expected JSON object/);
  expect(()=>readCandidate(json({...draft(),source:{kind:'chat',path:'private'}}),'s')).toThrow(/draft.source.kind.*session.*plan.*file.*path.*openspec.*changeId/);
});
it('directs authors to visible role metadata instead of disposable preview candidates',()=>{
  const guide=readFileSync('skills/dynamic-workflow/SKILL.md','utf8');
  expect(guide).toMatch(/`Agent` tool description.*`subagent_type`.*canonical name/);
  expect(guide).toMatch(/no suitable name is visible.*ask for its exact ID/);
  expect(guide).toMatch(/Don't guess.*private agent directories.*probe roles with `dynamic_prepare`/);
  expect(guide).toMatch(/complete request.*same full draft.*Stop preparing at `prepared`.*multiple candidates/);
});
it('uses a canonical built-in read-only role and joins both session branches within budget',async()=>{
  const [{draft:raw},program]=blocks('session');
  const d=JSON.parse(raw), b=JSON.parse(d.bindings);
  const role=b.groups.review.tasks.job.role;
  expect(b.roles).toEqual([role]);
  expect(DEFAULT_AGENTS.has(role)).toBe(true);
  expect(isReadOnlyRoleName(role)).toBe(true);
  for(const name of ['api','docs','merge']){
    const group=structuredClone(b.groups.review);
    group.inputs=name==='merge'?{left:'string',right:'string'}:{scope:'string'};
    group.tasks.job.description=`${name}: ${group.tasks.job.description}`;
    b.groups[name]=group;
  }
  const envelope=await prepareAuthoringEnvelope(json({...d,program:json(program),bindings:json(b)}));
  const {preview}=readCandidate(envelope.raw,'s');
  expect(preview.bounds).toMatchObject({steps:6,attempts:5});
  expect(preview.program.limits.parallel).toBe(2);
  expect(preview.program.body[2]).toMatchObject({group:'merge',args:{left:'pair.left',right:'pair.right'}});
});
it('distinguishes formal final failures and trial-only empty final',()=>{
  const {program,bindings}=JSON.parse(blocks('session')[0].draft), p=JSON.parse(program);
  for(const [final,reason] of [[undefined,'missing field'],['suite','not an array'],[[],'empty final'],[['unknown'],'unknown reference'],[['suite','suite'],'budget exceeded']] as const){
    const parse=()=>parseProgram(json({...p,final}),bindings);
    expect(parse).toThrow(reason);expect(parse).toThrow(/program \$\.final.*nonempty array.*bindings.checks/);
  }
  expect(()=>parseProgram(program,json({...JSON.parse(bindings),checks:{}}))).toThrow(/final\[0\].*no fixed checks/);
  const b=json({...JSON.parse(bindings),inputs:{sample:{type:'int',value:1}},checks:{}});
  const trial=json({...p,body:[{op:'local.checkResult',id:'test',ref:'sample'}],final:[]});
  expect(parseLocalFragment(trial,b)).toMatchObject({bounds:{attempts:1,steps:1},program:{final:[]},bindings:{checks:{}}});
  expect(()=>parseProgram(trial,b)).toThrow('empty final');
  expect(()=>parseLocalFragment(program,bindings)).toThrow(/trial final.*dynamic_eval/);
});

it('rejects text, missing and unused invalid entries before registering a preparation',()=>{
  const root=mkdtempSync(join(tmpdir(),'dynamic-feedback-'));
  try {
    const d=draft(), b=JSON.parse(d.bindings);
    const prepare=()=>scope({...d,bindings:json(b)},root);
    expect(prepare).toThrow(/checks.suite.entry: missing suite.mjs/);
    writeFileSync(join(root,'suite.mjs'),'throw Error("never execute")');
    b.checks.unused={...b.checks.suite,entry:'absent.mjs'};
    expect(prepare).toThrow(/checks.unused.entry: missing absent.mjs/);
    b.checks.unused={...b.checks.suite,args:['--eval']};
    expect(prepare).toThrow(/checks.unused.args: check.inline/);
    delete b.checks.unused;
    b.groups.inspect.tasks.job.acceptance=['receipt','report'];
    expect(prepare).toThrow(/groups.inspect.tasks.job.acceptance:.*receipt.*independent/);
    b.groups.inspect.tasks.job.acceptance=['receipt'];
    b.checks.suite.artifacts=[];
    expect(prepare().warnings).toEqual([]);
  } finally {rmSync(root,{recursive:true,force:true});}
});
it('does not treat existing files, parent claims or unused groups as producers; traces runtime drift',()=>{
  const root=mkdtempSync(join(tmpdir(),'dynamic-feedback-'));
  try {
    const d=draft(), b=JSON.parse(d.bindings);
    const prepare=()=>scope({...d,bindings:json(b)});
    b.checks.suite.artifacts=['item'];b.artifacts.item='out/report';
    b.groups.report.tasks.job.resources=['out'];
    b.groups.unused=structuredClone(b.groups.report);b.groups.unused.tasks.job.resources=['out/report'];
    expect(prepare).toThrow(/no exact producer for item .*out\/report/);
    b.artifacts.item='report';writeFileSync(join(root,'report'),'existing');
    expect(prepare).toThrow(/no exact producer for item/);
    b.artifacts.item='fast.txt';
    expect(prepare().warnings.join()).toMatch(/item .*fast.txt.*unknown/);
    const current:any={project:root,definition:{preview:{bindings:b}},state:{attempts:[{id:'job',receipt:{id:'receipt'},stop:'exit'}],artifacts:[]}};
    const verify=()=>checkInput(current,'job','suite');
    expect(verify).toThrow(/item .*fast.txt.*missing producer/);
    const file=join(root,'fast.txt');writeFileSync(file,'first');
    current.state.artifacts.push(capture(current,'job','item'));expect(verify).not.toThrow();
    writeFileSync(file,'changed');expect(verify).toThrow(/item .*fast.txt.*changed/);
    rmSync(file);expect(verify).toThrow(/item .*fast.txt.*missing/);
  } finally {rmSync(root,{recursive:true,force:true});}
});

it.each(['linear','map','repeat'])('separates handoff, stale and review-only for %s',kind=>{
  const [program,bindings,,linear]=blocks('migration');
  program.body=linear;
  bindings.groups.migrate.tasks.job.output='string';
  if(kind==='repeat') {
    program.body=[{id:'loop',op:'repeat',until:'survey',max:1,body:[linear[0],linear[1]]}];
  }
  if(kind==='map') {
    bindings.inputs.list={type:{list:'bool',max:1},value:[true]};
    program.body=[{id:'loop',op:'map',over:'list',parallel:1,max:1,body:linear}];
  }
  const raw=json(program), original=parseProgram(raw,json(bindings));
  let engine=advanceEngine(original,{runId:'old',ownerEpoch:1,revision:1,instances:{}});
  engine=advanceEngine(original,engine.state,{...engine.ready[0],kind:'stage',stopped:true,accepted:true,raw:'true',evidence:'survey'});
  const failed=engine.ready[0];
  engine=advanceEngine(original,engine.state,{...failed,kind:'failed',reason:'invalid worker output'});
  const facts:RevisionFacts={original,predecessor:'old',seq:3,priorSteps:0,fills:0,engine:engine.state,failedPath:failed.path,
    permission:'read',artifacts:'inventory',checks:'suite',authorized:()=>true,verify:(_path,receipt)=>receipt==='survey',
    budget:{v:1,limitMs:program.limits.seconds*1000,elapsedMs:20,last:20,activeSince:null,maxAttempts:program.limits.attempts,charged:['survey','migrate']}};
  const before=structuredClone(facts.budget);
  bindings.groups.migrate.tasks.job.output='bool';
  const plan=(review?:string)=>planSuccession(facts,raw,json(bindings),review);
  if(kind==='linear') {
    const eligible=plan();
    if(eligible.status!=='handoff') throw Error('expected handoff');
    expect(eligible.diff).toMatchObject({reuse:{'body/survey':'survey'},remaining:{attempts:before.maxAttempts-2}});
    expect(plan(eligible.review)).toMatchObject({status:'commit',budget:before});
    facts.seq++;expect(()=>plan(eligible.review)).toThrow(/revision.stale.*review again/);
    facts.seq--;facts.authorized=()=>false;expect(()=>plan(eligible.review)).toThrow(/revision.stale/);
    const root=mkdtempSync(join(tmpdir(),'revision-feedback-'));
    try {
      const entry=join(root,bindings.checks.suite.entry);
      writeFileSync(entry,'export {};');
      facts.authorized=()=>Boolean(freezeCheck(root,original.bindings,'suite'));
      const fresh=plan();if(fresh.status!=='handoff') throw Error('expected handoff');
      rmSync(entry);
      expect(()=>plan(fresh.review)).toThrow(/revision.stale.*checks.suite.entry.*review again/);
      expect(()=>plan()).toThrow(/^\$bindings.checks.suite.entry: missing/);
    } finally {rmSync(root,{recursive:true,force:true});}
    facts.authorized=()=>true;bindings.inputs.mapping={type:'bool',value:true};
  }
  const review=plan();
  if(review.status!=='review') throw Error('expected review only');
  expect(review.nextAction).toContain(kind==='linear'?'inputs':`unsupported ${kind}`);
  expect(()=>plan(review.review)).toThrow(/revision.review: review only/);
  expect(facts.budget).toEqual(before);
});

it('matches each actual dispatch, never reserving candidate unions; compares old paths and fallback',()=>{
  const {text,bindings,prepared}=scope();
  for(const group of ['inspect','patch']) {
    const block=text.split(`g.${group}.job`)[0].split('job').at(-1)!;
    for(const [module,paths] of Object.entries(bindings.modules)) {
      const ledger=childLedger('run','child',bindings.groups[group],bindings.modules,{module},2);
      expect(ledger.tasks[0].claims).toEqual(paths.map(path=>({path,mode:'write'})));
      expect(block).toContain(`${module} → ${paths.join('; ')}`);
      expect(prepared.proposal.tasks.find((t:any)=>t.id===`g.${group}.job`).claims).toEqual([]);
    }
  }
  const b=structuredClone(bindings);b.modules.fast=['long/'.repeat(20)+'updated.txt'];
  const changed=scope({...draft(),bindings:json(b)});
  const comparison=fullScopeWithPrevious(changed.prepared,prepared);
  expect(comparison).toContain('−   fast → fast.txt');expect(comparison).toContain(`+   fast → ${b.modules.fast[0]}`);
  const fallback=scope(JSON.parse(blocks('session')[0].draft));
  expect(childLedger('r','o',fallback.bindings.groups.review,{}, {},1).tasks[0].claims).toEqual([{mode:'exclusive',path:'.'}]);
  expect(fallback.text).toMatch(/exclusive project root|独占项目根目录/);expect(fallback.text).toMatch(/do not grant|不授予/);
});

it('rejects a producer reachable only after the first dependent check',()=>{
  const d=JSON.parse(blocks('session')[0].draft), b=JSON.parse(d.bindings), p=JSON.parse(d.program);
  b.artifacts.report='out/report.txt';b.checks.suite.artifacts=['report'];
  b.groups.review.tasks.job.resources=['out/report.txt'];
  p.limits.attempts=p.limits.steps=3;
  p.body.unshift({op:'check',id:'early',ref:'suite'});
  const prepare=()=>scope({...d,program:json(p),bindings:json(b)});
  expect(prepare).toThrow(/suite.artifacts.*report .*out\/report.txt.*early/);
  p.body.reverse();expect(prepare).not.toThrow();
  const branch=p.body.reverse();
  p.limits.steps=5;
  p.body=[{id:'fork',op:'parallel',branches:{left:branch}}];
  expect(prepare).toThrow(/suite.artifacts.*report .*out\/report.txt.*early/);
  branch.reverse();expect(prepare).not.toThrow();
});
it.each(['changed','missing'])('identifies the exact artifact %s during a fixed check',async reason=>{
  const root=mkdtempSync(join(tmpdir(),'check-feedback-'));
  try {
    const b=JSON.parse(JSON.parse(blocks('session')[0].draft).bindings);
    b.artifacts={a:'stable.txt',b:'target.txt'};b.checks.suite.artifacts=['a','b'];b.checks.suite.entry='test.mjs';
    for(const path of Object.values(b.artifacts) as string[]) writeFileSync(join(root,path),'original');
    writeFileSync(join(root,'test.mjs'),`import fs from 'node:fs';fs.${reason==='missing'?"unlinkSync('target.txt')":"writeFileSync('target.txt','different')"};`);
    const fixed=freezeCheck(root,b,'suite');
    const receipt=await runFrozenCheck(fixed,b,'id',new AbortController().signal,{trustedCheckRoot:()=>root,remainingMs:()=>5000,getActiveTools:()=>['bash']});
    expect(receipt.code).toBe(0);
    expect(()=>checkValue(fixed,b,'id',receipt,true)).toThrow(new RegExp(`artifact b .*target.txt.*${reason}`));
  }finally{rmSync(root,{recursive:true,force:true});}
});
