import { describe, it, expect, vi } from 'vitest';
import { AgentManager } from '../src/agent-manager.js';
import { SubagentScheduler } from '../src/schedule.js';
import { registerAgents } from '../src/agent-types.js';
vi.mock('../src/agent-runner.js', () => ({ getDefaultMaxTurns: () => 10, normalizeMaxTurns: (n: number) => n, runAgent: vi.fn(), resumeAgent: vi.fn(), AgentRunnerError: class extends Error {} }));
import { runAgent } from '../src/agent-runner.js';

describe('scheduled and ordinary shared admission', () => {
  it('queues scheduled dispatch behind ordinary work, cancels it and permits a subsequent timer fire', async () => {
    registerAgents(new Map([['test-reader', {name:'test-reader', builtinToolNames:['read'], extensions:false, skills:false} as any]]));
    const manager = new AgentManager(undefined, 1);
    const scheduler = new SubagentScheduler();
    let finish!: (v: any) => void;
    vi.mocked(runAgent).mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const job:any = {id:'timer', enabled:true, name:'timer', subagent_type:'test-reader', prompt:'timer', description:'timer', scheduleType:'interval', intervalMs:60000, runCount:0};
    const store:any = {list:()=>[], get:(id:string)=>id === job.id ? job : undefined, update:async (_id:string,p:any)=>Object.assign(job,p)};
    try {
      await scheduler.start({events:{emit:vi.fn()}} as any, {cwd:process.cwd()} as any, manager, store);
      const first=manager.spawn({} as any,{cwd:process.cwd()} as any,'test-reader','ordinary',{description:'ordinary',isBackground:true});
      await vi.waitFor(()=>expect(runAgent).toHaveBeenCalledTimes(1));
      const fired=(scheduler as any).executeJob('timer');
      await vi.waitFor(()=>expect((scheduler as any).jobAgents.size).toBe(1));
      const queued=(scheduler as any).jobAgents.get('timer');
      expect(manager.getRecord(queued)?.status).toBe('queued');
      expect(manager.getRecord(queued)?.waitReason).toBeTruthy();
      expect(manager.getConcurrency('agent').active).toBe(1);
      expect(manager.abort(queued)).toBe(true);
      await fired;
      expect(job.lastStatus).toBe('error');
      expect(job.runCount).toBe(1);
      finish({responseText:'done',session:{dispose(){},isIdle:true,isRetrying:false},aborted:false,steered:false});
      await manager.getRecord(first)!.promise;
      expect(manager.getConcurrency('agent').active).toBe(0);
      expect(runAgent).toHaveBeenCalledTimes(1);
      (scheduler as any).lastFireAt.clear();
      const next=(scheduler as any).executeJob('timer');
      await vi.waitFor(()=>expect(runAgent).toHaveBeenCalledTimes(2));
      expect(manager.getConcurrency('agent').active).toBe(1);
      finish({responseText:'done',session:{dispose(){},isIdle:true,isRetrying:false},aborted:false,steered:false});
      await next;
      expect(job.runCount).toBe(2);
      expect(job.lastStatus).toBe('success');
      expect(manager.getConcurrency('agent').active).toBe(0);
    } finally { scheduler.stop(); manager.dispose(); registerAgents(new Map()); vi.resetAllMocks(); }
  });
});
