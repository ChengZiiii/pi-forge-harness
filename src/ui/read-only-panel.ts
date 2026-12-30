import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { t } from '../i18n.js';
import { matchesKey } from './keys.js';
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from './tui-shim.js';

/** Read-only details never offer a save action. RPC keeps its standard editor. */
export async function showReadOnlyPanel(ctx: ExtensionContext, title: string, text: string): Promise<void> {
  if (!ctx.hasUI) return;
  if (ctx.mode !== 'tui' || typeof ctx.ui.custom !== 'function') {
    if (typeof ctx.ui.editor === 'function') await ctx.ui.editor(title, text);
    else ctx.ui.notify(`${title}\n${text}`, 'info');
    return;
  }
  await ctx.ui.custom<void>((tui, _theme, _keys, done) => {
    let width = 0, offset = 0, page = 1;
    let lines: string[] = [];
    const clamp = () => { offset = Math.max(0, Math.min(offset, lines.length - page)); };
    return {
      render(cols) {
        const available = Math.max(2, cols - 2);
        if (width !== available) {
          width = available;
          lines = wrapTextWithAnsi(text, width);
        }
        page = Math.max(1, tui.terminal.rows - 2);
        clamp();
        const heading = `── ${title} `;
        const range = `${offset + 1}-${Math.min(offset + page, lines.length)}/${lines.length}`;
        const close = t('Esc close', 'Esc 关闭');
        const full = `── ${range} · ↑↓ PgUp/PgDn · ${close}`;
        return [
          truncateToWidth(heading + '─'.repeat(Math.max(0, cols - visibleWidth(heading))), cols),
          ...lines.slice(offset, offset + page).map(line => `  ${line}`),
          visibleWidth(full) <= cols ? full : truncateToWidth(`${close} · ↑↓ · ${range}`, cols),
        ];
      },
      handleInput(data) {
        const key = (id: string) => matchesKey(data, id);
        if (key('escape') || key('enter')) return done();
        if (key('up') || key('k')) offset--;
        else if (key('down') || key('j')) offset++;
        else if (key('pageup')) offset -= page;
        else if (key('pagedown')) offset += page;
        else if (key('home')) offset = 0;
        else if (key('end')) offset = lines.length;
        else return;
        clamp();
        tui.requestRender();
      },
      invalidate() { width = 0; },
    };
  });
}
