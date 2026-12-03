import type { HudData } from '../types.js';
import { sanitizeTerminalText, theme, truncateAnsi } from './colors.js';
import { hudDetailsExpanded } from './detail-level.js';
import { toolDetailsMode } from './lines/activity-line.js';
import { renderPagedRows } from './viewport.js';

/** Short entries and pages keep every command discoverable in a narrow pane. */
export function renderHelp(data: HudData, width: number, maxLines = 5): string[] {
  const toggle = sanitizeTerminalText(process.env.CODEX_HUD_TOGGLE_KEY || 'Ctrl+T');
  const details = hudDetailsExpanded() ? 'full' : 'compact';
  if (width >= 90 && maxLines >= 5) {
    return [
      theme.info('HUD help · ? close · Esc: close / return to Codex'),
      `${toggle}: switch view · t: tool text (${toolDetailsMode()}) · d: history/info (${details})`,
      'Overview: j/k, arrows or wheel select · Enter: open live HUD · f filter · [me] current',
      `c: native-status companion (${data.layoutPreset ?? 'standard'}) · i: target / diagnostics · a: agents`,
      'r: rename this HUD · Enter save · Esc cancel · Ctrl+U clear',
    ].map(row => truncateAnsi(row, width));
  }
  const entries = [
    `${toggle}: switch view`,
    `View: ${data.displayMode ?? 'single'}`,
    `t: tool text (${toolDetailsMode()})`,
    `d: history/info (${details})`,
    `c: layout (${data.layoutPreset ?? 'standard'})`,
    'coexist: companion to native status',
    'Overview: j/k, arrows or wheel select',
    '[me]: current session',
    'i: target / diagnostics',
    'a: active agents in single view',
    'Enter: open live HUD · i: inspect log',
    'f: all / attention filter',
    'Esc: close / return to Codex',
    'r: rename this HUD',
    'Enter: save · Ctrl+U: clear label',
    'Choices saved for this HUD',
  ].flatMap(entry => {
    // Wrap commands rather than truncating away required control arguments.
    const rows: string[] = [];
    let row = '';
    for (const word of entry.split(' ')) {
      const next = row ? `${row} ${word}` : word;
      if (next.length > width && row) { rows.push(row); row = word; }
      else row = next;
    }
    if (row) rows.push(row);
    return rows;
  });
  return renderPagedRows('HUD help', '?', entries, data.helpPage ?? 0, width, maxLines);
}
