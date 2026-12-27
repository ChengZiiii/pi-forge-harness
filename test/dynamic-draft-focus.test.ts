import { it, expect, vi } from 'vitest';
import { createEntryTurns } from '../src/forge/workflows/entry-turn.js';

vi.mock('../src/settings.js', () => ({ workflowChatAllowed: () => true }));
it.each([
  ['failure-success', ['', 'b'], 'b'], ['success-failure', ['a', ''], ''], ['all-failed', ['', ''], ''],
  ['multiple', ['a', 'b'], ''], ['replacement', ['a', 'b'], 'b'], ['duplicate', ['a', 'a'], 'a'],
  ['review', ['a', 'revision'], ''], ['handoff', ['a', 'revision'], ''],
  ['revision-only', ['revision'], ''], ['revision-success', ['revision', 'b'], 'b'],
  ['parallel-review', ['a', 'revision'], ''], ['revision-multiple', ['a', 'revision', 'b'], ''],
  ['revision-retry', ['a', 'revision', 'a'], 'a'],
  ['host-missing', ['a'], ''], ['host-object', ['a'], ''], ['host-retry', ['a'], 'a'],
  ['editing', ['a'], ''], ['switched', ['a'], ''], ['rpc', ['a'], 'a'], ['stale', ['a'], ''], ['late', ['a',''], ''],
] as const)('settles %s without touching the editor', async (scenario, attempts, expected) => {
  const events = new Map<string, Function>();
  const preview = vi.fn(async () => {}), notify = vi.fn(), setEditorText = vi.fn();
  const getEditorText = vi.fn(() => scenario === 'editing' ? '  [image #1]' : '');
  const turns = createEntryTurns({ on(name:string, fn:Function) { events.set(name, fn); } } as never, {
    preview, busy: () => false, valid: (_, ref) => scenario !== 'stale' && !(scenario === 'replacement' && ref === 'a'),
  });
  let session = 'main', idle = true;
  const ctx:any = { mode: scenario === 'rpc' ? 'rpc' : 'tui', hasUI:true, signal:new AbortController().signal,
    cwd:'project', sessionManager:{getSessionId:()=>session}, isIdle:()=>idle, hasPendingMessages:()=>false,
    ui:{notify,getEditorText,setEditorText} };
  const emit = (event:string, payload = {}) => events.get(event)!(payload,ctx);
  emit('input',{source:scenario==='rpc'?'rpc':'interactive'});idle=false;
  emit('before_agent_start',{messageType:'user'});emit('agent_start');emit('message_start',{message:{role:'user'}});
  const calls=attempts.map(()=>({...ctx}));
  const parallel = scenario==='late' || scenario==='parallel-review';
  attempts.forEach((ref,i)=>{
    if(ref==='revision') return turns.revisionStarted(calls[i]);
    turns.requireCreation(calls[i],'dynamic');
    if(ref && !parallel) turns.prepared(calls[i],ref);
  });
  if(parallel) turns.prepared(calls[0],'a');
  const invalid={role:'assistant',content:[{type:'toolCall',id:'bad',name:'dynamic_prepare',arguments:scenario==='host-object'?{draft:{}}:{}}]};
  const rejected={role:'toolResult',toolName:'dynamic_prepare',toolCallId:'bad',isError:true};
  const accepted={...rejected,toolCallId:'ok',isError:false};
  const messages=scenario==='host-retry'?[invalid,rejected,accepted]:scenario.startsWith('host-')?[accepted,invalid,rejected]:
    !attempts.some(ref=>ref==='revision') ? [] : attempts.flatMap((ref,i)=>{
      const args = ref==='revision' ? {draft:'{}', predecessor:'run'} : {draft:'{}'};
      const result = ref==='revision' ? {status:scenario==='handoff'?'handoff':'review',review:'token'} : {ref};
      return [{role:'assistant',content:[{type:'toolCall',id:String(i),name:'dynamic_prepare',arguments:args}]},
        {...accepted,toolCallId:String(i),isError:!ref,content:[{type:'text',text:JSON.stringify(result)}]}];
    });
  emit('agent_end',{messages});idle=true;
  emit('agent_settled');emit('agent_settled');
  if(scenario==='switched') session='other';
  await new Promise(resolve=>setImmediate(resolve));
  expect(preview.mock.calls).toEqual(expected?[[ctx,expected,undefined]]:[]);
  expect(setEditorText).not.toHaveBeenCalled();
  if(scenario==='rpc') expect(getEditorText).not.toHaveBeenCalled();
  if(scenario==='switched' || scenario==='revision-only') expect(notify).not.toHaveBeenCalled();
  else if(!expected) expect(notify.mock.calls[0][0]).toContain('/dynamic');
});
