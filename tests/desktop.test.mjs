import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { REQUIRED_TOOLS } from '../dist/forge/desktop/session.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { registerDesktop } from '../dist/forge/desktop/index.js';
import { DesktopLock } from '../dist/forge/desktop/lock.js';
import { ACTIONS, makeComputerTool } from '../dist/forge/desktop/tool.js';
import { ComputerSession } from '../dist/forge/desktop/session.js';
import { tool } from '../dist/forge/desktop/tool-shim.js';

test('schema wrappers can be repeatedly described and made optional without mutation', () => {
 const base=tool.schema.string();
 const optional=base.optional();
 const described=optional.describe('first').optional().describe('second');
 assert.equal(described.description,'second');
 assert.equal(base.description,undefined);
 assert.equal(optional.description,undefined);
});

const unavailable = {ready:false,resolved:null,version:null,reason:'missing',mcpInvocation:null};
function fakePi() { const tools = new Map(), events = new Map(); return { tools, events, registerTool(t) { tools.set(t.name,t); }, on(e,f) { events.set(e,f); return () => {}; } }; }
function context(approve = true) { return { hasUI:true,isProjectTrusted:()=>true,sessionManager:{getSessionId:()=> 'session-a'},ui:{confirm:async()=>approve} }; }
test('Pi registers status and skill without probing an installed driver', async () => {
 const pi=fakePi(); registerDesktop(pi,{contract:unavailable});
 assert.deepEqual([...pi.tools.keys()],['computer_status']);
 const result=await pi.tools.get('computer_status').execute('id',{},undefined,undefined,context());
 assert.match(result.content[0].text,/not enabled|not probed/);
 const paths=await pi.events.get('resources_discover')({}); assert.ok(existsSync(join(paths.skillPaths[0],'SKILL.md')));
});
test('ready registration exposes 17 actions and dangerous keys reject before approval', async () => {
 const dir=mkdtempSync(join(tmpdir(),'desktop-test-')); const pi=fakePi();
 try {
 const controller = registerDesktop(pi,{contract:{ready:true,resolved:'fake',version:'0.28.2',reason:'',mcpInvocation:{command:'never-run',args:[]}},lockPath:join(dir,'lock.sqlite')});
 const enabled = await controller.enable(context());
 assert.equal(enabled.ok, true);
 assert.equal(ACTIONS.length,17); assert.ok(pi.tools.has('computer'));
 let asks=0; const ctx=context(); ctx.ui.confirm=async()=>{ asks++; return true; };
 const result=await pi.tools.get('computer').execute('a',{action:'key',keys:'ctrl+alt+delete'},undefined,undefined,ctx);
 assert.equal(asks,0); assert.match(result.content[0].text,/blocked|refus/i);
 await pi.events.get('session_shutdown')({});
 } finally { rmSync(dir,{recursive:true,force:true}); }
});
test('denied input never starts driver', async () => {
 let spawned=0; const s=new ComputerSession({command:'fake',args:[]},'test',{spawnTransport(){spawned++; throw Error('unexpected');}});
 s.sticky={app:'test',pid:1,windowId:2}; const t=makeComputerTool({session:s,driverVersion:()=>null});
 const result=await t.execute({action:'click'}, {sessionID:'s',ask:async()=>{throw Error('denied')}});
 assert.match(result,/denied/); assert.equal(spawned,0);
});
test('SQLite claim excludes a separate process and survives connection close', () => {
 const dir=mkdtempSync(join(tmpdir(),'desktop-lock-')); const filename=join(dir,'lock.sqlite');
 try {
 const lock=new DesktopLock(filename); const lease=lock.acquire();
 const script=`import {DesktopLock} from ${JSON.stringify(new URL('../dist/forge/desktop/lock.js',import.meta.url).href)}; const l=new DesktopLock(process.argv[1]);try {l.acquire();process.exit(2)}catch {process.exit(0)}`;
 const child=spawnSync(process.execPath,['--input-type=module','-e',script,filename]); assert.equal(child.status,0,child.stderr.toString());
 lock.close(); const reopened=new DesktopLock(filename); assert.throws(()=>reopened.acquire(),/unresolved/); reopened.release(lease.token); const next=reopened.acquire(); reopened.release(next.token); reopened.close();
 } finally { rmSync(dir,{recursive:true,force:true}); }
});


class FakeDriver {
  calls=[];
  onLine(cb) { this.line=cb; }
  onExit(cb) { this.exit=cb; }
  kill() { this.exit?.(0); }
  write(line) {
    const msg=JSON.parse(line); if (msg.id === undefined) return;
    let result;
    if (msg.method === "initialize") result={serverInfo:{name:"fake",version:"0.28.2"}};
    else if (msg.method === "tools/list") result={tools:REQUIRED_TOOLS.concat(["verify_state","zoom"]).map(name=>({name,inputSchema:{type:"object",properties:{session:{type:"string"}}}}))};
    else if (msg.method === "tools/call") {
      const {name,arguments:args}=msg.params; this.calls.push({name,args});
      let structuredContent={}; let content=[{type:"text",text:"ok"}];
      if (name === "list_windows") structuredContent={windows:[{pid:11,window_id:22,title:"Fake"}]};
      if (name === "get_window_state") { structuredContent={snapshot_id:"snap",elements:[{element_index:1,element_token:"token",label:"button"}],screenshot_width:100,screenshot_height:100,window_bounds:{w:200,h:200}}; content=[{type:"image",data:"YWJj",mimeType:"image/png"}]; }
      if (["click","double_click","right_click","drag","scroll","type_text","press_key","hotkey","set_value","invoke_menu","launch_app","bring_to_front"].includes(name)) structuredContent={ok:true,verified:true,effect:"changed",pid:11};
      result={content,structuredContent};
    }
    queueMicrotask(()=>this.line(JSON.stringify({jsonrpc:"2.0",id:msg.id,result})));
  }
}
async function fixture(fn) {
 const dir=mkdtempSync(join(tmpdir(),"desktop-fake-")), pi=fakePi(), fake=new FakeDriver();
 const contract={ready:true,resolved:"fake",version:"0.28.2",reason:"",mcpInvocation:{command:"never-run",args:[]}};
 let now=0; const controller=registerDesktop(pi,{contract,lockPath:join(dir,"lock.sqlite"),sessionDeps:{spawnTransport:()=>fake},now:()=>now});
 const enabled=await controller.enable(context());
 if(!enabled.ok) throw new Error(`desktop fixture enable failed: ${enabled.reason}`);
 try { await fn({pi,fake,ctx:context(),setNow:n=>{now=n}}); }
 finally { await pi.events.get("session_shutdown")({}); rmSync(dir,{recursive:true,force:true}); }
}
const invoke=(pi,ctx,action,extra={},signal)=>pi.tools.get("computer").execute(crypto.randomUUID(),{action,...extra},signal,undefined,ctx);

test("fake MCP capture → approval → input passes image and snapshot token to Pi", async()=>fixture(async({pi,fake,ctx})=>{
 const cap=await invoke(pi,ctx,"capture",{pid:11,window_id:22});
 assert.deepEqual(cap.content.find(c=>c.type==="image"),{type:"image",mimeType:"image/png",data:"YWJj"});
 assert.match(cap.content[0].text,/scale 2\.000/);
 let approvals=0; ctx.ui.confirm=async()=>{approvals++;return true};
 const result=await invoke(pi,ctx,"click",{element_index:1});
 assert.equal(approvals,1); assert.match(result.content[0].text,/"ok":true/);
 const click=fake.calls.find(c=>c.name==="click"); assert.equal(click.args.snapshot_id,"snap"); assert.equal(click.args.element_token,"token");
}));

test("approval refusal, expiry, cancellation and session change dispatch no input", async()=>{
 for (const mode of ["deny","expire","cancel","session"]) await fixture(async({pi,fake,ctx,setNow})=>{
   await invoke(pi,ctx,"capture",{pid:11,window_id:22});
   const ac=new AbortController(); let session="session-a"; ctx.sessionManager.getSessionId=()=>session;
   ctx.ui.confirm=async()=>{ if(mode==="expire")setNow(60001); if(mode==="cancel")ac.abort(); if(mode==="session")session="session-b"; return mode!=="deny"; };
   const result=await invoke(pi,ctx,"click",{element_index:1},ac.signal);
   assert.match(result.content[0].text,/denied|cancelled|expired|session/i,mode);
   assert.equal(fake.calls.filter(c=>c.name==="click").length,0,mode);
 });
});

test('all 17 actions reach their expected fake-driver or local operation', async()=>{
 const cases=[
  ['capture',{pid:11,window_id:22},'get_window_state'], ['zoom',{x:1,y:2,w:20,h:20},'zoom'],
  ['verify',{predicates:[{exists:true}]},'verify_state'], ['click',{element_index:1},'click'],
  ['double_click',{element_index:1},'double_click'], ['right_click',{element_index:1},'right_click'],
  ['drag',{from_x:1,from_y:2,to_x:3,to_y:4},'drag'], ['scroll',{direction:'down',amount:2},'scroll'],
  ['type',{text:'hello'},'type_text'], ['key',{keys:'enter'},'press_key'], ['set_value',{element_index:1,value:'hello'},'set_value'],
  ['invoke_menu',{path:['File','Open']},'invoke_menu'], ['launch_app',{app:'Fake'},'launch_app'],
  ['wait',{waitMs:0},null], ['list_apps',{},'list_apps'], ['list_windows',{},'list_windows'],
  ['focus_app',{pid:11},'list_windows'],
 ];
 assert.deepEqual(new Set(cases.map(([action])=>action)),new Set(ACTIONS));
 for(const [action,args,expected] of cases) await fixture(async({pi,fake,ctx})=>{
  if(!['capture','launch_app','wait','list_apps','list_windows','focus_app'].includes(action)) await invoke(pi,ctx,'capture',{pid:11,window_id:22});
  fake.calls.length=0;
  const result=await invoke(pi,ctx,action,args);
  assert.doesNotMatch(result.content[0].text,/"ok":false|uncertain|stale_target/,action);
  if(expected) assert.ok(fake.calls.some(c=>c.name===expected),`${action} -> ${expected}: ${JSON.stringify(fake.calls)}`);
  else assert.equal(fake.calls.length,0,action);
 });
});

test('abrupt child exit leaves its desktop claim unresolved', () => {
 const dir=mkdtempSync(join(tmpdir(),'desktop-crash-')), filename=join(dir,'lock.sqlite');
 try {
  const moduleUrl=new URL('../dist/forge/desktop/lock.js',import.meta.url).href;
  const child=spawnSync(process.execPath,['--input-type=module','-e',`import {DesktopLock} from ${JSON.stringify(moduleUrl)}; new DesktopLock(process.argv[1]).acquire(); process.exit(23)`,filename]);
  assert.equal(child.status,23,child.stderr.toString());
  const lock=new DesktopLock(filename); assert.throws(()=>lock.acquire(),/unresolved/); lock.close();
 } finally { rmSync(dir,{recursive:true,force:true}); }
});

test('process exits during a dispatched fake input and restart cannot replay or capture', async()=>{
 const dir=mkdtempSync(join(tmpdir(),'desktop-operation-crash-')), filename=join(dir,'lock.sqlite');
 try {
  const indexUrl=new URL('../dist/forge/desktop/index.js',import.meta.url).href;
  const sessionUrl=new URL('../dist/forge/desktop/session.js',import.meta.url).href;
  const script=`import {registerDesktop} from ${JSON.stringify(indexUrl)}; import {REQUIRED_TOOLS} from ${JSON.stringify(sessionUrl)}; import {writeSync} from 'node:fs';
   const FakeDriver=${FakeDriver.toString()}; const fake=new FakeDriver(); const write=fake.write.bind(fake);
   fake.write=line=>{const m=JSON.parse(line); if(m.method==='tools/call' && m.params.name==='click'){writeSync(1,'INPUT_DISPATCHED\\n');process.exit(23)} write(line)};
   const tools=new Map(); const pi={registerTool:t=>tools.set(t.name,t),on(){}};
   const controller=registerDesktop(pi,{contract:{ready:true,resolved:'fake',version:'0.28.2',reason:'',mcpInvocation:{command:'never-run',args:[]}},lockPath:process.argv[1],sessionDeps:{spawnTransport:()=>fake}});
   const ctx={hasUI:true,isProjectTrusted:()=>true,sessionManager:{getSessionId:()=> 'a'},ui:{confirm:async()=>true}};
   const enabled=await controller.enable(ctx); if(!enabled.ok) throw Error(JSON.stringify(enabled));
   const call=(action,args)=>tools.get('computer').execute('id',{action,...args},undefined,undefined,ctx);
   const cap=await call('capture',{pid:11,window_id:22}); if(!cap.content.some(c=>c.type==='image')) throw Error(JSON.stringify(cap));
   await call('click',{element_index:1}); process.exit(2);`;
  const child=spawnSync(process.execPath,['--input-type=module','-e',script,filename],{timeout:10000});
  assert.equal(child.status,23,child.stderr.toString()); assert.match(child.stdout.toString(),/INPUT_DISPATCHED/);
  const pi=fakePi(), fake=new FakeDriver();
  const controller=registerDesktop(pi,{contract:{ready:true,resolved:'fake',version:'0.28.2',reason:'',mcpInvocation:{command:'never-run',args:[]}},lockPath:filename,sessionDeps:{spawnTransport:()=>fake}});
  try {
   const enabled=await controller.enable(context()); if(!enabled.ok) throw new Error(JSON.stringify(enabled));
   const capture=await invoke(pi,context(),'capture',{pid:11,window_id:22});
   assert.match(capture.content[0].text,/unresolved/); assert.equal(fake.calls.length,0);
  } finally {await pi.events.get('session_shutdown')({});}
 } finally {rmSync(dir,{recursive:true,force:true});}
});

test('another session cannot reuse a capture, and changed window is rejected', async()=>fixture(async({pi,fake,ctx})=>{
 await invoke(pi,ctx,'capture',{pid:11,window_id:22});
 const other=context(); other.sessionManager.getSessionId=()=> 'session-b';
 const cross=await invoke(pi,other,'click',{element_index:1});
 assert.match(cross.content[0].text,/target|capture/i); assert.equal(fake.calls.filter(c=>c.name==='click').length,0);
 const write=fake.write.bind(fake);
 fake.write=line=>{const msg=JSON.parse(line); if(msg.method==='tools/call' && msg.params.name==='list_windows') { fake.calls.push({name:'list_windows',args:msg.params.arguments}); queueMicrotask(()=>fake.line(JSON.stringify({jsonrpc:'2.0',id:msg.id,result:{content:[],structuredContent:{windows:[]}}}))); } else write(line);};
 const changed=await invoke(pi,ctx,'click',{element_index:1});
 assert.match(changed.content[0].text,/stale_target/); assert.equal(fake.calls.filter(c=>c.name==='click').length,0);
}));

test('foreground and background input require separate approvals', async()=>fixture(async({pi,fake,ctx})=>{
 await invoke(pi,ctx,'capture',{pid:11,window_id:22});
 const asks=[]; ctx.ui.confirm=async title=>{asks.push(title); return !title.includes('foreground')};
 const denied=await invoke(pi,ctx,'click',{element_index:1,delivery_mode:'foreground'});
 assert.match(denied.content[0].text,/denied/); assert.deepEqual(asks,['Desktop permission: computer:foreground']);
 assert.equal(fake.calls.filter(c=>c.name==='click').length,0);
 asks.length=0; ctx.ui.confirm=async title=>{asks.push(title);return true};
 await invoke(pi,ctx,'click',{element_index:1,delivery_mode:'foreground'});
 assert.deepEqual(asks,['Desktop permission: computer:foreground','Desktop permission: computer']);
}));

test('protocol drift refuses before driver tool calls', async()=>fixture(async({pi,fake,ctx})=>{
 const write=fake.write.bind(fake);
 fake.write=line=>{ const msg=JSON.parse(line); if(msg.method==='tools/list') queueMicrotask(()=>fake.line(JSON.stringify({jsonrpc:'2.0',id:msg.id,result:{tools:[]}}))); else write(line); };
 const result=await invoke(pi,ctx,'capture',{pid:11,window_id:22});
 assert.match(result.content[0].text,/lacks required MCP tools/); assert.equal(fake.calls.length,0);
}));

test('unknown input result is not repeated and retains claim', async()=>fixture(async({pi,fake,ctx})=>{
 await invoke(pi,ctx,'capture',{pid:11,window_id:22});
 const write=fake.write.bind(fake);
 fake.write=line=>{ const msg=JSON.parse(line); if(msg.method==='tools/call' && msg.params.name==='click') {fake.calls.push({name:'click',args:msg.params.arguments}); queueMicrotask(()=>fake.line(JSON.stringify({jsonrpc:'2.0',id:msg.id,result:{content:[{type:'text',text:'ok'}],structuredContent:{ok:true,effect:'future_value'}}})));} else write(line); };
 const result=await invoke(pi,ctx,'click',{element_index:1});
 assert.match(result.content[0].text,/uncertain/); assert.equal(fake.calls.filter(c=>c.name==='click').length,1);
 const again=await invoke(pi,ctx,'click',{element_index:1}); assert.match(again.content[0].text,/unresolved/);
 assert.equal(fake.calls.filter(c=>c.name==='click').length,1);
}));

test('empty, malformed, unknown and failed driver receipts retain the claim', async()=>{
 const cases=[
  ['empty',{}], ['malformed',{ok:'true',verified:'true'}], ['unknown',{ok:true,effect:'future_value'}],
  ['failure',{ok:false,verified:true}],
  ['noop',{ok:false,effect:'suspected_noop'}],
 ];
 for(const [name,structuredContent] of cases) await fixture(async({pi,fake,ctx})=>{
  await invoke(pi,ctx,'capture',{pid:11,window_id:22});
  const write=fake.write.bind(fake);
  fake.write=line=>{const m=JSON.parse(line); if(m.method==='tools/call' && m.params.name==='click') {fake.calls.push({name:'click',args:m.params.arguments});queueMicrotask(()=>fake.line(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{content:[],structuredContent}})));} else write(line)};
  const result=await invoke(pi,ctx,'click',{element_index:1});
  assert.match(result.content[0].text,/claim retained.*capture are blocked/i,name);
  const capture=await invoke(pi,ctx,'capture',{pid:11,window_id:22}); assert.match(capture.content[0].text,/unresolved/,name);
  assert.equal(fake.calls.filter(c=>c.name==='click').length,1,name);
 });
});

test('unverifiable input releases claim so fresh capture can verify', async()=>fixture(async({pi,fake,ctx})=>{
 await invoke(pi,ctx,'capture',{pid:11,window_id:22});
 const write=fake.write.bind(fake);
 fake.write=line=>{ const msg=JSON.parse(line); if(msg.method==='tools/call' && msg.params.name==='click') {fake.calls.push({name:'click',args:msg.params.arguments}); queueMicrotask(()=>fake.line(JSON.stringify({jsonrpc:'2.0',id:msg.id,result:{content:[{type:'text',text:'typed'}],structuredContent:{ok:true,effect:'unverifiable'}}})));} else write(line); };
 const result=await invoke(pi,ctx,'click',{element_index:1});
 assert.match(result.content[0].text,/"decision":"verify_fresh_state"/);
 const capture=await invoke(pi,ctx,'capture',{pid:11,window_id:22}); assert.doesNotMatch(capture.content[0].text,/unresolved/);
 assert.equal(fake.calls.filter(c=>c.name==='click').length,1);
}));

test('confirmed input with appended capture releases claim', async()=>fixture(async({pi,ctx})=>{
 await invoke(pi,ctx,'capture',{pid:11,window_id:22});
 const result=await invoke(pi,ctx,'click',{element_index:1,capture_after:true});
 assert.match(result.content[0].text,/"decision":"done"/);
 const capture=await invoke(pi,ctx,'capture',{pid:11,window_id:22});
 assert.doesNotMatch(capture.content[0].text,/unresolved/);
}));

test("zoom keeps the same session usable for a from_zoom input", async()=>fixture(async({pi,fake,ctx})=>{
 await invoke(pi,ctx,"capture",{pid:11,window_id:22});
 const zoomed=await invoke(pi,ctx,"zoom",{x:0,y:0,w:20,h:20});
 assert.doesNotMatch(zoomed.content[0].text,/stale_target|unresolved/);
 const result=await invoke(pi,ctx,"click",{x:5,y:5,from_zoom:true});
 assert.match(result.content[0].text,/"ok":true/);
 const click=fake.calls.find(c=>c.name==="click");
 assert.equal(click.args.from_zoom,true);
}));

test("approval wait does not hold desktop lock and changed desktop invalidates old capture", async()=>fixture(async({pi,fake,ctx})=>{
 await invoke(pi,ctx,"capture",{pid:11,window_id:22});
 let release, started; const waiting=new Promise(r=>{started=r});
 ctx.ui.confirm=()=>new Promise(r=>{release=r;started()});
 const pending=invoke(pi,ctx,"click",{element_index:1}); await waiting;
 const other=context(); other.sessionManager.getSessionId=()=>"session-b";
 const captured=await invoke(pi,other,"capture",{pid:11,window_id:22}); assert.ok(captured.content.some(c=>c.type==="image"));
 release(true); const result=await pending;
 assert.match(result.content[0].text,/stale_target/); assert.equal(fake.calls.filter(c=>c.name==="click").length,0);
}));
