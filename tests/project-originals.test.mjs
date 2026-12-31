import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, copyFileSync, unlinkSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { ForgeLedger } from '../src/forge/ledger.ts';
import { portableWorkflowState, saveProjectWorkflowFile, listProjectWorkflowFiles, withProjectWriter } from '../src/forge/workflows/project-workflow-files.ts';
import { renderPlan, tickTask, transitionStatus } from '../src/forge/workflows/plan-file.ts';
import { createHash } from 'node:crypto';
import { archivePlans, patchOriginal, queryProject, verifyOriginalScope, updateProjectDocument } from '../src/forge/workflows/project-work.ts';

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'forge-original-'));
  const ledger = new ForgeLedger(join(root, 'ledger.sqlite'));
  t.after(() => { ledger.close(); rmSync(root, { recursive: true, force: true }); });
  const index = ledger.workflowFileIndex(root);
  const [item] = portableWorkflowState({object:'a', plan:renderPlan({goal:'a',context:'a',approach:'a',tasks:['a','b'],risks:'r',acceptance:['yes']}, 'now')});
  const {path} = saveProjectWorkflowFile(root,item,index);
  const ref = () => ({path,digest:listProjectWorkflowFiles(root).find(f=>f.path===path)?.digest});
  return {root,index,item,ref,file:join(root,path)};
}

test('two OS processes contend for one identity; stale writers and conflicting paths cannot overwrite', t => {
  const {root,index,item,ref,file} = setup(t), old = ref();
  const child = () => spawnSync(process.execPath, ['--input-type=module','-e', `
    import { patchOriginal } from './src/forge/workflows/project-work.ts';
    import { ForgeLedger } from './src/forge/ledger.ts';
    import { join } from 'node:path';
    const root = process.argv[1], ledger = new ForgeLedger(join(root,'ledger.sqlite'));
    try { patchOriginal(root, ledger.workflowFileIndex(root), {...JSON.parse(process.argv[2]), stopPoint:'winner'}); }
    catch(e) { console.log(String(e)); process.exitCode=1; } finally { ledger.close(); }
  `, root,JSON.stringify(old)],{encoding:'utf8',timeout:15000});
  withProjectWriter(root,item,()=>assert.match(child().stdout,/already in progress/));
  const result=child(); assert.equal(result.status,0,result.stderr);
  assert.throws(()=>patchOriginal(root,index,{...old,stopPoint:'loser'}),/changed/);
  assert.match(readFileSync(file,'utf8'),/winner/);
  saveProjectWorkflowFile(root,item,index);
  assert.match(readFileSync(file,'utf8'),/winner/);
  copyFileSync(file,file+'.md');
  assert.throws(()=>patchOriginal(root,index,{...ref(),stopPoint:'conflict'}),/duplicate/);
  unlinkSync(file+'.md');
  writeFileSync(file,readFileSync(file,'utf8')+'external');
  assert.throws(()=>saveProjectWorkflowFile(root,item,index),/externally edited|newer original edits/);
  assert.match(readFileSync(file,'utf8'),/external$/);
});

test('title and risks survive a managed progress save with no prior progress', t => {
  const {root,index,item,ref} = setup(t);
  let saved = updateProjectDocument(root,index,ref(),{title:'new title'});
  saved = updateProjectDocument(root,index,saved,{definition:{risks:'new risk'}});
  assert.equal(saved.revision,item.revision);
  const next=structuredClone(item); next.notes.marks[0].done=true; next.notes.marks[0].evidence=['receipt'];
  saveProjectWorkflowFile(root,next,index);
  const row=listProjectWorkflowFiles(root)[0].item;
  assert.equal(row.title,'new title'); assert.equal(row.definition.risks,'new risk'); assert.deepEqual(row.notes.marks[0].evidence,['receipt']);
});

test('document stop point and progress preserve managed revision and merge later receipt', t => {
  const {root,index,item,ref} = setup(t);
  const saved = updateProjectDocument(root,index,ref(),{title:'new title',notes:{stopPoint:'resume'}});
  assert.equal(saved.revision,item.revision);
  const next=structuredClone(item); next.notes.marks[1].done=true; next.notes.marks[1].evidence=['managed receipt'];
  saveProjectWorkflowFile(root,next,index,true);
  const result=listProjectWorkflowFiles(root)[0].item;
  assert.equal(result.notes.stopPoint,'resume'); assert.deepEqual(result.notes.marks[1].evidence,['managed receipt']);
});

test('interruption between file and index is recoverable by exact digest, no replay', t=>{
  const {root,index,ref,file}=setup(t);
  const fault={get:index.get,put(){throw Error('interrupted')}};
  assert.throws(()=>patchOriginal(root,fault,{...ref(),task:'task-2',done:true,evidence:'receipt'}),/file saved, index failed/);
  const raw=readFileSync(file,'utf8');
  for(let i=0;i<2;i++) patchOriginal(root,index,ref(),true);
  assert.equal(index.get('plan','a').content,raw);
  assert.deepEqual(listProjectWorkflowFiles(root)[0].item.notes.marks[1].evidence,['receipt']);
  const before=ref(); unlinkSync(file);
  assert.throws(()=>patchOriginal(root,index,{...before,stopPoint:'lost'}),/missing/);
});

test('progress and stop point preserve scope and merge later receipt without overwriting conflicts', t => {
  const {root,index,item,ref,file} = setup(t);
  const before = ref();
  writeFileSync(file, readFileSync(file,'utf8').replace('## 风险','## 额外说明\n\nManually maintained note\n\n## 风险'));
  const edited = ref();
  patchOriginal(root,index,{...edited,task:'task-1',done:true,stopPoint:'continue second'});
  verifyOriginalScope(root,index,item);
  const next = structuredClone(item);
  next.notes.marks[1].done = true;
  next.notes.marks[1].evidence = ['receipt'];
  saveProjectWorkflowFile(root,next,index);
  const current = listProjectWorkflowFiles(root)[0].item;
  assert.deepEqual(current.notes.marks.map(m => m.done),[true,true]);
  assert.deepEqual(current.notes.marks[1].evidence,['receipt']);
  assert.equal(current.notes.stopPoint,'continue second');
  assert.match(readFileSync(file,'utf8'),/Manually maintained note/);
  assert.throws(()=>patchOriginal(root,index,{...before,stopPoint:'stale'}),/changed/);
  const raw = readFileSync(file,'utf8');
  writeFileSync(file,raw.replace('a <!-- task:task-1','changed <!-- task:task-1'));
  assert.throws(()=>verifyOriginalScope(root,index,item),/changed task/);
});

test('explicit moved path can be located and edited without recreating the old file', t => {
  const {root,index,item,ref,file} = setup(t), old = ref(), moved = 'moved-plan.md';
  renameSync(file, join(root,moved));
  const found = queryProject(root, undefined, {path:moved,status:'all',detail:true});
  assert.equal(found.items.length,1);
  const receipt = patchOriginal(root,index,{path:moved,digest:found.items[0].digest,stopPoint:'after move'});
  assert.equal(receipt.path,moved);
  verifyOriginalScope(root,index,item);
  const next=structuredClone(item); next.notes.marks[1].done=true; next.notes.marks[1].evidence=['external path receipt'];
  saveProjectWorkflowFile(root,next,index);
  assert.match(readFileSync(join(root,moved),'utf8'),/after move/);
  assert.match(readFileSync(join(root,moved),'utf8'),/external path receipt/);
  assert.throws(()=>readFileSync(join(root,old.path)),/ENOENT/);
  assert.throws(()=>patchOriginal(root,index,{...old,stopPoint:'stale'}),/missing/);
});

test('managed Plan follows a unique unchanged moved original and refuses ambiguity or edits', t => {
  const {root,index,item,ref,file} = setup(t), old = ref(), moved = '.pi/forge/plans/moved.md';
  renameSync(file,join(root,moved));
  copyFileSync(join(root,moved),join(root,'.pi/forge/plans/duplicate.md'));
  assert.throws(()=>verifyOriginalScope(root,index,item),/ambiguous/);
  unlinkSync(join(root,'.pi/forge/plans/duplicate.md'));
  const original = readFileSync(join(root,moved),'utf8');
  writeFileSync(join(root,moved),original.replace('a <!-- task:task-1','changed <!-- task:task-1'));
  assert.throws(()=>verifyOriginalScope(root,index,item),/changed|conflict/);
  writeFileSync(join(root,moved),original.replace('## 风险','## 人工说明\n\nExternal prose\n\n## 风险'));
  const row=queryProject(root,undefined,{path:moved,status:'all'}).items[0];
  patchOriginal(root,undefined,{path:moved,digest:row.digest,task:'task-1',done:true,stopPoint:'resume here'});
  const beforeRead=readFileSync(join(root,moved),'utf8');
  assert.equal(verifyOriginalScope(root,index,item,{readOnly:true}),moved);
  assert.equal(index.get('plan','a').relative,old.path);
  assert.equal(readFileSync(join(root,moved),'utf8'),beforeRead);
  verifyOriginalScope(root,index,item);
  assert.equal(index.get('plan','a').relative,moved);
  const next=structuredClone(item); next.notes.marks[1].done=true; next.notes.marks[1].evidence=['receipt'];
  saveProjectWorkflowFile(root,next,index);
  const content=readFileSync(join(root,moved),'utf8');
  assert.match(content,/receipt/); assert.match(content,/resume here/); assert.match(content,/External prose/); assert.match(content,/\[x\].*a/);
  assert.throws(()=>readFileSync(join(root,old.path)),/ENOENT/);
});

test('explicit moved completed Plan archives without recreating the old path', t => {
  const {root,index,item,ref,file} = setup(t), old = ref();
  const approved = transitionStatus(renderPlan({goal:'a',context:'a',approach:'a',tasks:['a','b'],risks:'r',acceptance:['yes']}, 'now'), 'approved', 'now');
  const closed = transitionStatus(tickTask(tickTask(approved, 1, 'now'), 2, 'now'), 'done', 'now');
  const completion = { digest: createHash('sha256').update(closed).digest('hex'), evidence: [{ criterion: 'yes', pass: true, evidence: 'proof' }], checks: [] };
  const [completed] = portableWorkflowState({ object:'a', plan:closed, planCompletion:completion });
  saveProjectWorkflowFile(root,completed,index);
  const moved = 'moved-completed.md'; renameSync(file,join(root,moved));
  const found = queryProject(root,undefined,{path:moved,status:'all',detail:true}).items[0];
  const result = archivePlans(root,index,[{path:moved,digest:found.digest}])[0];
  assert.equal(result.status,'archived',JSON.stringify(result));
  assert.match(readFileSync(join(root,moved),'utf8'),/归档状态：已归档/);
  assert.throws(()=>readFileSync(join(root,old.path)),/ENOENT/);
  assert.equal(archivePlans(root,index,[{path:moved,digest:found.digest}])[0].unchanged,true);
});

test('structured save rejects missing ids and broken check references without touching valid files', t=>{
  const {root,index,file,item}=setup(t), before=readFileSync(file,'utf8');
  for (const ids of [['task-1'],['task-1','task-1']]) {
    const next=structuredClone(item); next.definition.taskIds=ids;
    assert.throws(()=>saveProjectWorkflowFile(root,next,index),/task/);
  }
  item.definition.checks=[{purpose:'review',task:'gone'}];
  assert.throws(()=>saveProjectWorkflowFile(root,item,index),/task gone/);
  assert.equal(readFileSync(file,'utf8'),before);
});
