import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, copyFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { ForgeLedger } from '../src/forge/ledger.ts';
import { portableWorkflowState, saveProjectWorkflowFile, listProjectWorkflowFiles, withProjectWriter } from '../src/forge/workflows/project-workflow-files.ts';
import { renderPlan } from '../src/forge/workflows/plan-file.ts';
import { patchOriginal } from '../src/forge/workflows/project-work.ts';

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
  assert.throws(()=>saveProjectWorkflowFile(root,item,index),/newer original edits/);
  copyFileSync(file,file+'.md');
  assert.throws(()=>patchOriginal(root,index,{...ref(),stopPoint:'conflict'}),/duplicate/);
  unlinkSync(file+'.md');
  writeFileSync(file,readFileSync(file,'utf8')+'external');
  assert.throws(()=>saveProjectWorkflowFile(root,item,index),/externally edited|newer original edits/);
  assert.match(readFileSync(file,'utf8'),/external$/);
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
