import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createProjectDocument, updateProjectDocument, queryProject, archiveProjectDocuments, validateProjectDocument } from '../src/forge/workflows/project-work.ts';
import { saveProjectWorkflowFile, portableDynamic, portableTemplate, portableWorkflowState } from '../src/forge/workflows/project-workflow-files.ts';

function fixture(t) { const root = mkdtempSync(path.join(tmpdir(), 'forge-document-')); t.after(() => rmSync(root, { recursive:true, force:true })); return root; }
const show = (root, ref) => queryProject(root, undefined, { path: ref.path, status:'all', detail:true }).items[0];

test('free text section syntax round-trips alongside completed tasks', t => {
  const root=fixture(t), goal='First\n\n## Notes\n\nSecond';
  for (const target of [undefined,'custom.md']) {
    const ref=createProjectDocument(root,undefined,{kind:'plan',title:'p',path:target,definition:{goal,context:'Context\n\n## details',approach:'Approach\n\n## notes',risks:'Risk\n\n## details',tasks:[{text:'task',done:true,evidence:['proof']}]}});
    const item=show(root,ref).item;
    assert.equal(item.definition.goal,goal); assert.equal(item.definition.context,'Context\n\n## details'); assert.equal(item.definition.risks,'Risk\n\n## details');
    assert.equal(item.notes.marks[0].done,true); assert.deepEqual(item.notes.marks[0].evidence,['proof']);
  }
});

test('crew evidence-only changes preserve completion and completed updates clear pending', t => {
  const root=fixture(t);
  let ref=createProjectDocument(root,undefined,{kind:'crew',title:'c',definition:{tasks:[{id:'one',description:'task',done:true,evidence:['old']}]}});
  ref=updateProjectDocument(root,undefined,ref,{notes:{closed:true,results:['accepted']}});
  ref=updateProjectDocument(root,undefined,ref,{definition:{tasks:[{id:'one',evidence:['updated']}]}});
  let item=show(root,ref).item; assert.equal(ref.status,'completed'); assert.deepEqual(item.notes.results,['accepted']);
  ref=updateProjectDocument(root,undefined,ref,{definition:{tasks:[{id:'one',description:'new task',done:true,evidence:['new']}]},notes:{closed:true,results:['new acceptance']}});
  item=show(root,ref).item; assert.equal(ref.status,'completed'); assert.deepEqual(item.pending,[]);
});

test('structured drafts preserve identity, multiline tasks, records and partial edits', t => {
  const root = fixture(t);
  const plan = createProjectDocument(root, undefined, { kind:'plan', title:'Plan', definition:{ goal:'目标', tasks:[{ id:'one', text:'one\nmore', done:true, evidence:['receipt'] }, {text:'two'}] } });
  let row = show(root, plan); assert.equal(row.item.notes.marks[0].id, 'one'); assert.deepEqual(row.item.notes.marks[0].evidence, ['receipt']);
  const file = path.join(root,plan.path); writeFileSync(file, readFileSync(file,'utf8').replace('## 风险','## 自由正文\n\nKeep this\n\n## 风险'));
  row = show(root,plan);
  const edited = updateProjectDocument(root, undefined, row, { definition:{ tasks:[{id:'one',text:'changed\nnew'}] }, notes:{stopPoint:'continue'} });
  row = show(root,edited); assert.equal(row.item.notes.marks[0].done,false); assert.deepEqual(row.item.notes.marks[0].evidence,[]); assert.equal(row.item.notes.marks[1].text,'two'); assert.match(readFileSync(file,'utf8'), /Keep this/);
  assert.throws(() => updateProjectDocument(root, undefined, plan, {notes:{stopPoint:'stale'}}), /changed/);
  assert.throws(() => updateProjectDocument(root, undefined, edited, {notes:{closed:true}}), /completed tasks and acceptance evidence/);
  const done = updateProjectDocument(root, undefined, edited, {definition:{tasks:[{id:'one',done:true},{id:row.item.notes.marks[1].id,done:true}]}});
  const closed = updateProjectDocument(root, undefined, done, {notes:{closed:true,results:['reviewed evidence']}});
  assert.equal(archiveProjectDocuments(root,undefined,[closed])[0].status,'archived');
});

test('one patch preserves new task evidence and explicit closure, and rejects incomplete closure', t => {
  const root = fixture(t);
  const plan = createProjectDocument(root, undefined, {kind:'plan',title:'combined',definition:{tasks:[]}});
  const saved = updateProjectDocument(root, undefined, plan, {definition:{tasks:[{text:'new task',done:true,evidence:['task proof']}]},notes:{closed:true,results:['acceptance proof']}});
  const row = show(root,saved);
  assert.equal(saved.status,'completed');
  assert.equal(row.item.notes.marks[0].done,true);
  assert.deepEqual(row.item.notes.marks[0].evidence,['task proof']);
  assert.equal(row.item.notes.closed,true);
  assert.deepEqual(row.item.notes.results,['acceptance proof']);
  const before = readFileSync(path.join(root,saved.path),'utf8');
  assert.throws(() => updateProjectDocument(root,undefined,saved,{definition:{tasks:[{text:'unfinished'}]},notes:{closed:true,results:['proof']}}),/completed tasks and acceptance evidence/);
  assert.equal(readFileSync(path.join(root,saved.path),'utf8'),before);
  const reopened = updateProjectDocument(root,undefined,saved,{definition:{tasks:[{text:'next'}]}});
  assert.equal(show(root,reopened).status,'open');
  assert.deepEqual(show(root,reopened).item.notes.results,[]);
});

test('non-scope changes preserve closure; scope edits keep newly supplied evidence', t => {
  const root = fixture(t);
  let ref = createProjectDocument(root,undefined,{kind:'plan',title:'p',definition:{goal:'old',tasks:[{id:'one',text:'work',done:true,evidence:['old']}]}});
  ref = updateProjectDocument(root,undefined,ref,{notes:{closed:true,results:['accepted']}});
  const rev = ref.revision;
  ref = updateProjectDocument(root,undefined,ref,{notes:{stopPoint:'later'}});
  assert.equal(ref.revision,rev); assert.equal(ref.status,'completed');
  ref = updateProjectDocument(root,undefined,ref,{definition:{risks:'risk'}});
  assert.equal(ref.status,'completed'); assert.deepEqual(show(root,ref).item.notes.results,['accepted']);
  ref = updateProjectDocument(root,undefined,ref,{definition:{goal:'new',tasks:[{id:'one',done:true,evidence:['new proof']},{text:'added',done:true,evidence:['added proof']}]},notes:{closed:true,results:['new acceptance']}});
  const item = show(root,ref).item;
  assert.equal(ref.status,'completed'); assert.deepEqual(item.notes.marks.map(m=>m.evidence),[['new proof'],['added proof']]);
  assert.deepEqual(item.notes.results,['new acceptance']);
});

test('hand-edited cooperation tasks invalidate only affected evidence and close state', t => {
  const root = fixture(t);
  for (const kind of ['crew','swarm']) for (const [from,to] of [['first','changed'],['criterion','new criterion']]) {
    let ref = createProjectDocument(root,undefined,{kind,title:kind,definition:{tasks:[{id:'one',description:'first',agent:'a',dependencies:[],acceptance:['criterion'],done:true,evidence:['proof']},{id:'two',description:'second',agent:'b',dependencies:[],acceptance:[],done:true,evidence:['other']} ]}});
    ref = updateProjectDocument(root,undefined,ref,{notes:{closed:true,results:['accepted']}});
    const file=path.join(root,ref.path), raw=readFileSync(file,'utf8');
    writeFileSync(file,raw.replace(from,to));
    const item=show(root,ref).item;
    assert.equal(item.notes.closed,undefined); assert.deepEqual(item.notes.results,[]);
    assert.deepEqual(item.definition.tasks[0].evidence,[]); assert.equal(item.definition.tasks[0].done,false);
    assert.deepEqual(item.definition.tasks[1].evidence,['other']);
  }
});

test('changing a completed managed Goal invalidates document completion, not the old record', t => {
  const root = fixture(t);
  const [goal] = portableWorkflowState({object:'managed',goal:{id:'goal',description:'old target',completed:true}});
  const ref = saveProjectWorkflowFile(root,goal,undefined);
  assert.equal(show(root,ref).status,'completed');
  const updated = updateProjectDocument(root,undefined,show(root,ref),{definition:{description:'new target'}});
  const row = show(root,updated);
  assert.equal(row.status,'open'); assert.deepEqual(row.item.progress,[]);
  assert.match(archiveProjectDocuments(root,undefined,[updated])[0].error,/not completed/);
  assert.deepEqual(goal.progress,['目标已核实完成']);
});

test('manual cooperation objective and task removal invalidate completion', t => {
  const root = fixture(t);
  for (const kind of ['crew','swarm']) for (const edit of ['objective','remove']) {
    let ref = createProjectDocument(root,undefined,{kind,title:'work',definition:{objective:'old objective',tasks:[{id:'a',description:'first',agent:'',dependencies:[],acceptance:[]},{id:'b',description:'second',agent:'',dependencies:[],acceptance:[]}]}});
    ref = updateProjectDocument(root,undefined,ref,{notes:{closed:true,results:['old acceptance']}});
    const file = path.join(root,ref.path), raw=readFileSync(file,'utf8');
    writeFileSync(file,edit === 'objective' ? raw.replace('old objective','new objective') : raw.replace(/^- b: second[^\n]*\n/m,''));
    const row = show(root,ref); assert.equal(row.status,'open'); assert.equal(row.item.notes.closed,undefined); assert.deepEqual(row.item.notes.results,[]);
    assert.match(archiveProjectDocuments(root,undefined,[row])[0].error,/not completed/);
  }
});

test('crew and swarm drafts keep sources, dependencies, evidence and archive only selected completed work', t => {
  const root = fixture(t);
  for (const kind of ['crew','swarm']) {
    let ref = createProjectDocument(root, undefined, { kind,title:'same', definition:{objective:'目标\n范围',tasks:[{id:'a',description:'first\nstep',agent:'',dependencies:[],acceptance:[],done:true,evidence:['proof']},{id:'b',description:'second',agent:'worker',dependencies:['a'],acceptance:[],wave:2}]}, notes:{work:{sources:[{kind:'file',id:'spec',task:'a'}]}} });
    let row = show(root,ref); assert.equal(row.item.definition.tasks[0].description,'first\nstep'); assert.equal(row.item.notes.work.sources[0].id,'spec');
    ref = updateProjectDocument(root, undefined, ref, {definition:{tasks:[{id:'b',agent:'other'}]}}); row = show(root,ref); assert.deepEqual(row.item.definition.tasks[0].evidence,['proof']); assert.equal(row.item.definition.tasks[1].agent,'other');
    assert.match(archiveProjectDocuments(root,undefined,[ref])[0].error,/not completed/);
    ref = updateProjectDocument(root,undefined,ref,{notes:{closed:true}}); assert.equal(archiveProjectDocuments(root,undefined,[ref])[0].status,'archived');
  }
  assert.equal(queryProject(root,undefined,{status:'archived'}).items.length,2);
});

test('Dynamic and template validate without restoring redacted bindings and source Goal is not mirrored', t => {
  const root = fixture(t);
  const program = {v:1,limits:{steps:3,parallel:1,attempts:2,seconds:60},body:[{id:'one',op:'check',ref:'verify'}],final:['verify']};
  const template = {v:1,name:'template',program,parameters:{}};
  const revision = createHash('sha256').update(JSON.stringify(template)).digest('hex');
  for (const item of [portableDynamic('d','rev',program,{roles:['worker'],checks:{verify:{entry:'private'}}}), portableTemplate(revision,template)]) {
    const saved = saveProjectWorkflowFile(root,item,undefined), row = show(root,saved);
    assert.equal(validateProjectDocument(root,row).valid,true);
  }
  for (const [id, bad] of [['missing',{v:1}],['final',{...program,final:['unknown']}]]) {
    const saved = saveProjectWorkflowFile(root,portableDynamic(id,'rev',bad,{checks:{verify:{}}}),undefined);
    const result = validateProjectDocument(root,show(root,saved));
    assert.equal(result.valid,false); assert.match(result.errors.join(' '),/final/);
  }
  for (const [id, body] of [['empty-step',[null]],['bad-ref',[{id:'a',op:'check',ref:'missing'}]],['nested',[{id:'a',op:'parallel',branches:{left:[{}]}}]]]) {
    const ref = saveProjectWorkflowFile(root,portableDynamic(id,'rev',{...program,body},{checks:{verify:{}}}),undefined);
    assert.match(validateProjectDocument(root,show(root,ref)).errors.join(' '), /body\[0\]/);
  }
  const budget = createProjectDocument(root,undefined,{kind:'goal',title:'Goal',definition:{description:'budget',maxTurns:2}});
  const file = path.join(root,budget.path);
  writeFileSync(file,readFileSync(file,'utf8').replace(/"maxTurns":\s*2/,'"maxTurns": -1'));
  assert.match(validateProjectDocument(root,show(root,budget)).errors.join(' '), /maxTurns/);
  const badTemplate = saveProjectWorkflowFile(root,portableTemplate('bad',template),undefined);
  assert.match(validateProjectDocument(root,show(root,badTemplate)).errors.join(' '),/revision digest/);
  assert.deepEqual(portableWorkflowState({object:'x',goal:{description:'g',sourceDocument:{path:'original'}}}),[]);
});

test('query searches document content and lists source and progress without writes', t => {
  const root = fixture(t);
  const ref = createProjectDocument(root,undefined,{kind:'plan',title:'same',definition:{tasks:[{text:'uniquetask',done:true}]},notes:{work:{sources:[{kind:'file',id:'spec-only'}]}}});
  const file = path.join(root,ref.path);
  writeFileSync(file,readFileSync(file,'utf8').replace('## 风险','## 附加正文\n\nindependent-prose\n\n## 风险'));
  const before = readFileSync(file,'utf8');
  for (const search of ['uniquetask','spec-only','independent-prose']) {
    const result = queryProject(root,undefined,{search,status:'all'});
    assert.equal(result.total,1); assert.deepEqual(result.items[0].sources,[{kind:'file',id:'spec-only'}]);
    assert.deepEqual(result.items[0].progress,['[x] uniquetask']);
  }
  assert.equal(readFileSync(path.join(root,ref.path),'utf8'),before);
});

test('goal draft retains budget fields and follows explicit moved original', t => {
  const root = fixture(t); let ref = createProjectDocument(root,undefined,{kind:'goal',title:'Goal',definition:{description:'target',maxTurns:3,stopConditions:['stop']}});
  renameSync(path.join(root,ref.path),path.join(root,'moved.md'));
  ref = show(root,{path:'moved.md'}); const updated = updateProjectDocument(root,undefined,ref,{definition:{description:'new target'}});
  assert.equal(updated.path,'moved.md'); assert.equal(show(root,updated).item.definition.maxTurns,3);
});
