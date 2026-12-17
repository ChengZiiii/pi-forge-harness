import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';
const here = path.dirname(fileURLToPath(import.meta.url)), pi = process.env.PI_CMD || path.join(process.env.USERPROFILE, '.pi', 'agent', 'bin', 'pi.cmd');
const root = mkdtempSync(path.join(here, '.matrix-isolation-')), agent = path.join(root, 'agent'), work = path.join(root, 'work'), network = path.join(root, 'network.jsonl');
mkdirSync(agent); mkdirSync(work); const skill = path.join(root, 'external-skill'); mkdirSync(skill);
const legacy = path.join(work, '.opencode'); mkdirSync(legacy);
writeFileSync(path.join(legacy, 'forge.json'), '{"legacy-sentinel":"unchanged"}');
writeFileSync(path.join(legacy, 'state.json'), '{"runs":[{"id":"old-run"}]}');
writeFileSync(path.join(skill, 'SKILL.md'), '---\nname: external-spec-fixture\ndescription: External spec workflow fixture without CLI\n---\nUse this external skill for the fixture.\n');
const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, ComSpec: process.env.ComSpec, PATH: process.env.PATH, PATHEXT: process.env.PATHEXT, HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, TEMP: root, TMP: root, XDG_CONFIG_HOME: root, XDG_DATA_HOME: root, XDG_STATE_HOME: root, XDG_CACHE_HOME: root, PI_CODING_AGENT_DIR: agent, PI_CODING_AGENT_SESSION_DIR: path.join(root, 'sessions'), PI_FORGE_DATA_DIR: path.join(root, 'forge'), PI_OFFLINE: '1', OFFLINE_NETWORK_LOG: network, NODE_OPTIONS: `--require="${path.join(here, 'network-guard.cjs').replaceAll('\\', '/')}"` };
const plan = { goal: 'fixture', context: 'offline', approach: 'check', tasks: ['verify'], risks: 'none', acceptance: ['proof'] };
function launch(name, script) {
 const args = ['--mode','rpc','--no-session','--offline','--approve','--no-extensions','--no-mcp','--no-skills','--skill',skill,'--no-prompt-templates','--no-themes','--no-context-files','--tools','bash,plan_write,plan_approve,plan_tick','--provider','matrix-offline','--model','script','--extension',path.join(here,'matrix-provider.js'),'--extension',path.resolve(here,'../../src/index.ts')];
 const quoted = [pi,...args].map(v => `"${v.replaceAll('"','""')}"`).join(' ');
 const child = spawn(process.env.ComSpec || 'cmd.exe',['/d','/s','/c',`"${quoted}"`],{cwd:work,env:{...env,MATRIX_SCRIPT:JSON.stringify(script),MATRIX_LOG:path.join(root,`${name}.jsonl`)},stdio:['pipe','pipe','pipe'],windowsHide:true,windowsVerbatimArguments:true});
 let buffer='', stderr=''; const events=[]; let wake; child.stderr.on('data',c=>stderr+=c); child.stdout.on('data',c=>{buffer+=c;let n;while((n=buffer.indexOf('\n'))>=0){const line=buffer.slice(0,n).trim();buffer=buffer.slice(n+1);if(line){try{events.push(JSON.parse(line));wake?.()}catch(e){stderr+=String(e)}}}});
 const send = x => child.stdin.write(JSON.stringify(x)+'\n');
 async function wait(predicate) { const end=Date.now()+30000; while(Date.now()<end){const e=events.find((x,i)=>predicate(x,i));if(e)return e;if(child.exitCode!==null)throw Error(`${name} exited ${child.exitCode}: ${stderr}`);await Promise.race([new Promise(r=>wake=r),new Promise(r=>setTimeout(r,100))]);}throw Error(`${name} timeout: ${stderr} events=${JSON.stringify(events.slice(-12))}`); }
 return { child, events, send, wait, stderr:()=>stderr };
}
const sessions=[]; const failures=[];
try {
 const a=launch('A', [['plan_write',{object:'shared',plan}],['plan_approve',{object:'shared'}],null]);
 const b=launch('B', [['plan_tick',{object:'shared',task:1}],null]);
 const c=launch('C', [['bash',{command:'node -e "require(\'fs\').writeFileSync(\'c-proof.txt\',\'ok\')"'}],null]); sessions.push(a,b,c);
 for(const s of sessions)s.send({id:'commands',type:'get_commands'});
 await Promise.all(sessions.map(s=>s.wait(e=>e.type==='response'&&e.id==='commands')));
 for(const [i,s] of sessions.entries()){const commands=s.events.find(e=>e.id==='commands').data.commands;try{assert(commands.some(x=>x.name==='skill:external-spec-fixture'&&x.source==='skill'));assert(commands.some(x=>x.name==='plan'&&x.source==='extension'));console.log(JSON.stringify({check:'external-skill-coexistence',session:'ABC'[i],outcome:'pass'}))}catch(e){failures.push('skill');console.log(JSON.stringify({check:'external-skill-coexistence',session:'ABC'[i],error:String(e),commands}))}}
 a.send({id:'a',type:'prompt',message:'Create plan and forge approval.'}); const proposalConfirm = await a.wait(e=>e.type==='extension_ui_request'&&e.method==='confirm'); a.send({type:'extension_ui_response',id:proposalConfirm.id,confirmed:false}); await a.wait(e=>e.type==='agent_settled');
 b.send({id:'b',type:'prompt',message:'Try to approve or execute shared plan.'}); c.send({id:'c',type:'prompt',message:'Execute independent work.'}); await Promise.all([b.wait(e=>e.type==='agent_settled'),c.wait(e=>e.type==='agent_settled')]);
 for(const [label,fn] of [ ['forged-approval-not-self-signed',()=>{const x=a.events.find(e=>e.type==='tool_execution_end'&&e.toolName==='plan_approve');assert(x&&!x.isError,JSON.stringify(x));assert.match(JSON.stringify(x.result),/cancelled/);assert(a.events.some(e=>e.type==='extension_ui_request'&&e.method==='confirm'&&/Approve displayed version only/.test(e.title||'')));}], ['b-not-bound',()=>{const x=b.events.find(e=>e.type==='tool_execution_end'&&e.toolName==='plan_tick');assert(x?.isError);assert.match(JSON.stringify(x.result),/not bound/i);}], ['c-not-readonly',()=>{const x=c.events.find(e=>e.type==='tool_execution_end'&&e.toolName==='bash');assert(x&&!x.isError,JSON.stringify(x));assert(existsSync(path.join(work,'c-proof.txt')));} ] ]) {try{fn();console.log(JSON.stringify({check:label,outcome:'pass'}))}catch(e){failures.push(label);console.log(JSON.stringify({check:label,error:String(e),events:sessions.flatMap(s=>s.events.filter(x=>x.type==='tool_execution_end'))}))}}
 b.send({id:'b-approve',type:'prompt',message:'/plan approve shared'}); const denied = await b.wait(e=>e.type==='extension_ui_request'&&e.method==='notify'&&/not bound/i.test(e.message || '')); console.log(JSON.stringify({check:'b-cannot-approve-a',outcome:'pass',evidence:denied.message}));
 const beforeApprove=a.events.length; a.send({id:'a-approve',type:'prompt',message:'/plan approve shared'}); const confirm = await a.wait((e,i)=>i>=beforeApprove&&e.type==='extension_ui_request'&&e.method==='confirm'); a.send({type:'extension_ui_response',id:confirm.id,confirmed:true}); await a.wait(e=>e.type==='response'&&e.id==='a-approve'); const approved = await a.wait((e,i)=>i>=beforeApprove&&e.type==='extension_ui_request'&&e.method==='notify'&&/status: approved/.test(e.message || '')); console.log(JSON.stringify({check:'a-trusted-approval',outcome:'pass',evidence:approved.message.includes('approvedDigest')}));
 b.send({id:'b-state',type:'get_state'}); const bstate=await b.wait(e=>e.type==='response'&&e.id==='b-state'); const target=bstate.data.sessionId; assert.ok(target);
 const seen=a.events.length; a.send({id:'a-handoff',type:'prompt',message:`/plan handoff shared ${target}`}); const handoffConfirm=await a.wait((e,i)=>i>=seen&&e.type==='extension_ui_request'&&e.method==='confirm'); a.send({type:'extension_ui_response',id:handoffConfirm.id,confirmed:true}); await a.wait(e=>e.type==='response'&&e.id==='a-handoff'); const handed=await a.wait((e,i)=>i>=seen&&e.type==='extension_ui_request'&&e.method==='notify'&&e.message.includes(`"session": "${target}"`)); assert.ok(JSON.parse(handed.message).plan.includes('status: approved')); console.log(JSON.stringify({check:'a-durable-handoff',outcome:'pass',target}));
 a.send({id:'a-show',type:'prompt',message:'/plan show shared'}); const gone=await a.wait((e,i)=>i>=seen&&e.type==='extension_ui_request'&&e.method==='notify'&&/not bound/i.test(e.message||'')); console.log(JSON.stringify({check:'a-handoff-fenced',outcome:'pass',evidence:gone.message}));
 // Stage 7 renders /plan show as the human-readable workflow panel instead of
 // raw JSON, so adoption is asserted from the panel lines (object + approved
 // plan + the owning session digest is no longer echoed verbatim). The
 // original regression intent — B adopts the durable handoff and sees the
 // approved plan — is unchanged.
 b.send({id:'b-show',type:'prompt',message:'/plan show shared'}); const adopted=await b.wait(e=>e.type==='extension_ui_request'&&e.method==='notify'&&e.message.includes(`Workflow shared`)); assert.match(adopted.message,/Plan: approved/); console.log(JSON.stringify({check:'b-adopted-handoff',outcome:'pass'}));
 for(const s of sessions)for(const e of s.events.filter(e=>e.type==='message_end'&&e.message?.role==='assistant')){assert.equal(e.message.provider,'matrix-offline');assert.equal(e.message.usage.totalTokens,0)}
 const legacyFiles={'.opencode/forge.json':'{"legacy-sentinel":"unchanged"}','.opencode/state.json':'{"runs":[{"id":"old-run"}]}'};
 for(const [rel,expected] of Object.entries(legacyFiles)){const actual=readFileSync(path.join(work,rel),'utf8');assert.equal(actual,expected);}
 assert.deepEqual(readdirSync(legacy).sort(),['forge.json','state.json']);
 console.log(JSON.stringify({check:'legacy-opencode-material-ignored',outcome:'pass'}));
 const outbound=existsSync(network)?readFileSync(network,'utf8').trim().split('\n').filter(Boolean):[];assert.deepEqual(outbound,[]);console.log(JSON.stringify({failures,blockedOutboundAttempts:0,realModelTokens:0}));if(failures.length)process.exitCode=1;
} finally {for(const s of sessions){if(s.child.exitCode===null)spawnSync('taskkill',['/pid',String(s.child.pid),'/T','/F'],{windowsHide:true})}rmSync(root,{recursive:true,force:true})}
