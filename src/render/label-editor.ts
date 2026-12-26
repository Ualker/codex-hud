import { text } from './locale.js';
import { colors, theme, truncate, truncateAnsi, truncateStart, sanitizeTerminalText, segmentGraphemes, visualLength } from './colors.js';

export function renderLabelEditor(draft: string, width: number, height = 4, cursor?: number): string[] {
  // The editable tail and caret need the full row, even in a two-line
  // companion pane. No hidden-row indicator should ever cover them.
  const prefix = width >= 12 ? text('Label: ', '标签 ') : '';
  const safe = sanitizeTerminalText(draft, true);
  const available = Math.max(0, width - visualLength(prefix) - 1);
  let renderedText: string;
  if (cursor === undefined) {
    renderedText = truncateStart(safe, available) + theme.info('|');
  } else {
    const parts = segmentGraphemes(safe);
    const pos = Math.max(0, Math.min(cursor, parts.length));
    const before = parts.slice(0, pos).join('');
    const after = parts.slice(pos).join('');
    const leftBudget = after ? Math.min(visualLength(before), Math.max(1, Math.floor(available * 0.7))) : available;
    const shownBefore = truncateStart(before, leftBudget);
    const rightBudget = Math.max(0, available - visualLength(shownBefore));
    const shownAfter = rightBudget > 0 ? truncate(after, rightBudget) : '';
    renderedText = shownBefore + theme.info('|') + shownAfter;
  }
  const input = (prefix ? colors.dim(prefix) : '') + renderedText;
  if (height === 1) return [input];
  const shortcuts = width >= 25 ? text('Enter: save · Esc: cancel', 'Enter: 保存 · Esc: 取消') : 'Enter / Esc';
  if (height === 2) return [theme.info(truncateAnsi(shortcuts, width)), input];
  return [
    theme.info(text('Rename this HUD', '修改 HUD 标签')),
    input,
    colors.dim(shortcuts),
    colors.dim(text('Ctrl+U: clear · empty: use task title', 'Ctrl+U: 清空，留空使用任务标题')),
  ].slice(0, height).map(line => truncateAnsi(line, width));
}
