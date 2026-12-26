import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';
import { checkVersions } from './version-check.mjs';
import { spawnPiRpc } from './rpc-harness.mjs';
const here=path.dirname(fileURLToPath(import.meta.url)), pi=process.env.PI_CMD || path.join(process.env.USERPROFILE,'.pi','agent','bin','pi.cmd');
const root=mkdtempSync(path.join(here,'.goal-'));
const read=p=>existsSync(p)?readFileSync(p,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse):[];
const goalScenario=process.argv.find(arg=>arg==='--user-intervention'||arg==='--queue-head')?.slice(2);
const agent=path.join(root,'agent'), work=path.join(root,'work');
mkdirSync(agent); mkdirSync(work);
if (goalScenario) {
 try { const result = await runGoalScenario(goalScenario, root, agent, work, here, pi, read); console.log(JSON.stringify(result)); }
 catch (error) { console.error(JSON.stringify({scenario:goalScenario,error:String(error),stack:error?.stack,provider:read(path.join(root,'provider.jsonl')),network:read(path.join(root,'network.jsonl'))})); throw error; }
 finally { rmSync(root,{recursive:true,force:true}); }
} else
try {
 const network=path.join(root,'network.jsonl'),provider=path.join(root,'provider.jsonl');
 const env={SystemRoot:process.env.SystemRoot,WINDIR:process.env.WINDIR,ComSpec:process.env.ComSpec,PATH:process.env.PATH,PATHEXT:process.env.PATHEXT,HOME:root,USERPROFILE:root,APPDATA:root,LOCALAPPDATA:root,TEMP:root,TMP:root,XDG_CONFIG_HOME:root,XDG_DATA_HOME:root,XDG_STATE_HOME:root,XDG_CACHE_HOME:root,PI_CODING_AGENT_DIR:agent,PI_CODING_AGENT_SESSION_DIR:path.join(root,'sessions'),PI_OFFLINE:'1',OFFLINE_NETWORK_LOG:network,OFFLINE_PROVIDER_LOG:provider,NODE_OPTIONS:`--require="${path.join(here,'network-guard.cjs').replaceAll('\\','/')}"`};
 const boundary=process.argv.includes('--drift')?'drift':process.argv.includes('--stall')?'stall':undefined;
 if(boundary) env.OFFLINE_GOAL_BOUNDARY=boundary;
 const retry=process.argv.includes('--host-retry');
 if(retry) env.OFFLINE_GOAL_RETRY='1';
 const manual=process.argv.includes('--idle-check');
 if(manual) env.PI_FORGE_AUTO_WAKE_ENABLED='0';
 if(manual) writeFileSync(path.join(work,'proof.txt'),'fixture proof');
 const trace=process.argv.includes('--lifecycle-trace'); if(trace) env.OFFLINE_GOAL_TRACE='1';
 const versions=checkVersions(pi,env,path.join(root,'coverage'));
 const args=['--mode','rpc','--no-session','--offline','--approve','--no-extensions','--no-mcp','--no-skills','--no-prompt-templates','--no-themes','--no-context-files','--tools','write,goal_write,goal_complete','--provider','offline-plan','--model','script','--extension',path.join(here,'goal-provider.js'),'--extension',path.resolve(here,'../../src/index.ts')];
 const quoted=[pi,...args].map(v=>`"${v.replaceAll('"','""')}"`).join(' ');
 const child=spawn(process.env.ComSpec||'cmd.exe',['/d','/s','/c',`"${quoted}"`],{cwd:work,env,stdio:['pipe','pipe','pipe'],windowsHide:true,windowsVerbatimArguments:true});
 const records=[];let buffer='',stderr='',stage=0,settled=false;
 const send=x=>child.stdin.write(JSON.stringify(x)+'\n');
 try { await new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>{spawnSync('taskkill',['/pid',String(child.pid),'/T','/F'],{windowsHide:true});reject(new Error(`timeout stage=${stage} requests=${read(provider).length} errors=${JSON.stringify(records.filter(e=>e.type==='extension_error'||e.method==='notify').map(e=>e.error||e.message).slice(-2)).slice(-650)}: ${stderr.slice(-250)}`))},60000);
  child.on('error',reject);child.stderr.on('data',x=>stderr+=x);child.stdout.on('data',x=>{buffer+=x;let n;while((n=buffer.indexOf('\n'))>=0){const line=buffer.slice(0,n).trim();buffer=buffer.slice(n+1);if(!line)continue;try{const e=JSON.parse(line);records.push(e);
   if(trace) {
    if(e.type==='agent_settled' && stage===0){stage=1;send({id:'queue',type:'prompt',message:'/goaltrace queue'})}
    else if(e.type==='agent_settled' && stage===1){stage=2;send({id:'user',type:'prompt',message:'USER-INTERVENTION'})}
    else if(e.type==='agent_settled' && stage===2){stage=3;child.stdin.end()}
    continue;
   }
   if(e.type==='extension_ui_request'&&e.method==='confirm') send({type:'extension_ui_response',id:e.id,confirmed:true});
if((boundary?e.type==='response'&&e.id==='first':e.type==='agent_settled')&&stage===0){stage=1;send({id:'approve',type:'prompt',message:'/goal approve goal-test'})}
	   if(e.type==='response'&&e.id==='approve'){if(!e.success)throw Error(JSON.stringify(e));stage=2;if(manual) send({id:'complete',type:'prompt',message:'/goal complete goal-test'})}
   if(manual && e.type==='response' && e.id==='complete'){if(!e.success)throw Error(JSON.stringify(e));stage=4}
	   if(!manual&&e.type==='agent_settled'&&stage===2&&(!boundary||read(provider).length>=(boundary==='drift'?1:2))){stage=3;send({id:'show',type:'prompt',message:'/goal show goal-test'})}
   if(e.type==='response'&&e.id==='show'){stage=4}
   // Stage 6 moved goal settlement behind requestGoalCompletion: goal_complete
   // returns completionRequested:true and completeGoal settles completed:true
   // asynchronously via reconcile. The original intent — approve + goal_complete
   // reaches a settled completed goal — is preserved by waiting for the /goal
   // show dashboard to report the settled status before exiting. The dashboard
   // notify can precede the prompt response, so track it independently of order.
   if(e.type==='extension_ui_request'&&e.method==='notify'&&(boundary?/Status: (supervision paused|blocked: no progress)/:/Status: complete/).test(e.message||''))settled=true;
   if(stage===4&&settled){child.stdin.end()}
  }catch(error){reject(error)}}});
  child.on('exit',code=>{clearTimeout(timer);code===0?resolve():reject(new Error(`exit ${code}: ${stderr}`))});send({id:'first',type:'prompt',message:trace?'/goaltrace idle':boundary?'/goal write goal-test {"description":"Boundary check","checks":[{"kind":"contains","file":"proof.txt","text":"proof"}],"maxTurns":10}':'Execute scripted plan fixture.'});
 });
 if(trace){console.log(JSON.stringify({versions,trace:read(provider),events:records.filter(e=>['agent_start','agent_end','agent_settled','extension_error','response'].includes(e.type)),network:read(network)}));process.exitCode=0;}
 else if(boundary){
   const turns=boundary==='drift'?1:2;
   const status=boundary==='drift'?'supervision paused':'blocked: no progress';
   assert(records.some(e=>e.method==='notify'&&e.message.includes('Status: '+status)&&e.message.includes(`Turns: ${turns} / 10`)));
   assert.equal(read(provider).length,turns);
   assert.equal(records.filter(e=>e.type==='message_end'&&e.message?.customType==='forge-wake').length,turns);
   assert.equal(records.filter(e=>e.type==='extension_error').length,0);
   assert.deepEqual(read(network),[]);
   console.log(JSON.stringify({boundary,turns,status,requests:read(provider).length}));
 }
 else {
 const calls=records.filter(e=>e.type==='tool_execution_end');
assert.deepEqual(calls.map(e=>e.toolName),manual?['goal_write']:['goal_write','write','goal_complete']);
	 assert(calls.every(e=>!e.isError));
	 assert.equal(readFileSync(path.join(work,'proof.txt'),'utf8'),'fixture proof');
	 // Settled state: the goal_complete tool result carries the immediate
	 // completionRequested projection; the dashboard carries the settled one.
	 if(!manual) assert.match(JSON.stringify(records),/\\"completionRequested\\": true/);
	 assert.match(JSON.stringify(records),/Status: complete/);
	 assert.equal(records.filter(e=>e.type==='extension_ui_request'&&e.method==='confirm').length,1);
 if(!manual){
   assert.equal(records.filter(e=>e.type==='message_end'&&e.message?.customType==='forge-wake').length,1);
   assert(records.some(e=>e.method==='notify'&&/Turns: 3 \/ 10/.test(e.message)), 'expected three Goal turns');
 }
	 assert.equal(records.filter(e=>e.type==='extension_error').length,0);assert.deepEqual(read(network),[]);assert.equal(read(provider).length,manual?2:retry?6:5);
 if(retry) assert.equal(records.filter(e=>e.type==='auto_retry_end'&&e.success).length,1);
 for(const e of records.filter(e=>e.type==='message_end'&&e.message?.role==='assistant')){assert.equal(e.message.provider,'offline-plan');assert.equal(e.message.usage.totalTokens,0)}
 console.log(JSON.stringify({versions,calls:calls.map(e=>({name:e.toolName,isError:e.isError})),streams:read(provider).length,blockedOutboundAttempts:0,tokens:0}));
 }
 } catch(e){console.error(JSON.stringify({records,stderr,network:read(network),provider:read(provider)}));throw e}
} finally {rmSync(root,{recursive:true,force:true})}

async function runGoalScenario(mode, root, agent, work, here, pi, read) {
  const network=path.join(root,'network.jsonl'), provider=path.join(root,'provider.jsonl');
  const env={SystemRoot:process.env.SystemRoot,WINDIR:process.env.WINDIR,ComSpec:process.env.ComSpec,PATH:process.env.PATH,PATHEXT:process.env.PATHEXT,HOME:root,USERPROFILE:root,APPDATA:root,LOCALAPPDATA:root,TEMP:root,TMP:root,XDG_CONFIG_HOME:root,XDG_DATA_HOME:root,XDG_STATE_HOME:root,XDG_CACHE_HOME:root,PI_CODING_AGENT_DIR:agent,PI_CODING_AGENT_SESSION_DIR:path.join(root,'sessions'),PI_OFFLINE:'1',OFFLINE_NETWORK_LOG:network,OFFLINE_PROVIDER_LOG:provider,OFFLINE_GOAL_SCENARIO:mode,NODE_OPTIONS:`--require="${path.join(here,'network-guard.cjs').replaceAll('\\','/')}"`};
  const versions=checkVersions(pi,env,path.join(root,'coverage'));
  const tools=mode==='queue-head'?'write,goal_write,goal_complete,goal_pause':'write,goal_write,goal_complete';
  const args=['--mode','rpc','--no-session','--offline','--approve','--no-extensions','--no-mcp','--no-skills','--no-prompt-templates','--no-themes','--no-context-files','--tools',tools,'--provider','offline-plan','--model','script','--extension',path.join(here,'goal-provider.js'),'--extension',path.resolve(here,'../../src/index.ts')];
  const confirmations=[]; let proc;
  proc=spawnPiRpc({ pi, args, cwd: work, env, label: 'goal-'+mode, onEvent(event) {
    if (event.type==='extension_ui_request' && event.method==='confirm') { confirmations.push(String(event.title??'')); proc.respond(event,{confirmed:true}); }
  } });
  const textOf=event=>typeof event.message==='string'?event.message:typeof event.content==='string'?event.content:JSON.stringify(event);
  let seq=0;
  async function command(message) {
    const id='cmd-'+(++seq), from=proc.records.length;
    proc.send({id,type:'prompt',message});
    const response=await proc.waitRecordFrom(from,e=>e.type==='response'&&e.id===id,'response '+id,{timeout:30000});
    assert.equal(response.success,true,JSON.stringify(response));
    const note=await proc.waitRecordFrom(from,e=>e.type==='extension_ui_request'&&e.method==='notify','notify '+id,{timeout:30000});
    return textOf(note);
  }
  async function prompt(message) {
    const id='prompt-'+(++seq), from=proc.records.length;
    proc.send({id,type:'prompt',message});
    const response=await proc.waitRecordFrom(from,e=>e.type==='response'&&e.id===id,'response '+id,{timeout:30000});
    assert.equal(response.success,true,JSON.stringify(response));
    await proc.waitRecordFrom(from,e=>e.type==='agent_settled','agent_settled '+id,{timeout:30000});
    return proc.records.slice(from);
  }
  async function show(object) {
    const id='show-'+(++seq), from=proc.records.length;
    proc.send({id,type:'prompt',message:'/goal show '+object});
    await proc.waitRecordFrom(from,e=>e.type==='response'&&e.id===id,'show response '+id,{timeout:30000});
    const note=await proc.waitRecordFrom(from,e=>e.type==='extension_ui_request'&&e.method==='notify'&&textOf(e).includes('Goal ─ '+object),'show notify '+object,{timeout:30000});
    return textOf(note);
  }
  const providerRows=()=>read(provider);
  const providerModels=()=>providerRows().map(row=>`${row.provider}/${row.model}`);
  const wakeCount=()=>proc.records.filter(e=>e.type==='message_end'&&e.message?.customType==='forge-wake').length;
  const toolNames=()=>proc.records.filter(e=>e.type==='tool_execution_end').map(e=>e.toolName);
  try {
    if (mode==='user-intervention') {
      await prompt('Execute scripted plan fixture.');
      assert.deepEqual(toolNames(),['goal_write']);
      assert.equal(providerRows().length,2);
      const initial=await show('goal-test');
      assert.match(initial,/Status: unapproved/);
      assert.match(initial,/Turns: 0 \/ 10/);
      assert.equal(providerRows().length,2,'read-only Goal query sent a provider request');
      assert.equal(wakeCount(),0);
      await prompt('USER-INTERVENTION');
      assert.equal(providerRows().length,3);
      const approve=await command('/goal approve goal-test');
      assert.match(approve,/Freeze checks and allow bounded automatic continuation/);
      await new Promise(resolve=>setTimeout(resolve,500));
      assert.equal(providerRows().length,3,'approval alone started supervision');
      assert.equal(wakeCount(),0,'approval alone delivered a forge-wake');
      const paused=await show('goal-test');
      assert.match(paused,/Status: supervision paused/);
      assert.match(paused,/Turns: 0 \/ 10/);
      await prompt('ordinary follow-up while supervision paused');
      assert.equal(providerRows().length,4);
      assert.equal(wakeCount(),0);
      assert.match(await show('goal-test'),/Turns: 0 \/ 10/);
      const resumeFrom=proc.records.length;
      const resume=await command('/goal resume goal-test');
      assert.match(resume,/goal resume/);
      await proc.waitRecordFrom(resumeFrom,e=>e.type==='agent_settled','resumed supervision turn settled',{timeout:30000});
      let final='';
      const deadline=Date.now()+15000;
      do { final=await show('goal-test'); if(!/Status: complete/.test(final)) await new Promise(resolve=>setTimeout(resolve,150)); } while(!/Status: complete/.test(final)&&Date.now()<deadline);
      assert.match(final,/Status: complete/);
      assert.match(final,/Turns: 3 \/ 10/);
      assert.deepEqual(toolNames(),['goal_write','write','goal_complete']);
      assert.equal(wakeCount(),1);
      assert.equal(providerRows().length,7);
      assert.deepEqual(confirmations,['Workflow goal approve: goal-test','Workflow goal resume: goal-test']);
      assert.deepEqual([...new Set(providerModels())],['offline-plan/script']);
      assert.equal(proc.extensionErrors().length,0,JSON.stringify(proc.extensionErrors()));
      assert.deepEqual(read(network),[]);
      for(const e of proc.records.filter(e=>e.type==='message_end'&&e.message?.role==='assistant')){ assert.equal(e.message.provider,'offline-plan'); assert.equal(e.message.usage.totalTokens,0); }
      await proc.stop(12000);
      return {versions,scenario:mode,confirmations,providerRequests:providerRows().length,models:providerModels(),tools:toolNames(),network:0,tokens:0};
    }
    if (mode==='queue-head') {
      const goalJson=(object,description)=>JSON.stringify({description,maxTurns:10,checks:[{kind:'contains',file:'proof.txt',text:'fixture proof'}]});
      await command('/goal write goal-a '+goalJson('goal-a','First queued goal'));
      await command('/goal write goal-b '+goalJson('goal-b','Second queued goal'));
      assert.equal(providerRows().length,0,'draft writes reasoned');
      assert.match(await show('goal-a'),/Status: unapproved/);
      assert.match(await show('goal-b'),/Status: unapproved/);
      assert.equal(providerRows().length,0,'read-only drafts reasoned');
      let from=proc.records.length;
      await command('/goal approve goal-a');
      await proc.waitRecordFrom(from,e=>e.type==='agent_settled','goal-a head wake settled',{timeout:30000});
      assert.equal(wakeCount(),1); assert.equal(providerRows().length,2);
      let shownA=await show('goal-a'), shownB=await show('goal-b');
      assert.match(shownA,/Status: supervision paused/); assert.match(shownA,/Turns: 2 \/ 10/);
      assert.match(shownB,/Status: unapproved/); assert.match(shownB,/Turns: 0 \/ 10/);
      from=proc.records.length;
      await command('/goal approve goal-b');
      await proc.waitRecordFrom(from,e=>e.type==='agent_settled','goal-b head wake settled',{timeout:30000});
      assert.equal(wakeCount(),2); assert.equal(providerRows().length,4);
      shownA=await show('goal-a'); shownB=await show('goal-b');
      assert.match(shownA,/Status: supervision paused/); assert.match(shownA,/Turns: 2 \/ 10/);
      assert.match(shownB,/Status: supervision paused/); assert.match(shownB,/Turns: 2 \/ 10/);
      from=proc.records.length;
      await command('/goal resume goal-a');
      await proc.waitRecordFrom(from,e=>e.type==='agent_settled','goal-a resumed head wake settled',{timeout:30000});
      assert.equal(wakeCount(),3); assert.equal(providerRows().length,6);
      shownA=await show('goal-a'); shownB=await show('goal-b');
      assert.match(shownA,/Status: supervision paused/); assert.match(shownA,/Turns: 4 \/ 10/);
      assert.match(shownB,/Status: supervision paused/); assert.match(shownB,/Turns: 2 \/ 10/);
      assert.equal(providerRows().length,6,'read-only Goal queries sent supervision requests');
      assert.equal(toolNames().filter(name=>name==='goal_pause').length,3);
      assert.deepEqual(confirmations,['Workflow goal approve: goal-a','Workflow goal pause: goal-a','Workflow goal approve: goal-b','Workflow goal pause: goal-b','Workflow goal resume: goal-a','Workflow goal pause: goal-a']);
      assert.deepEqual([...new Set(providerModels())],['offline-plan/script']);
      assert.equal(proc.extensionErrors().length,0,JSON.stringify(proc.extensionErrors()));
      assert.deepEqual(read(network),[]);
      for(const e of proc.records.filter(e=>e.type==='message_end'&&e.message?.role==='assistant')){ assert.equal(e.message.provider,'offline-plan'); assert.equal(e.message.usage.totalTokens,0); }
      await proc.stop(12000);
      return {versions,scenario:mode,confirmations,providerRequests:providerRows().length,models:providerModels(),tools:toolNames(),network:0,tokens:0};
    }
    throw new Error('unknown goal scenario '+mode);
  }
  finally { if(proc && !proc.isClosed()) await proc.stop(12000); }
}
