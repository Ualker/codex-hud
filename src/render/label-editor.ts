import { theme, truncateAnsi, truncateStart, sanitizeTerminalText } from './colors.js';

export function renderLabelEditor(draft: string, width: number, height = 4): string[] {
  // The editable tail and caret need the full row, even in a two-line
  // companion pane. No hidden-row indicator should ever cover them.
  const prefix = width >= 12 ? 'Label: ' : '';
  const input = prefix + truncateStart(sanitizeTerminalText(draft, true), width - prefix.length - 1) + '|';
  if (height === 1) return [input];
  const shortcuts = width >= 25 ? 'Enter: save · Esc: cancel' : 'Enter / Esc';
  if (height === 2) return [theme.info(truncateAnsi(shortcuts, width)), input];
  return [
    theme.info('Rename this HUD'),
    input,
    shortcuts,
    'Ctrl+U: clear · empty: use task title',
  ].slice(0, height).map(line => truncateAnsi(line, width));
}
