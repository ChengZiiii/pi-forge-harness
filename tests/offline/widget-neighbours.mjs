// Only neighbour inputs are fixtures. Never bind, intercept or emit the workflow key.
import { TodoController } from '../../dist/todo/controller.js';
import { WorkersWidget } from '../../dist/ui/workers-widget.js';
import { AgentWidget } from '../../dist/ui/agent-widget.js';

export default function neighbours(pi) {
  let dispose;
  pi.on('session_shutdown', () => dispose?.());
  function mount(ctx) {
    const sessionId = ctx.sessionManager.getSessionId();
    const todo = new TodoController({
      status: () => ({ state: 'ready', epoch: 1, sessionId, ledgerOpen: true }),
      isReady: () => true, isCurrent: epoch => epoch === 1, getMode: () => ({ mode: 'normal' }),
    });
    const branch = [];
    const view = { mode: ctx.mode, hasUI: ctx.hasUI, ui: ctx.ui, cwd: ctx.cwd,
      sessionManager: { getSessionId: () => sessionId, getBranch: () => branch } };
    todo.bindSession(view);
    const result = todo.executeTool({ action: 'create', subject: 'TodoNeighbour' }, view);
    if (result.isError) throw Error(result.text);
    branch.push({ type: 'message', message: { role: 'toolResult', toolName: 'todo', isError: false, details: result.details } });
    todo.reconcile(view);
    const manager = {
      listAgents: () => [{ id: 'widget-worker', type: 'Explore', status: 'queued', description: 'WorkerNeighbour', spawnedAt: 1 }],
      ownsAgent: () => true,
    };
    const worker = ctx.mode === 'rpc' ? new WorkersWidget({ manager }) : new AgentWidget(manager, new Map());
    if (ctx.mode === 'rpc') worker.bind(ctx);
    else worker.setUICtx(ctx.ui);
    worker.update();
    dispose = () => { worker.dispose(); todo.shutdown(view); };
  }
  // Pi paints the model footer before installing the submit handler. Mount
  // after the main extension binds, without racing a startup keystroke.
  pi.on('session_start', (_, ctx) => {
    if (ctx.mode === 'tui') mount(ctx);
  });
  pi.registerCommand('widget-neighbours', { handler: async (_, ctx) => {
    if (ctx.mode === 'rpc') mount(ctx);
  } });
}
