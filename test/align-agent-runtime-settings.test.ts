import { SessionManager } from '@earendil-works/pi-coding-agent'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { makeRoleTestEnv, createScriptedCtx, writeRole } from './role-test-helpers.js'
import { createAgentTool } from '../src/tools/agent.js'
import { AgentManager } from '../src/agent-manager.js'
import { createCompactionController } from '../src/forge/compaction-controller.js'
import { applyAndEmitLoaded } from '../src/settings.js'
import { setDefaultMaxTurns, setGraceTurns } from '../src/dispatch-budget.js'
import { runRoleConfigurator } from '../src/ui/role-config-ui.js'
import { createEditRoleDraft } from '../src/forge/pool/role-draft.js'
import { resolveRoleTarget } from '../src/forge/pool/role-target.js'
import { parseRoleDocument } from '../src/forge/pool/role-document.js'
import { readRoleFile } from '../src/forge/pool/role-store.js'

const create = vi.hoisted(() => vi.fn())
vi.mock('@earendil-works/pi-coding-agent', async original => ({
  ...await original<typeof import('@earendil-works/pi-coding-agent')>(),
  DefaultResourceLoader: (await import('./helpers/recording-loader.js')).createRecordingLoaderDouble(),
  createAgentSession: create,
}))
let t: ReturnType<typeof makeRoleTestEnv>, manager: AgentManager
const models = ['parent','unique-v1','other'].map(id => ({ provider:'fixture', id, name:id, contextWindow:100000, reasoning:true }))
let available = models
const registry = { getAvailable: () => available, find: () => undefined, getAll: () => models }
let turn = 0, steer = 0, abort = 0
let hold: Promise<void> | undefined
let approval: string | undefined
beforeEach(() => {
  t = makeRoleTestEnv()
  vi.stubEnv('PI_CODING_AGENT_DIR', t.agentDir)
  manager = new AgentManager()
  available = models
  turn = steer = abort = 0
  hold = undefined
  approval = undefined
  create.mockReset().mockImplementation(async (opts) => {
    const listeners: Function[] = []
    const session = {
      messages: [] as any[], sessionId:'worker', model:opts.model, thinkingLevel:opts.thinkingLevel,
      dispose(){}, getActiveToolNames:()=>['read'], setActiveToolsByName(){}, setSessionName(){}, bindExtensions: async()=>{},
      subscribe(fn:Function){ listeners.push(fn); return ()=>{} },
      steer(){ steer = turn }, abort(){ abort = turn },
      async prompt(){
        await hold
        for (turn=1; turn<=36 && !abort; turn++) for (const fn of listeners) fn({type:'turn_end'})
        session.messages.push({ role:'assistant', content:[{type:'text',text:'done'}] })
      },
    }
    return {session}
  })
})
afterEach(() => { manager.dispose(); t.cleanup(); vi.unstubAllEnvs(); setDefaultMaxTurns(30); setGraceTurns(5) })
function reload(cwd = t.projectDir) {
  applyAndEmitLoaded(new Proxy({setDefaultMaxTurns,setGraceTurns}, {get:(obj,key)=>Reflect.get(obj,key) ?? (()=>{})}) as any, ()=>{}, cwd, { projectTrusted:true })
}
function tool() {
  return createAgentTool({manager, pi:{events:{emit(){}}}, liveWidgets:new Proxy({}, {get:()=>()=>{}}), agentActivity:new Map(),
    batchOrchestrator:{addToBatch(){}}, hookRegistry:{dispatch:async()=> 'allow'}, scheduleNudge(){}, cancelNudge(){}, sendIndividualNudge(){} } as any)
}
async function invoke(model?:string, background=false, cwd=t.projectDir, duringApproval?:()=>void) {
  const result = await tool().execute('call', {subagent_type:'probe', description:'offline', prompt:'run', model, run_in_background:background}, undefined, undefined,
    { cwd, hasUI:true, ui:{confirm:async(_title:string,detail:string)=>{approval=detail;duringApproval?.();return true},notify(){}}, getSystemPrompt:()=>"offline", model:models[0], modelRegistry:registry, isProjectTrusted:()=>true, sessionManager:{getSessionId:()=> 'runtime-settings'} } as any)
  return JSON.stringify(result.content)
}
function role(fields='') { writeRole(t.env,'global','probe',`---\ndescription: fixture\ntools: read\nextensions: false\nskills: false\n${fields}---\n\nOffline\n`) }
async function panel(cwd=t.projectDir, save=false) {
  const env = {...t.env,cwd,projectAgentsDir:join(cwd,'.pi','agents')}
  const target = resolveRoleTarget(env,'probe','global')
  const disk = await readRoleFile(env,target)
  const draft = createEditRoleDraft(env,{...target,version:disk.version},parseRoleDocument(disk.raw),{operation:'edit'})
  const ctx = Object.assign(createScriptedCtx({env,registry}),{model:models[0]})
  if(save) {
    const choose=(prefix:string)=>(_title:string,options:string[])=>{
      const choice=options.find(item=>item.startsWith(prefix))
      expect(choice,options.join(',')).toBeDefined()
      return choice
    }
    ctx.answer('select',choose('Model and reasoning · Model'),choose('subagent default (global)'),
      choose('Preview & save'),choose('Confirm save'),choose('Back to Role Pool'))
  }
  await runRoleConfigurator(ctx as any,draft,registry,{resolveEnv:()=>env})
  if(save) {
    const receipt=ctx._calls.select.at(-1)!.title
    expect(receipt).toMatch(/File: saved/)
    expect(receipt).toContain('Reload: succeeded')
    expect(receipt).toContain('subagent default (global): fixture/other')
    expect(receipt).not.toContain('inherits the parent model')
  }
  return ctx._calls.select[0]!.options.join('\n')
}
it.each([false,true])('dispatches exact and short refs identically (background=%s)',async bg=>{
  role()
  for (const ref of ['fixture/unique-v1','unique']) {
    const result = await invoke(ref,bg)
    await vi.waitFor(()=>expect(create,result).toHaveBeenCalledTimes(ref==='unique'?2:1))
    expect(create.mock.calls.at(-1)?.[0].model,result).toEqual(models[1])
    await Promise.all(manager.listAgents().map(record=>record.promise))
  }
})
it('describes omission, the configuration-only zero and independent grace',()=>{
  const schema=tool().parameters.properties.max_turns
  expect(schema.minimum).toBe(1)
  expect(schema.description).toMatch(/role.*30.*5 grace.*configuration.*0.*Token.*time.*session/)
})
it('compares resolved task identity against role pin; never substitutes',async()=>{
  role('model: fixture/unique-v1\n')
  expect(await invoke('other')).toMatch(/pinned/)
  expect(await invoke('missing')).toMatch(/not found/)
  expect(create).not.toHaveBeenCalled()
  const result = await invoke('unique')
  expect(create.mock.calls[0]?.[0].model,result).toEqual(models[1])
})
it('shows the host default in background approval and uses it after clearing a role pin',async()=>{
  writeFileSync(join(t.agentDir,'forgeharness.json'),JSON.stringify({subagentModel:'fixture/other'}))
  role('model: fixture/unique-v1\n')
  expect(await panel()).toContain('fixture/unique-v1')
  await invoke()
  expect(create.mock.calls[0]?.[0].model).toEqual(models[1])
  await panel(t.projectDir,true)
  reload()
  expect(await panel()).toContain('subagent default (global): fixture/other')
  await invoke(undefined,true)
  expect(JSON.parse(approval!).model).toBe('fixture/other')
  await Promise.all(manager.listAgents().map(record=>record.promise))
  expect(create.mock.calls[1]?.[0].model).toEqual(models[2])
})
it('does not re-search a revoked queued short ref',async()=>{
  role()
  manager.setMaxConcurrent(1)
  let release!:()=>void
  hold = new Promise(resolve=>release=resolve)
  try {
    await invoke('fixture/parent',true)
    await vi.waitFor(()=>expect(create).toHaveBeenCalledOnce())
    const result = await invoke('unique',true)
    const records = manager.listAgents()
    const queued = records.find(r=>r.status==='queued')
    expect(queued,result).toBeDefined()
    available = [models[0]!,{...models[1]!,provider:'another'}]
    release()
    await vi.waitFor(()=>expect(queued!.status).toBe('error'))
    expect(JSON.stringify(queued)).toMatch(/unavailable/)
    expect(create).toHaveBeenCalledOnce()
  } finally {release()}
})
it.each([
  [undefined,'',30,5,0], [{},'',30,5,0], [{defaultMaxTurns:30,graceTurns:5},'',30,5,0],
  [{defaultMaxTurns:0},'',0,5,0], [{defaultMaxTurns:4,graceTurns:2},'max_turns: 0\n',0,2,0],
  [{subagentModel:'fixture/unique-v1',graceTurns:2},'max_turns: 3\n',3,2,1],
] as const)('worker and role options: %j %s',async(settings,fields,max,grace,index)=>{
  role(fields)
  const file=join(t.agentDir,'forgeharness.json')
  if(settings)writeFileSync(file,JSON.stringify(settings))
  reload()
  const options = await panel()
  const result = await invoke()
  expect(create.mock.calls[0]?.[0].model,result).toEqual(models[index])
  expect([steer,abort]).toEqual([max,max?max+grace:0])
  expect(existsSync(file)?readFileSync(file,'utf8'):undefined).toBe(JSON.stringify(settings))
  expect(options).toContain(`fixture/${models[index]!.id}`)
  expect(options).toContain(max?`${max} + ${grace}`:'unlimited')
})
it('reloads project, global and parent sources without sticky overrides',async()=>{
  role()
  const global = join(t.agentDir,'forgeharness.json')
  writeFileSync(global, JSON.stringify({subagentModel:'fixture/other'}))
  const second = join(t.projectDir,'second')
  mkdirSync(join(second,'.pi'),{recursive:true})
  writeFileSync(join(second,'.pi','forgeharness.json'),JSON.stringify({subagentModel:'fixture/unique-v1',defaultMaxTurns:2,graceTurns:1}))
  for(const [cwd,index,source] of [[second,1,'project'],[t.projectDir,2,'global'],[t.projectDir,0,'parent']] as const){
    if(!index) writeFileSync(global,'{}')
    reload(cwd); abort=steer=0
    const options = await panel(cwd)
    const result=await invoke(undefined,false,cwd)
    expect(create.mock.calls.at(-1)?.[0].model,result).toEqual(models[index])
    expect([steer,abort]).toEqual(index===1?[2,3]:[30,35])
    expect(options).toContain(`fixture/${models[index]!.id}`)
    expect(options.toLowerCase()).toContain(source)
  }
})
it('settles failed automatic summaries once per session/leaf; manual retries remain independent',async()=>{
  const controller=createCompactionController(true)
  const handlers:Record<string,Function>={}
  const host={enabled:true,reserveTokens:1000,keepRecentTokens:1}
  controller.attach({on:(name:string,fn:Function)=>handlers[name]=fn,events:{emit(){}},getSettings:()=>({compaction:host})} as any)
  let session='a', leaf='one', calls=0
  const history=[{id:'one',type:'message',text:'keep'}]
  const ctx:any={model:models[0],sessionManager:{getSessionId:()=>session,getLeafId:()=>leaf,getEntry:(id:string)=>history.find(e=>e.id===id),getBranch:()=>history},
    hasPendingMessages:()=>false,getContextUsage:()=>({tokens:99999,contextWindow:100000}),
    compact:({onError}:any)=>{calls++;onError(new Error('offline'))}}
  const attempt:any={isCurrent:()=>true}
  async function fail(reason:string){
    const decision=await controller.summarize({reason,preparation:{settings:host,tokensBefore:99999}} as any,ctx,attempt)
    expect(decision).toBeUndefined()
    calls++
    await handlers.session_compact_failed?.({reason},ctx)
  }
  const settle=()=>handlers.agent_settled!({aborted:false},ctx)
  await fail('threshold'); await settle(); await settle(); expect(calls).toBe(1)
  await fail('manual'); await settle(); expect(calls).toBe(2)
  history.push({id:'two',type:'message',text:'new input'})
  leaf='two'; await settle(); await settle(); expect(calls).toBe(3)
  session='b'; await settle(); await settle(); expect(calls).toBe(4)
  session='a'; await settle(); expect(calls).toBe(4)
  expect(history).toEqual([{id:'one',type:'message',text:'keep'},{id:'two',type:'message',text:'new input'}])
})

it('counts a failed enhanced summary at the registry and keeps the original branch', async()=>{
  writeFileSync(join(t.agentDir,'forgeharness.json'),JSON.stringify({compaction:{reuseCache:false}}))
  const host={enabled:true,reserveTokens:1000,keepRecentTokens:1}
  const controller=createCompactionController(true)
  const handlers:Record<string,Function>={}
  controller.attach({on:(name:string,fn:Function)=>handlers[name]=fn,events:{emit(){}},getActiveTools:()=>[],getSettings:()=>({compaction:host})} as any)
  const message={role:'user',content:'original',timestamp:1}
  const branch=[{id:'old',type:'message',message}]
  const before=structuredClone(branch)
  const streamSimple=vi.fn(()=>({result:async()=>({stopReason:'error',content:[]})}))
  const notify=vi.fn()
  const compact=vi.fn(({onError})=>onError(new Error('unexpected automatic retry')))
  const ctx:any={model:{...models[0],maxTokens:512},hasUI:true,ui:{notify},compact,
    modelRegistry:{streamSimple,getApiKeyAndHeaders:async()=>({ok:true})},
    sessionManager:{getSessionId:()=> 'a',getLeafId:()=> 'old',getEntry:()=>branch[0],getBranch:()=>branch},
    hasPendingMessages:()=>false,getContextUsage:()=>({tokens:99999,contextWindow:100000})}
  const signal=new AbortController().signal
  const attempt:any={isCurrent:()=>true,signal,remainingMs:()=>5000}
  for(const reason of ['threshold','manual']){
    const result=await controller.summarize({reason,signal,branchEntries:branch,
      preparation:{settings:host,tokensBefore:99999,messagesToSummarize:[message]}} as any,ctx,attempt)
    expect(result).toEqual({cancel:true})
    await handlers.agent_settled!({aborted:false},ctx)
    expect(compact).not.toHaveBeenCalled()
    expect(streamSimple).toHaveBeenCalledTimes(reason==='manual'?2:1)
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('history unchanged'),'warning')
    expect(branch).toEqual(before)
  }
})

it.each(['fixture/other',undefined])('rejects default drift during approval to %s',async next=>{
  role()
  const dir=join(t.projectDir,'.pi')
  mkdirSync(dir,{recursive:true})
  const save=(subagentModel?:string)=>writeFileSync(join(dir,'forgeharness.json'),JSON.stringify({subagentModel}))
  save('fixture/unique-v1')
  const result=await invoke(undefined,true,t.projectDir,()=>save(next))
  expect(JSON.parse(approval!).model).toBe('fixture/unique-v1')
  await Promise.all(manager.listAgents().map(record=>record.promise))
  expect(create.mock.calls.map(([opts])=>opts.model.id)).toEqual([])
  expect(result).toMatch(/model changed/i)
})
it('ignores worker receipts during failed summary but recognizes a new message',async()=>{
  const controller=createCompactionController(true)
  const handlers:Record<string,Function>={}
  const host={enabled:true,reserveTokens:1000,keepRecentTokens:1}
  controller.attach({on:(name:string,fn:Function)=>handlers[name]=fn,events:{emit(){}},getSettings:()=>({compaction:host})} as any)
  const sessionManager=SessionManager.inMemory(t.projectDir)
  const message=(content:string)=>sessionManager.appendMessage({role:'user',content,timestamp:1})
  const receipt=()=>sessionManager.appendCustomEntry('subagents:record',{status:'completed'})
  message('one'); receipt()
  const compact=vi.fn(({onError})=>onError(new Error('fixture')))
  const ctx:any={sessionManager,model:models[0],compact,hasPendingMessages:()=>false,getContextUsage:()=>({tokens:99999,contextWindow:100000})}
  const decision=await controller.summarize({reason:'threshold',preparation:{settings:host,tokensBefore:99999}} as any,ctx,{isCurrent:()=>true} as any)
  expect(decision).toBeUndefined()
  const before=sessionManager.getLeafId()
  receipt();receipt()
  expect(sessionManager.getLeafId()).not.toBe(before)
  await handlers.session_compact_failed?.({reason:'threshold'},ctx)
  const settle=()=>handlers.agent_settled!({aborted:false},ctx)
  await settle();expect(compact).not.toHaveBeenCalled()
  message('two');receipt();await settle();receipt();await settle()
  expect(compact).toHaveBeenCalledOnce()
  expect(sessionManager.getBranch().filter(e=>e.type==='message')).toHaveLength(2)
  sessionManager.appendCustomMessageEntry('fixture','new content',true)
  await settle();expect(compact).toHaveBeenCalledTimes(2)
})
