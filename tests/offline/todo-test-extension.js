import { Type } from '@sinclair/typebox';

// Test-only extension used by todo-rpc.mjs:
// - todo_nested_probe attempts a nested ctx.executeTool('todo', ...) call and
//   reports whether the model-only todo tool was reachable through nesting.
// - /todo-goto drives same-file ctx.navigateTree(targetEntryId) branch moves.
export default function (pi) {
  pi.registerTool({
    name: 'todo_nested_probe',
    label: 'Todo nested probe',
    description: 'Test-only nested tool-call probe for the main todo tool.',
    parameters: Type.Object({
      action: Type.Optional(Type.String()),
      subject: Type.Optional(Type.String()),
      id: Type.Optional(Type.Number()),
      status: Type.Optional(Type.String()),
      priority: Type.Optional(Type.String()),
    }),
    execute: async (_toolCallId, args, _signal, _onUpdate, ctx) => {
      const callable = Array.isArray(ctx?.tools)
        ? ctx.tools.map(tool => (typeof tool === 'string' ? tool : tool?.name)).filter(Boolean)
        : [];
      const callableIncludesTodo = callable.includes('todo');
      let nested;
      try {
        nested = await ctx.executeTool('todo', args ?? {});
      } catch (error) {
        nested = { isError: true, content: [{ type: 'text', text: `executeTool threw: ${error?.message || error}` }] };
      }
      const nestedText = Array.isArray(nested?.content)
        ? nested.content.map(part => part?.text ?? '').join('\n')
        : '';
      const summary = {
        callableIncludesTodo,
        callableCount: callable.length,
        nestedIsError: nested?.isError === true,
        nestedText,
        nestedDetails: nested?.details ?? null,
      };
      return {
        content: [{ type: 'text', text: JSON.stringify(summary) }],
        details: summary,
      };
    },
  });

  pi.registerCommand('todo-goto', {
    description: 'Test-only same-file branch navigation for todo RPC fixtures',
    handler: async (args, ctx) => {
      const targetId = String(args ?? '').trim();
      try {
        const result = await ctx.navigateTree(targetId, { summarize: false });
        ctx.ui.notify(`todo-goto:${JSON.stringify(result ?? {})}`, 'info');
      } catch (error) {
        ctx.ui.notify(`todo-goto-error:${error?.message || error}`, 'error');
      }
    },
  });
}
