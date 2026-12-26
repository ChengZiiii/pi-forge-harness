// Real Pi, isolated scripted model, public commands and read-only ledger observations.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { defaultPi, spawnPiRpc, until } from './rpc-harness.mjs';
import { createIsolatedEnv, assertLoopbackOnly, assertZeroRealTokens } from './hardened-env.mjs';
import { checkExecutedSdk, checkVersions } from './version-check.mjs';

const root = mkdtempSync(path.join(import.meta.dirname, '.identity-'));
const work = path.join(root, 'work'), coverage = path.join(root, 'coverage');
const extension = path.resolve(import.meta.dirname, '../../dist/index.js');
mkdirSync(work);
const json = JSON.stringify;
const file = name => path.join(work, name);
const project = file('.pi/forge');
const description = id => `IDENTITY_JOB_${id} write ${id}.txt containing ${id} and return true`;
const groups = {};
const stages = ['inspect','review'].map((id,i) => {
  const mode = i ? 'crew' : 'swarm';
  const task = (name,second) => ({ role:'fixture-reader', description:description(name), dependencies:second ? ['first'] : [],
    acceptance:['receipt'], resources:[`${name}.txt`], output:'bool', attempts:1, ...(i ? {wave:second ? 2 : 1} : {}) });
  groups[id] = { mode, inputs:{}, result:'last', tasks:{first:task(id),last:task(`${id}next`,true)} };
  return { id, op:'stage', mode, group:id, args:{} };
});
const draft = { source:{kind:'file',path:'brief.md'}, objectId:'mixed',targetId:'markers',objective:'Verify isolated markers',
  program:json({v:1, limits:{steps:16,attempts:5,parallel:1,seconds:600},body:[stages[0],{id:'permission',op:'ask',ref:'proceed'},stages[1]],final:['suite']}),
  bindings:json({roles:['fixture-reader'], inputs:{}, modules:{}, groups, questions:{proceed:{prompt:'Continue?',answer:'bool'}},
    artifacts:{audit:'reviewnext.txt'},checks:{suite:{entry:'suite.mjs',args:[],cwd:'.',timeout:10,artifacts:['audit']}}}) };
writeFileSync(file('brief.md'),'Check all markers.');
writeFileSync(file('suite.mjs'),`import {readFileSync} from 'node:fs';for(const id of ['inspect','inspectnext','review','reviewnext'])if(readFileSync(id+'.txt','utf8')!==id)throw Error(id);`);
let proc, expected, failure, seq=0, prepared;
const jobs=[], usage=[], approvals=[];
const server=createServer(async(req,res)=>{
  try {
    let body=''; for await(const c of req) body+=c;
    const {messages,tools=[],model}=JSON.parse(body), names=tools.map(t=>t.function.name);
    const text=json(messages), last=messages.at(-1), id=`reply${++seq}`;
    const delta={role:'assistant'};
    const call=(name,args)=>{
      assert(names.includes(name),json(names));
      delta.tool_calls=[{index:0,id,type:'function',function:{name,arguments:json(args)}}];
    };
    if(names.includes('dynamic_prepare')) {
      if(last.role==='tool') {
        const result=JSON.parse(typeof last.content==='string'?last.content:last.content[0].text);
        assert.equal(result.status,'prepared',json(result)); prepared=result.prepared.ref;
        delta.content='Prepared only.';
      } else { assert.match(text,/MAIN_PRIVATE/); call('dynamic_prepare',{draft:json(draft)}); }
    } else {
      const markers=[...new Set([...text.matchAll(/IDENTITY_JOB_(\w+)/g)].map(m=>m[1]))];
      assert.equal(markers.length,1,json(markers));
      const [job]=markers;
      assert.doesNotMatch(text,/MAIN_PRIVATE/);
      assert(!names.includes('Agent'));
      if(last.role==='tool') {
        assert.equal(readFileSync(file(`${job}.txt`),'utf8'),job);
        delta.content='true';
      } else {
        assert(!jobs.includes(job)); jobs.push(job);
        call('write',{path:`${job}.txt`,content:job});
      }
    }
    res.writeHead(200,{'content-type':'text/event-stream'});
    for(const [part,finish_reason] of [[delta,null],[{},delta.tool_calls?'tool_calls':'stop']])
      res.write(`data: ${json({id,model,object:'chat.completion.chunk',created:1,choices:[{index:0,delta:part,finish_reason}]})}\n\n`);
    res.end('data: [DONE]\n\n');
  } catch(e) {failure??=e;res.writeHead(400).end('Unexpected fixture request');}
});
function rows(query){
  const db=new DatabaseSync(path.join(root,'forge','ledger.sqlite'),{readOnly:true});
  try{return db.prepare(query).all();}finally{db.close();}
}
const attempts=()=>rows('SELECT dispatch_id,run_id,accepted,stopped FROM attempts ORDER BY rowid');
const wait=(fn,label)=>until(()=>{if(failure)throw failure;return fn();},label,{timeout:45000,interval:80});
async function rpc(type,fields={}){
  const id=`identity${++seq}`; proc.send({id,type,...fields});
  const reply=await proc.waitResponse(id,{timeout:30000});assert(reply.success,reply.error);return reply.data;
}
async function cmd(message,title){
  const start=proc.records.length;expected=title;await rpc('prompt',{message});
  const note=await proc.waitRecordFrom(start,e=>e.type==='extension_ui_request'&&e.method==='notify'&&!e.message.startsWith('Todo entry conflict:'),message.slice(0,45));
  assert(!expected,note.message);return note.message;
}
async function start(kind,ref){
  assert.match(await cmd(`/workflow approve-source ${ref}`,/Approve source only/i),/source approved only/i);
  const r=JSON.parse(await cmd(`/${kind} start ${ref}`,/Start .*workflow/i));assert.equal(r.status,'started',json(r));return r.runId;
}
async function independent(mode){
  const object=`own-${mode}`, marker=`${mode}.txt`;
  const proposal={kind:'direct',mode,objective:`Verify ${mode}`,seats:1,supervision:'none',tasks:[{id:'job',description:description(mode),dependencies:[],agent:'fixture-reader',
    claims:[{path:marker,mode:'write'}],acceptance:['marker exists'],checks:[{kind:'contains',file:marker,text:mode}],...(mode==='crew'?{wave:1}:{})}]};
  const r=JSON.parse(await cmd(`/workflow prepare ${object} ${object} file ${json({source:{path:'brief.md'},proposal})}`));
  assert.equal(r.status,'prepared',json(r));await start('workflow',r.prepared.ref);
  await wait(()=>jobs.includes(mode)&&attempts().at(-1)?.accepted,`independent ${mode}`);
}
function definitions(){
  return ['crews','swarms'].flatMap(dir=>readdirSync(path.join(project,dir),{recursive:true}).filter(f=>f.endsWith('.md')).map(f=>readFileSync(path.join(project,dir,f),'utf8'))).sort();
}
try {
  server.listen(0,'127.0.0.1');await once(server,'listening');const {port}=server.address();
  const {env,agent,networkLog}=createIsolatedEnv(root,{port});env.PI_FORGE_AUTO_WAKE_ENABLED='0';
  mkdirSync(path.join(agent,'agents'));
  writeFileSync(path.join(agent,'agents','fixture-reader.md'),'---\nname: fixture-reader\ndescription: Write marker\ntools: read,write\nmodel: offline-script/script\nextensions: false\nskills: false\nprompt_mode: replace\n---\nWrite one marker and return true.\n');
  writeFileSync(path.join(agent,'settings.json'),json({defaultProjectTrust:'always',defaultProvider:'offline-script',defaultModel:'script'}));
  writeFileSync(path.join(agent,'models.json'),json({providers:{'offline-script':{baseUrl:`http://127.0.0.1:${port}/v1`,api:'openai-completions',apiKey:'fixture-only',models:[{id:'script',name:'script',reasoning:false,input:['text'],contextWindow:32768,maxTokens:512,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}}]}}}));
  const versions=checkVersions(defaultPi,env,coverage);env.NODE_V8_COVERAGE=coverage;
  function launch(session){
    writeFileSync(path.join(agent,'forgeharness.json'),json({progressiveToolDisclosure:false,allowCrewFromChat:false,allowSwarmFromChat:false,allowDynamicFromChat:!session}));
    proc=spawnPiRpc({pi:defaultPi,cwd:work,env,label:'identity',args:['--mode','rpc',...(session?['--session',session]:['--session-id','identity']), '--offline','--approve','--no-extensions','--no-mcp','--no-skills','--no-prompt-templates','--no-themes','--no-context-files','--tools','read,bash,dynamic_prepare','--provider','offline-script','--model','script','--extension',extension],onEvent(e){
      if(e.type==='message_end')usage.push(e.message);
      if(e.type!=='extension_ui_request'||e.method!=='confirm')return;
      const confirmed=!!expected?.test(e.title);approvals.push({title:e.title,confirmed});expected=undefined;proc.respond(e,{confirmed});
    }});
  }
  launch();await rpc('prompt',{message:'MAIN_PRIVATE Prepare the mixed Dynamic only.'});
  await wait(()=>proc.records.some(e=>e.type==='agent_end'),'chat preparation');assert(prepared);assert.deepEqual(attempts(),[]);
  await independent('crew');await independent('swarm');
  await wait(()=>definitions().every(d=>/forge:progress:start -->\s*## [^\n]+\s+- job/.test(d)),'independent project progress');
  const before=definitions();assert.equal(before.length,2);
  const run=await start('dynamic',prepared);
  const status=async()=>JSON.parse(await cmd(`/dynamic status ${run}`));
  const snapshot=()=>JSON.parse(rows('SELECT checkpoint FROM dynamic_roots')[0].checkpoint).snapshot.state;
  await wait(()=>{const state=snapshot();assert(!state.error,state.error);return attempts().filter(a=>a.accepted).length===4&&Object.values(state.engine.instances).some(i=>i.intent?.step?.op==="ask");},'Swarm dependency completion');
  const pending=await status();assert.equal(pending.status,'waiting');assert.equal(pending.questions.length,1);
  const original=attempts();assert.deepEqual(definitions(),before);
  const {sessionFile,sessionId}=await rpc('get_state');assert(sessionFile);assert.equal(await proc.stop(),0);
  launch(sessionFile);assert.equal((await rpc('get_state')).sessionId,sessionId);
  assert.deepEqual((await status()).questions,pending.questions);assert.deepEqual(attempts(),original);
  for(const mode of ['crew','swarm']){
    const list=await cmd(`/${mode} list`);assert(list.includes(`own-${mode}`),list);assert(!list.includes(run)&&!list.includes('markers'),list);
  }
  assert.deepEqual(JSON.parse(await cmd('/dynamic list')).map(r=>r.runId),[run]);
  await cmd(`/dynamic answer ${run} ${pending.questions[0].id} true`,/Answer Dynamic question/);
  await wait(()=>existsSync(file(`.pi/forge/reports/${run}.md`)),'Dynamic report');
  assert.equal((await status()).status,'completed');assert.deepEqual(definitions(),before);
  assert.deepEqual(jobs,['crew','swarm','inspect','inspectnext','review','reviewnext']);
  assert.equal(attempts().filter(a=>a.accepted).length,7); // 6 Workers + final check
  assert.equal(snapshot().checks.length,1);
  assert.equal(new Set(rows('SELECT child_id FROM attempts ORDER BY rowid LIMIT 6').map(a=>a.child_id)).size,6);
  assert.equal(readdirSync(path.join(project,'dynamic')).length,1);
  assert.deepEqual(readdirSync(path.join(project,'reports')),[`${run}.md`]);
  assert.equal(rows('SELECT root FROM dynamic_roots').length,1);
  assert.equal(approvals.length,7);assert(approvals.every(a=>a.confirmed));
  assert.equal(await proc.stop(),0);assertLoopbackOnly(networkLog,port);assertZeroRealTokens(usage);checkExecutedSdk(coverage);
  console.log(json({versions,run,jobs,approvals,attempts:attempts(),definitions:before.length}));
} catch(e){console.error({jobs,approvals,failure,files:existsSync(project)?readdirSync(project,{recursive:true}):[]});throw failure??e;}
finally{if(proc&&!proc.isClosed())await proc.stop();server.closeAllConnections();server.close();rmSync(root,{recursive:true,force:true,maxRetries:5});}
