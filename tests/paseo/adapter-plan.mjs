import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';
import { checkVersions } from '../offline/version-check.mjs';
const here=path.dirname(fileURLToPath(import.meta.url)), pi=process.env.PI_CMD || path.join(process.env.USERPROFILE,'.pi','agent','bin','pi.cmd');
const root=mkdtempSync(path.join(here,'.plan-'));
const read=p=>existsSync(p)?readFileSync(p,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse):[];
try {
 const agent=path.join(root,'agent'),work=path.join(root,'work');mkdirSync(agent);mkdirSync(work);writeFileSync(path.join(work,'proof.txt'),'fixture proof');
 const network=path.join(root,'network.jsonl'),provider=path.join(root,'provider.jsonl');
 const env={SystemRoot:process.env.SystemRoot,WINDIR:process.env.WINDIR,ComSpec:process.env.ComSpec,PATH:process.env.PATH,PATHEXT:process.env.PATHEXT,HOME:root,USERPROFILE:root,APPDATA:root,LOCALAPPDATA:root,TEMP:root,TMP:root,XDG_CONFIG_HOME:root,XDG_DATA_HOME:root,XDG_STATE_HOME:root,XDG_CACHE_HOME:root,PI_CODING_AGENT_DIR:agent,PI_CODING_AGENT_SESSION_DIR:path.join(root,'sessions'),PI_OFFLINE:'1',OFFLINE_NETWORK_LOG:network,OFFLINE_PROVIDER_LOG:provider,NODE_OPTIONS:`--require="${path.join(here,'../offline/network-guard.cjs').replaceAll('\\','/')}"`};
 const versions=checkVersions(pi,env,path.join(root,'coverage'));
 const args=['--mode','rpc','--no-session','--offline','--no-extensions','--no-mcp','--no-skills','--no-prompt-templates','--no-themes','--no-context-files','--tools','bash,plan_write,plan_tick,plan_close','--provider','offline-plan','--model','script','--extension',path.join(here,'../offline/plan-provider.js'),'--extension',path.resolve(here,'../../src/index.ts')];
 const quoted=[pi,...args].map(v=>`"${v.replaceAll('"','""')}"`).join(' ');
 const child=spawn(process.env.ComSpec||'cmd.exe',['/d','/s','/c',`"${quoted}"`],{cwd:work,env,stdio:['pipe','pipe','pipe'],windowsHide:true,windowsVerbatimArguments:true});
 const records=[];let buffer='',stderr='',stage=0;
 const send=x=>child.stdin.write(JSON.stringify(x)+'\n');
 try { await new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>{spawnSync('taskkill',['/pid',String(child.pid),'/T','/F'],{windowsHide:true});reject(new Error(`timeout stage=${stage}: ${stderr}`))},60000);
  child.on('error',reject);child.stderr.on('data',x=>stderr+=x);child.stdout.on('data',x=>{buffer+=x;let n;while((n=buffer.indexOf('\n'))>=0){const line=buffer.slice(0,n).trim();buffer=buffer.slice(n+1);if(!line)continue;try{const e=JSON.parse(line);records.push(e);
   if(e.type==='extension_ui_request'&&e.method==='confirm') { const dir=process.env.ADAPTER_CAPTURE_ROOT; assert(dir); const input=path.join(dir,'confirm.json'),output=path.join(dir,'reply.json'); writeFileSync(input,JSON.stringify(e)); const adapter=spawnSync(process.execPath,[path.join(here,'adapter-run.cjs'),'confirm',input,output],{encoding:'utf8',timeout:30000}); if(adapter.status!==0) throw Error(`adapter failed ${adapter.stdout} ${adapter.stderr}`); process.stdout.write(adapter.stdout); const reply=JSON.parse(readFileSync(output,'utf8')); send({type:'extension_ui_response',...reply.response,id:reply.id}); }
   if(e.type==='agent_settled'&&stage===0){stage=1;send({id:'approve',type:'prompt',message:'/plan approve plan-test'})}
   if(e.type==='response'&&e.id==='approve'){if(!e.success)throw Error(JSON.stringify(e));stage=2;send({id:'show',type:'prompt',message:'/plan show plan-test'})}
   if(e.type==='response'&&e.id==='show'){stage=4;child.stdin.end()}
  }catch(error){reject(error)}}});
  child.on('exit',code=>{clearTimeout(timer);code===0?resolve():reject(new Error(`exit ${code}: ${stderr}`))});send({id:'first',type:'prompt',message:'Execute scripted plan fixture.'});
 });
 const calls=records.filter(e=>e.type==='tool_execution_end');
 assert.deepEqual(calls.map(e=>e.toolName),['plan_write','bash']);
 assert.equal(calls[0].isError,false);assert.equal(calls[1].isError,true);
 assert(!existsSync(path.join(work,'blocked.txt')));
 assert.match(JSON.stringify(records.filter(e=>e.type==='message_end')),/draft|denied|reject/i);
 assert(records.some(e=>e.type==='extension_ui_request'&&e.method==='confirm'));
 assert.equal(records.filter(e=>e.type==='extension_error').length,0);assert.deepEqual(read(network),[]);assert.equal(read(provider).length,3);
 for(const e of records.filter(e=>e.type==='message_end'&&e.message?.role==='assistant')){assert.equal(e.message.provider,'offline-plan');assert.equal(e.message.usage.totalTokens,0)}
 console.log(JSON.stringify({versions,calls:calls.map(e=>({name:e.toolName,isError:e.isError})),streams:read(provider).length,blockedOutboundAttempts:0,tokens:0}));
 } catch(e){console.error(JSON.stringify({records,stderr,network:read(network),provider:read(provider)}));throw e}
} finally {rmSync(root,{recursive:true,force:true})}
