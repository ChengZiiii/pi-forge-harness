import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { ForgeLedger, runIdFor, canonicalClaimPath } from '../src/forge/ledger.ts';

function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'forge-ledger-'));
  const file = path.join(dir, 'ledger.sqlite');
  const ledger = new ForgeLedger(file);
  t.after(() => { ledger.close(); rmSync(dir, { recursive: true, force: true }); });
  ledger.createRun({ runId: 'r', project: dir, parentSession: 'parent' });
  const generation = ledger.acquireControl('r', 'owner');
  return { dir, file, ledger, generation };
}
const reservation = (dispatchId, generation, taskId = dispatchId) => ({ runId: 'r', taskId, attempt: 1, dispatchId, generation });

test('receipt delivery, acceptance and resource stopping remain separate', t => {
  const {dir, file, ledger:l, generation:g} = fixture(t);
  const claim = [{path:dir, mode:'write'}];
  l.reserve(reservation('d',g),claim); l.bind('d',g,'child'); l.start('d',g);
  assert.throws(() => l.recordResult('d',g,'wrong','receipt','result'), /child mismatch/);
  assert.equal(l.recordResult('d',g,'child','receipt','result'),true);
  assert.equal(l.recordResult('d',g,'child','receipt','result'),false);
  assert.throws(() => l.recordResult('d',g,'child','receipt','other'), /collision/);
  assert.throws(() => l.accept('d',g,['checked']),/confirmed stop/);
  assert.throws(() => l.reserve(reservation('e',g),claim),/conflict/);
  const observer = new ForgeLedger(file); assert.equal(observer.openRun({runId:'r',project:dir,parentSession:'parent'}),g);
  assert.equal(observer.pending('r').length,1); assert.throws(() => observer.ack('receipt','r'),/control/); observer.close();
  l.queueWake('r',g,'goal:target:receipt');
  assert.equal(l.ack('receipt','r'),true); assert.equal(l.ack('receipt','r'),false);
  assert.equal(l.getWake('r','goal:target:receipt')?.state,'pending');
  l.confirmStopped('d'); l.accept('d',g,['checked']); l.reserve(reservation('e',g),claim);
});

test('recovery fences old writes, retains old result as fact and preserves locks', t => {
  const {dir,file,ledger:l,generation:g} = fixture(t);
  l.reserve(reservation('d',g),[{path:dir,mode:'write'}]); l.bind('d',g,'child'); l.start('d',g);
  l.queueWake('r',g,'w'); assert.equal(l.claimWake('r',g,'w'),true);
  const next = new ForgeLedger(file);
  assert.throws(() => next.acquireControl('r','other'),/controlled/);
  const g2 = next.recoverControl('r','owner',g,'other','verified process exit');
  assert.throws(() => l.reserve(reservation('x',g),[{path:dir,mode:'read'}]),/stale|control/);
  assert.throws(() => l.settleWake('r',g,'w'),/stale|control/);
  assert.equal(l.recordResult('d',g,'child','old-receipt','fact'),true);
  assert.equal(l.recordResult('d',g,'child','old-receipt','fact'),false);
  assert.equal(next.pending('r').length,0); assert.equal(next.getAttempt('d').state,'unknown');
  assert.throws(() => next.reserve(reservation('x',g2),[{path:dir,mode:'write'}]),/conflict/);
  assert.deepEqual(next.pendingWakes('r'),[]); assert.deepEqual(next.getWake('r','w'),{state:'claimed',generation:g});
  assert.equal(next.claimWake('r',g2,'w'),false); assert.equal(next.settleWake('r',g2,'w'),false);
  next.close();
});

test('reopened controller enumerates only its unresolved observations and preserves deadlines', t => {
  const {dir,file,ledger:l,generation:g} = fixture(t);
  l.reserve(reservation('d',g),[{path:dir,mode:'write'}]); l.bind('d',g,'child'); l.start('d',g);
  l.recordResult('d',g,'child','receipt','result'); l.retainForObservation('d','unverified writer',1000);
  l.createRun({runId:'other',project:dir,parentSession:'other'});
  const other = l.acquireControl('other','other-owner');
  const separate = mkdtempSync(path.join(tmpdir(),'forge-other-')); t.after(()=>rmSync(separate,{recursive:true,force:true}));
  l.reserve({runId:'other',taskId:'other',attempt:1,dispatchId:'other-d',generation:other},[{path:separate,mode:'write'}]);
  l.retainForObservation('other-d','other run',1000);
  l.releaseControl('r','owner',g);
  const next = new ForgeLedger(file); const g2 = next.acquireControl('r','new-owner');
  assert.throws(()=>l.pendingObservationIds('r'),/control/);
  assert.deepEqual(next.pendingObservationIds('r'),['d']);
  assert.equal(next.observation('d',60999).state,'unknown');
  assert.equal(next.observation('d',61000).state,'blocked');
  assert.throws(()=>next.reserve(reservation('x',g2),[{path:dir,mode:'write'}]),/conflict/);
  next.confirmStopped('d','independent verification');
  assert.deepEqual(next.pendingObservationIds('r'),[]); next.close();
});

test('unknown times out without unlocking and path aliases overlap', t => {
  const {dir,ledger:l,generation:g} = fixture(t);
  const target=path.join(dir,'target'); mkdirSync(target); const alias=path.join(dir,'alias'); symlinkSync(target,alias,'junction');
  l.reserve(reservation('a',g),[{path:target,mode:'read'}]); l.reserve(reservation('b',g),[{path:path.join(alias,'child'),mode:'read'}]);
  assert.throws(()=>l.reserve(reservation('c',g),[{path:path.join(alias,'child'),mode:'write'}]),/conflict/);
  assert.equal(l.observeUnknown('a',1000),'unknown'); assert.equal(l.observeUnknown('a',61000),'blocked');
  assert.throws(()=>l.reserve(reservation('c',g),[{path:target,mode:'write'}]),/conflict/);
});

test('generation change settles consumed claimed receipts but preserves ambiguous claims', t => {
  const {dir,ledger:l,generation:g} = fixture(t);
  l.reserve(reservation('d',g),[{path:dir,mode:'read'}]); l.bind('d',g,'child'); l.start('d',g);
  l.recordResult('d',g,'child','receipt','result'); l.claimWake('r',g,'receipt'); l.ack('receipt','r');
  l.queueWake('r',g,'ambiguous'); l.claimWake('r',g,'ambiguous');
  const g2 = l.advanceGeneration('r',g);
  assert.equal(l.getWake('r','receipt').state,'settled');
  assert.deepEqual(l.getWake('r','ambiguous'),{state:'claimed',generation:g});
  assert.equal(l.claimWake('r',g2,'ambiguous'),false);
});

test('wake claim status and release are fenced and idempotent', t => {
  const {file,ledger:l,generation:g} = fixture(t);
  assert.equal(l.getWake('r','wake'),undefined);
  assert.equal(l.queueWake('r',g,'wake'),true);
  assert.deepEqual(l.getWake('r','wake'),{state:'pending',generation:null});
  assert.equal(l.claimWake('r',g,'wake'),true);
  assert.deepEqual(l.getWake('r','wake'),{state:'claimed',generation:g});
  const observer = new ForgeLedger(file);
  assert.throws(()=>observer.releaseWake('r',g,'wake'),/control/);
  assert.deepEqual(observer.getWake('r','wake'),{state:'claimed',generation:g});
  observer.close();
  assert.equal(l.releaseWake('r',g,'wake'),true);
  assert.equal(l.releaseWake('r',g,'wake'),false);
  assert.deepEqual(l.getWake('r','wake'),{state:'pending',generation:null});
  assert.equal(l.claimWake('r',g,'wake'),true);
  assert.equal(l.settleWake('r',g,'wake'),true);
  assert.equal(l.releaseWake('r',g,'wake'),false);
  assert.deepEqual(l.getWake('r','wake'),{state:'settled',generation:g});
});

test('tasks and checkpoints survive reopen with immutable deduplication', t => {
  const {file,ledger:l,generation:g} = fixture(t);
  l.defineTask('r',g,'t','definition'); l.defineTask('r',g,'t','definition');
  assert.throws(()=>l.defineTask('r',g,'t','other'),/collision/);
  l.checkpoint('r',g,'t','cp','value'); l.checkpoint('r',g,'t','cp','value');
  assert.throws(()=>l.checkpoint('r',g,'t','cp','other'),/collision/);
  const o=new ForgeLedger(file); assert.equal(o.getTask('r','t'),'definition'); assert.equal(o.getCheckpoint('r','t','cp'),'value'); o.close();
});

test('two processes compete for the same run', async t => {
  const dir=mkdtempSync(path.join(tmpdir(),'forge-race-')); const file=path.join(dir,'ledger.sqlite');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const setup=new ForgeLedger(file); setup.createRun({runId:'r',project:dir,parentSession:'p'}); setup.close();
  const moduleUrl=JSON.stringify(new URL('../src/forge/ledger.ts',import.meta.url).href);
  const code=`import {ForgeLedger} from ${moduleUrl}; const l=new ForgeLedger(process.argv[1]); process.stdout.write('ready\\n'); process.stdin.once('data',()=>{try{l.acquireControl('r',process.argv[2]); process.stdout.write('won\\n')}catch(e){process.stdout.write('lost\\n')} l.close()})`;
  const children=['one','two'].map(owner=>spawn(process.execPath,['--input-type=module','-e',code,file,owner],{stdio:['pipe','pipe','pipe']}));
  const results=children.map(c=>new Promise((resolve,reject)=>{let out='',err=''; c.stdout.on('data',b=>{out+=b; if(out.includes('ready\n')&&!c.sent){c.sent=true; if(children.every(x=>x.sent)) for(const x of children)x.stdin.end('go');}}); c.stderr.on('data',b=>err+=b); c.on('error',reject); c.on('exit',code=>code===0?resolve(out):reject(new Error(err)));}));
  const out=await Promise.all(results); assert.equal(out.filter(s=>s.includes('won')).length,1); assert.equal(out.filter(s=>s.includes('lost')).length,1);
});

test('handoff moves a workflow object to the target session run and rejects occupied targets', t => {
  const {dir,ledger:l,generation:g}=fixture(t);
  l.workflowBind('r',g,'parent','plan',JSON.stringify({session:'parent',object:'plan',generation:0}));
  const target=runIdFor(dir,'target');
  l.handoffWorkflow('r',g,'parent','plan',JSON.stringify({session:'parent',object:'plan',generation:0}),'target',JSON.stringify({session:'target',object:'plan',generation:1}));
  assert.deepEqual(l.workflowSnapshot('r',g,'parent'),[]);
  assert.equal(l.openRun({runId:target,project:dir,parentSession:'target'}),0);
  const gt=l.acquireControl(target,'target-owner');
  assert.deepEqual(l.workflowSnapshot(target,gt,'target'),[JSON.stringify({session:'target',object:'plan',generation:1})]);
  assert.throws(()=>l.handoffWorkflow('r',g,'parent','plan',JSON.stringify({session:'parent',object:'plan',generation:0}),'target',JSON.stringify({session:'target',object:'plan',generation:1})),/stale or missing/);
  l.workflowBind('r',g,'parent','plan2',JSON.stringify({session:'parent',object:'plan2',generation:0}));
  assert.throws(()=>l.handoffWorkflow('r',g,'parent','plan2',JSON.stringify({session:'parent',object:'plan2',generation:0}),'target',JSON.stringify({session:'target',object:'plan',generation:1})),/handoff state mismatch/);
  l.workflowBind(target,gt,'target','plan2',JSON.stringify({session:'target',object:'plan2',generation:0}));
  assert.throws(()=>l.handoffWorkflow('r',g,'parent','plan2',JSON.stringify({session:'parent',object:'plan2',generation:0}),'target',JSON.stringify({session:'target',object:'plan2',generation:1})),/already has workflow object/);
  assert.equal(l.workflowSnapshot('r',g,'parent').length,1);
  assert.throws(()=>l.handoffWorkflow('r',g,'parent','plan2',JSON.stringify({session:'parent',object:'plan2',generation:0}),'parent',JSON.stringify({session:'parent',object:'plan2',generation:1})),/invalid handoff target/);
});

test('Windows case, trailing, parent-child and worktree path coordination', t => {
  const {dir,ledger:l,generation:g}=fixture(t);
  const project=path.join(dir,'Project'), sub=path.join(project,'Sub');
  mkdirSync(sub,{recursive:true});
  assert.equal(canonicalClaimPath(sub), canonicalClaimPath(sub+path.sep));
  assert.equal(canonicalClaimPath(sub), canonicalClaimPath(path.join(dir,'OTHER','..','Project','Sub','.')));
  if (process.platform==='win32') {
    assert.equal(canonicalClaimPath(sub), canonicalClaimPath(path.join(dir.toUpperCase(),'PROJECT','SUB')));
    assert.equal(canonicalClaimPath(sub), canonicalClaimPath(path.join(dir,'PROJECT','SUB')));
  }
  l.reserve(reservation('pw',g),[{path:project,mode:'write'}]);
  assert.throws(()=>l.reserve(reservation('cw',g),[{path:path.join(sub,'a.txt'),mode:'write'}]),/conflict/);
  l.notStarted('pw',g);
  l.reserve(reservation('pr',g),[{path:project,mode:'read'}]);
  assert.throws(()=>l.reserve(reservation('cw2',g),[{path:path.join(sub,'a.txt'),mode:'write'}]),/conflict/);
  l.reserve(reservation('cr',g),[{path:path.join(sub,'b.txt'),mode:'read'}]);
  l.notStarted('pr',g); l.notStarted('cr',g);
  l.reserve(reservation('sibling',g),[{path:path.join(dir,'Other','x.txt'),mode:'write'}]);
  const repo=path.join(dir,'repo'), wt=path.join(dir,'wt');
  mkdirSync(repo); spawnSync('git',['init',repo],{windowsHide:true});
  writeFileSync(path.join(repo,'a.txt'),'x');
  spawnSync('git',['-C',repo,'add','.'],{windowsHide:true});
  const commit=spawnSync('git',['-C',repo,'-c','user.email=fixture@test','-c','user.name=fixture','commit','-m','init'],{encoding:'utf8',windowsHide:true});
  assert.equal(commit.status,0,commit.stderr);
  const add=spawnSync('git',['-C',repo,'worktree','add',wt],{encoding:'utf8',windowsHide:true});
  assert.equal(add.status,0,add.stderr);
  assert.notEqual(canonicalClaimPath(path.join(repo,'a.txt')), canonicalClaimPath(path.join(wt,'a.txt')));
  l.reserve(reservation('repo-w',g),[{path:path.join(repo,'a.txt'),mode:'write'}]);
  assert.doesNotThrow(()=>l.reserve(reservation('wt-w',g),[{path:path.join(wt,'a.txt'),mode:'write'}]));
});

test('reported writer keeps claims through blocked observation until independent stop confirmation', t => {
  const {dir,file,ledger:l,generation:g}=fixture(t);
  const path1=path.join(dir,'late.txt');
  l.reserve(reservation('late',g),[{path:path1,mode:'write'}]);
  l.bind('late',g,'child-late'); l.start('late',g);
  assert.equal(l.recordResult('late',g,'child-late','receipt-late','done'),true);
  l.retainForObservation('late','shell command may still write',1000);
  assert.equal(l.observation('late',60999).state,'unknown');
  assert.equal(l.observation('late',61000).state,'blocked');
  assert.throws(()=>l.reserve(reservation('next',g),[{path:path1,mode:'write'}]),/conflict/);
  const reopened=new ForgeLedger(file);
  try {
    assert.equal(reopened.getAttempt('late').state,'reported');
    assert.equal(reopened.getAttempt('late').stopped,0);
  } finally { reopened.close(); }
  l.confirmStopped('late','process tree exited and file quiesced');
  assert.doesNotThrow(()=>l.reserve(reservation('next',g),[{path:path1,mode:'write'}]));
});
