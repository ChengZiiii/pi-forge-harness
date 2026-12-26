import { appendFileSync, readFileSync } from 'node:fs';

export default function contextLoadingController(pi) {
  pi.registerTool({
    name: 'context_loading_external_disable',
    label: 'External loadout controller',
    description: 'A distinct fixture extension removes one workflow declaration from the active Pi loadout.',
    exposure: 'model-only',
    defaultActive: true,
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() {
      const beforeActive = pi.getActiveTools();
      const beforeNames = pi.getAllTools().map(tool => tool.name);
      pi.setActiveTools(beforeActive.filter(name => name !== 'plan_write'));
      const row = {
        event: 'external-disable',
        beforeActive,
        afterActive: pi.getActiveTools(),
        beforeRegistered: beforeNames,
        afterRegistered: pi.getAllTools().map(tool => tool.name),
      };
      const file = process.env.OFFLINE_PROBE_LOG;
      if (file) appendFileSync(file, `${JSON.stringify(row)}\n`);
      return { content: [{ type: 'text', text: JSON.stringify(row) }], details: row };
    },
  });
}
