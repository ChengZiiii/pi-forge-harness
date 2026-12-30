import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "./tui-shim.js";

/** The dock supplies the usable viewport through tui.terminal.rows. */
export function workflowRule(label: string, width: number) {
  const prefix = label ? '── ' + label + ' ' : '';
  return truncateToWidth(prefix + '─'.repeat(Math.max(0, width - visibleWidth(prefix))), width);
}

export function workflowFrame(title: string, hint: string, rows: number, width: number, accent: (text: string) => string) {
  const cols = Math.max(1, width - 1);
  const header = [accent(workflowRule(title, cols))];
  const footer = [accent(workflowRule('', cols)), ...wrapTextWithAnsi(hint, cols).slice(-Math.max(1, rows - 3)).map(accent)];
  return { header, footer, height: Math.max(1, rows - header.length - footer.length) };
}

/** Shared fixed-header/footer scrolling. Own one instance per mounted panel. */
export class WorkflowPage {
  offset = 0;
  maxOffset = 0;
  pageSize = 1;

  layout(height: number, width: number, title: string, content: string[], choices: string[], help: string[], focusIndex?: number): string[] {
    const cols = Math.max(1, width);
    const rows = Math.max(1, height);
    const header = wrapTextWithAnsi(title, cols);
    const lines: string[] = [];
    let focusRow: number | undefined;
    for (const [index, line] of content.entries()) {
      if (index === focusIndex) focusRow = lines.length;
      for (const row of wrapTextWithAnsi(line, cols)) lines.push(row);
    }
    const choiceLines = choices.flatMap(line => wrapTextWithAnsi(line, cols));
    let helpLines = help.flatMap(line => wrapTextWithAnsi(line, cols));
    if (choiceLines.length + helpLines.length + 3 > rows) helpLines = [truncateToWidth("↑↓ ←→ Tab Enter Esc", cols)];
    const controls = [...choiceLines, ...helpLines];
    // Reserve the footer before the body; overflow title remains reachable by scrolling.
    const headerSpace = Math.max(1, Math.min(2, rows - controls.length - 2));
    const overflow = header.splice(headerSpace);
    lines.unshift(...overflow);
    this.pageSize = Math.max(1, rows - header.length - controls.length - 1);
    this.maxOffset = Math.max(0, lines.length - this.pageSize);
    if (focusRow !== undefined) {
      const row = overflow.length + focusRow;
      this.offset = Math.min(row, Math.max(this.offset, row - this.pageSize + 1));
    }
    this.offset = Math.max(0, Math.min(this.offset, this.maxOffset));
    const end = Math.min(this.offset + this.pageSize, lines.length);
    return [...header, ...lines.slice(this.offset, end), workflowRule(`(${lines.length ? this.offset + 1 : 0}-${end}/${lines.length})`, cols), ...controls].slice(0, rows);
  }
}
