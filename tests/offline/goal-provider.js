import { appendFileSync } from 'node:fs';
export default function (pi) {
  let count = 0;
  const scenario = process.env.OFFLINE_GOAL_SCENARIO;
  let sentGoalWrite = false, resumed = false, resumeStep = 0, awaitingA = false, awaitingB = false, activeWake;
  const probe = process.env.OFFLINE_GOAL_TRACE === '1';
  let phase = 'baseline', switchTo;
  const log = row => appendFileSync(process.env.OFFLINE_PROVIDER_LOG, JSON.stringify({phase,...row})+'\n');
  const mark = id => ({customType:'goal-probe',content:`MARK-${id}`,details:{id},display:false});
  if (probe) {
    pi.registerCommand('goaltrace',{description:'Offline lifecycle fixture',handler:async (args,ctx)=>{
      phase=args.trim();
      switchTo=async id=>log({switch:id,ok:await pi.setModel(ctx.modelRegistry.find('offline-plan',id))});
      pi.sendMessage(mark(phase),{triggerTurn:true});
    }});
    for(const type of ['input','before_agent_start','turn_start','message_start','turn_end','agent_before_settle','agent_settled','context','before_provider_request']) {
      pi.on(type,async (e,ctx)=>{
        log({type,model:ctx.model?.id,role:e.message?.role,id:e.message?.details?.id,turn:e.turnIndex,source:e.source,can:e.context?.canContinue});
        if(type==='agent_before_settle' && phase==='idle') {
          phase='continued';
          return {entries:[{type:'custom_message',...mark(phase)}],continue:true};
        }
        if(type==='turn_start' && phase==='queue') {
          phase='mixed';
          for(const id of ['one','two']) pi.sendMessage(mark(id),{triggerTurn:true,deliverAs:'followUp'});
          await switchTo('alternate');
        } else if(type==='context' && phase==='mixed') {
          phase='constructed'; await switchTo('script');
        } else if(type==='before_provider_request' && phase==='constructed') {
          phase='submitted'; await switchTo('alternate');
        }
      });
    }
  }
  if (process.env.OFFLINE_GOAL_BOUNDARY === 'drift') {
    pi.on('turn_end', async (_, ctx) => {
      if (count === 1) await pi.setModel(ctx.modelRegistry.find('offline-plan', 'alternate'));
    });
  }
  const script = [
    ['goal_write', {object:'goal-test',description:'Create proof',checks:[{kind:'contains',file:'proof.txt',text:'fixture proof'}],maxTurns:10}],
    null,
    ['write', {path:'proof.txt',content:'fixture proof'}],
    ['goal_complete', {object:'goal-test'}],
    null,
  ];
  pi.registerProvider('offline-plan', {baseUrl:'http://127.0.0.1:1',apiKey:'offline',api:'offline-plan-api',models:['script','alternate'].map(id=>({id,name:id,reasoning:false,input:['text'],cost:{input:0,output:0,cacheRead:0,cacheWrite:0},contextWindow:8192,maxTokens:512})),streamSimple(model, context) {
    const step = count++; const last = context.messages.at(-1), lastText = JSON.stringify(last?.content??last??''); if (probe) log({request:step,model:model.id,messages:context.messages.map(m=>({role:m.role,content:JSON.stringify(m.content).slice(0,150)}))}); else appendFileSync(process.env.OFFLINE_PROVIDER_LOG, JSON.stringify({step,model:model.id,provider:model.provider})+'\n');
    let resolve, wake, ended=false; const queue=[], result=new Promise(r=>resolve=r);
    const stream={push(e){queue.push(e);wake?.();wake=undefined},end(m){ended=true;resolve(m);wake?.();wake=undefined},result(){return result},async *[Symbol.asyncIterator](){while(!ended||queue.length){if(queue.length)yield queue.shift();else await new Promise(r=>wake=r)}}};
    const message={role:'assistant',content:[],api:model.api,provider:model.provider,model:model.id,usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:'pending',timestamp:Date.now()};
    queueMicrotask(()=>{stream.push({type:'start',partial:message});let item;
    if (process.env.OFFLINE_GOAL_RETRY && step === 2) {
      message.stopReason = 'error'; message.errorMessage = '503 Service Unavailable';
      stream.push({ type: 'error', reason: 'error', error: message }); stream.end(message); return;
    }
    // Host guidance may follow the custom wake. Never replay it after a tool result.
    const wakeText = JSON.stringify(context.messages.slice(context.messages.findLastIndex(m=>m.role==='assistant')+1));
    if (scenario === 'scope-runs') item = null;
    else if (scenario === 'user-intervention') {
      if (!sentGoalWrite) { sentGoalWrite = true; item = script[0]; }
      else {
        if (wakeText.includes('Continue the authorized Goal')) resumed = true;
        if (resumed && resumeStep === 0) { resumeStep = 1; item = ['write', { path: 'proof.txt', content: 'fixture proof' }]; }
        else if (resumed && resumeStep === 1) { resumeStep = 2; item = ['goal_complete', { object: 'goal-test' }]; }
        else item = null;
      }
    } else if (scenario === 'queue-head') {
      if (wakeText.includes('Continue the authorized Goal goal-a')) { activeWake = 'a'; awaitingA = false; }
      else if (wakeText.includes('Continue the authorized Goal goal-b')) { activeWake = 'b'; awaitingB = false; }
      if (activeWake === 'a') {
        if (!awaitingA) { awaitingA = true; item = ['goal_pause', { object: 'goal-a' }]; }
        else { awaitingA = false; item = null; }
      } else if (activeWake === 'b') {
        if (!awaitingB) { awaitingB = true; item = ['goal_pause', { object: 'goal-b' }]; }
        else { awaitingB = false; item = null; }
      } else item = null;
    } else item = (probe || process.env.OFFLINE_GOAL_BOUNDARY) ? null : script[process.env.OFFLINE_GOAL_RETRY && step > 2 ? step - 1 : step];
    if(item){const toolCall={type:'toolCall',id:`plan-${step}`,name:item[0],arguments:item[1]};message.content.push(toolCall);stream.push({type:'toolcall_start',contentIndex:0,partial:message});stream.push({type:'toolcall_end',contentIndex:0,toolCall,partial:message});message.stopReason='toolUse'}else{message.content.push({type:'text',text:'step complete'});stream.push({type:'text_start',contentIndex:0,partial:message});stream.push({type:'text_delta',contentIndex:0,delta:'step complete',partial:message});stream.push({type:'text_end',contentIndex:0,content:'step complete',partial:message});message.stopReason='stop'}stream.push({type:'done',reason:message.stopReason,message});stream.end(message)});return stream;
  }});
}
