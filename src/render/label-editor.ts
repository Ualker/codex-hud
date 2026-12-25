import { colors, theme, truncate, truncateAnsi, truncateStart, sanitizeTerminalText, visualLength } from './colors.js';

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

export function renderLabelEditor(draft: string, width: number, height = 4, cursor?: number): string[] {
  // The editable tail and caret need the full row, even in a two-line
  // companion pane. No hidden-row indicator should ever cover them.
  const prefix = width >= 12 ? 'Label: ' : '';
  const safe = sanitizeTerminalText(draft, true);
  const available = Math.max(0, width - prefix.length - 1);
  let renderedText: string;
  if (cursor === undefined) {
    renderedText = truncateStart(safe, available) + theme.info('|');
  } else {
    const parts = [...segmenter.segment(safe)].map(part => part.segment);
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
  const shortcuts = width >= 25 ? 'Enter: save · Esc: cancel' : 'Enter / Esc';
  if (height === 2) return [theme.info(truncateAnsi(shortcuts, width)), input];
  return [
    theme.info('Rename this HUD'),
    input,
    colors.dim(shortcuts),
    colors.dim('Ctrl+U: clear · empty: use task title'),
  ].slice(0, height).map(line => truncateAnsi(line, width));
}
