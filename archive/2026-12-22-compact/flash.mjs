import { ModelRuntime } from '@earendil-works/pi-coding-agent'
import { summaryInstructions, summaryHistory, buildSummary } from '../../dist/forge/compaction-summary.js'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
const root=mkdtempSync(path.join(tmpdir(),'forge-quality-'))
const runtime=await ModelRuntime.create({authPath:path.join(root,'auth.json'),modelsPath:path.join(process.env.USERPROFILE,'.pi/agent/models.json'),modelsStorePath:path.join(root,'store.json'),refreshOnCreate:false,allowModelNetwork:false})
const model=runtime.getModel('magpie','group/flash')
assert(model)
const user=content=>({role:'user',content,timestamp:Date.now()})
let previousSummary
const branchEntries=[]
for(const [i,text] of ['Deliver task Q39. Hard limit 32 files. Decision: red. Probe a.ts failed: E_FAIL 503. Next: verify Q39. Deadline?', 'Decision update: green replaces red. Keep all original constraints and pending actions.', 'Probe remains blocked. Preserve the latest decision and original evidence.'].entries()){
 const message=user(text)
 branchEntries.push({id:`u${i}`,type:'message',message})
 const event={branchEntries:[...branchEntries,{id:'tail'}],preparation:{firstKeptEntryId:'tail',messagesToSummarize:[message],previousSummary,fileOps:{read:[],edited:[],written:[]}}}
 const start=Date.now()
 const r=await runtime.streamSimple(model,{messages:[user(summaryHistory(event)+'\n\n'+summaryInstructions(event))]},{signal:AbortSignal.timeout(60000),maxRetries:0,maxTokens:4096,toolChoice:'none'}).result()
 console.log(JSON.stringify({i,stop:r.stopReason,ms:Date.now()-start,usage:r.usage}))
 previousSummary=buildSummary(event,r).summary
 console.log(previousSummary)
 for(const term of ['32','Q39','E_FAIL 503','a.ts','verif',i?'green':'red'])assert(previousSummary.toLowerCase().includes(term.toLowerCase()),term)
}
console.log('PASS')
