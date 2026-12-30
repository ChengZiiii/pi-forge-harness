import { describe, expect, it, vi } from 'vitest';
import { showReadOnlyPanel } from '../src/ui/read-only-panel.js';
import { visibleWidth } from '../src/ui/tui-shim.js';

function fixture(mode = 'tui') {
  let component: any;
  const tui = { terminal: { rows: 8, columns: 40 }, requestRender: vi.fn() };
  const editor = vi.fn(async () => undefined);
  const notify = vi.fn();
  const custom = vi.fn((factory: any) => new Promise<void>(resolve => {
    component = factory(tui, {}, {}, () => resolve());
  }));
  const ctx = { mode, hasUI: true, ui: { custom, editor, notify } } as any;
  return { ctx, tui, editor, custom, notify, component: () => component };
}

describe('read-only business details', () => {
  it('wraps long content, reserves the footer and responds to resize and Esc', async () => {
    const f = fixture();
    const pending = showReadOnlyPanel(f.ctx, 'Details', Array.from({ length: 20 }, (_, i) => `${i}: 长中文任务内容用于测试`).join('\n'));
    const panel = f.component();
    let rendered = panel.render(20);
    expect(rendered.length).toBeLessThanOrEqual(8);
    expect(rendered.at(-1)).toContain('Esc');
    expect(rendered.every((line: string) => visibleWidth(line) <= 20)).toBe(true);
    expect(rendered.join('\n')).toContain('0:');
    panel.handleInput('end');
    rendered = panel.render(20);
    expect(rendered.join('\n')).toContain('19:');
    f.tui.terminal.rows = 5;
    rendered = panel.render(20);
    expect(rendered.length).toBeLessThanOrEqual(5);
    expect(rendered.at(-1)).toContain('Esc');
    panel.handleInput('escape');
    await pending;
    expect(f.editor).not.toHaveBeenCalled();
    expect(f.notify).not.toHaveBeenCalled();
  });
  it('uses the standard editor for RPC and avoids UI in headless mode', async () => {
    const f = fixture('rpc');
    await showReadOnlyPanel(f.ctx, 'Details', 'body');
    expect(f.editor).toHaveBeenCalledWith('Details', 'body');
    expect(f.custom).not.toHaveBeenCalled();
    f.ctx.hasUI = false;
    await showReadOnlyPanel(f.ctx, 'Other', 'body');
    expect(f.editor).toHaveBeenCalledTimes(1);
  });
});
