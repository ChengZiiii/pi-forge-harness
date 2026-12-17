import { appendFileSync } from 'node:fs';
export default function (pi) {
  let count = 0;
  const script = [
    ['plan_write', {object:'plan-test',plan:{goal:'fixture',context:'offline',approach:'check',tasks:['verify'],risks:'none',acceptance:['proof'],checks:[{kind:'contains',file:'proof.txt',text:'fixture proof'}]}}],
    null,
    ['bash', {command:'node -e "require(\'fs\').writeFileSync(\'blocked.txt\',\'bad\')"'}],
    null,
    ['plan_tick', {object:'plan-test',task:1}],
    ['plan_close', {object:'plan-test',evidence:[{criterion:'proof',pass:true,evidence:'fixture proof file'}]}],
    null,
  ];
  pi.registerProvider('offline-plan', {baseUrl:'http://127.0.0.1:1',apiKey:'offline',api:'offline-plan-api',models:[{id:'script',name:'Script',reasoning:false,input:['text'],cost:{input:0,output:0,cacheRead:0,cacheWrite:0},contextWindow:8192,maxTokens:512}],streamSimple(model) {
    const step = count++; appendFileSync(process.env.OFFLINE_PROVIDER_LOG, JSON.stringify({step})+'\n');
    let resolve, wake, ended=false; const queue=[], result=new Promise(r=>resolve=r);
    const stream={push(e){queue.push(e);wake?.();wake=undefined},end(m){ended=true;resolve(m);wake?.();wake=undefined},result(){return result},async *[Symbol.asyncIterator](){while(!ended||queue.length){if(queue.length)yield queue.shift();else await new Promise(r=>wake=r)}}};
    const message={role:'assistant',content:[],api:model.api,provider:model.provider,model:model.id,usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:'pending',timestamp:Date.now()};
    queueMicrotask(()=>{stream.push({type:'start',partial:message});const item=script[step];if(item){const toolCall={type:'toolCall',id:`plan-${step}`,name:item[0],arguments:item[1]};message.content.push(toolCall);stream.push({type:'toolcall_start',contentIndex:0,partial:message});stream.push({type:'toolcall_end',contentIndex:0,toolCall,partial:message});message.stopReason='toolUse'}else{message.content.push({type:'text',text:'step complete'});stream.push({type:'text_start',contentIndex:0,partial:message});stream.push({type:'text_delta',contentIndex:0,delta:'step complete',partial:message});stream.push({type:'text_end',contentIndex:0,content:'step complete',partial:message});message.stopReason='stop'}stream.push({type:'done',reason:message.stopReason,message});stream.end(message)});return stream;
  }});
}
