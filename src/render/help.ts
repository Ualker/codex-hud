import type { HudData } from '../types.js';
import { colors, padEnd, sanitizeTerminalText, visualLength } from './colors.js';
import { hudDetailsExpanded } from './detail-level.js';
import { toolDetailsMode } from './lines/activity-line.js';
import { renderPagedRows, wrapOverlayText } from './viewport.js';

type KeyGroup = [string, string, string, string];

function keyText(text: string): string {
  return text.replace(/(^| · )([^ :]+(?=:)|[0-5gmu/](?= ))/g, (_, prefix, key) => prefix + colors.bold(key));
}

/** Keep related keys together on wide screens. Drop headings before splitting commands. */
function helpRows(groups: KeyGroup[], width: number): string[] {
  const sizes = groups[0].map((_, index) => Math.max(...groups.map(group => visualLength(group[index]))));
  const columns = sizes.slice(1);
  const needed = columns.reduce((total, size) => total + size, 0);
  if (width >= needed + 4) {
    const labels = width >= needed + sizes[0] + 6;
    const gap = Math.min(4, Math.floor((width - needed - (labels ? sizes[0] : 0)) / (labels ? 3 : 2)));
    return groups.map(([label, ...keys]) => {
      const row = keys.map((key, i) => i === keys.length - 1 ? keyText(key) : padEnd(keyText(key), columns[i]));
      if (labels) row.unshift(colors.dim(padEnd(label, sizes[0])));
      return row.join(' '.repeat(gap));
    });
  }

  const entries = groups.flatMap(([, ...keys]) => keys);
  // A 60-column pane still has two usable columns if combined shortcuts
  // can separate at the dot. Never split a key from its action to do so.
  const cellWidth = Math.floor((width - 2) / 2);
  const pairs = entries.flatMap(entry => visualLength(entry) > cellWidth ? entry.split(' · ') : [entry]);
  if (pairs.every(entry => visualLength(entry) <= cellWidth)) {
    const rows: string[] = [];
    for (let i = 0; i < pairs.length; i += 2) {
      const left = keyText(pairs[i]);
      rows.push(pairs[i + 1] ? padEnd(left, cellWidth + 2) + keyText(pairs[i + 1]) : left);
    }
    return rows;
  }
  const tagged = groups.flatMap(([label, ...keys]) =>
    keys.flatMap(entry => {
      const parts = visualLength(entry) <= width ? [entry] : entry.split(' · ');
      return parts.map(part => {
        const prefixed = `[${label}] ${part}`;
        return visualLength(prefixed) <= width ? prefixed : part;
      });
    })
  );
  return tagged.flatMap(entry => wrapOverlayText(entry, width)).map(keyText);
}

export function renderHelp(data: HudData, width: number, maxLines = 5): string[] {
  const toggle = sanitizeTerminalText(process.env.CODEX_HUD_TOGGLE_KEY ?? '') || 'Ctrl+T';
  const details = hudDetailsExpanded() ? 'full' : 'compact';
  const overview = data.displayMode === 'overview';
  const issues = data.overviewPeersOnly ? 'f: return to single view'
    : overview ? 'f: all issues / show all' : 'f: issues in live peers';
  const jump = 'n/N: next/previous issue';
  const hud: KeyGroup = ['HUD', `${toggle}: switch view`, overview ? jump : issues, overview ? 'i: inspect' : 'i: inspect · a: agents · P: plan'];
  const display: KeyGroup = ['Display', `t: tool text (${toolDetailsMode()})`, `d: history/info (${details})`,
    `c: layout (${data.layoutPreset ?? 'standard'})`];
  const browse: KeyGroup = ['Overview', 'j/k: select · / search', 'Enter: open live HUD', overview ? issues : jump];
  const sessions: KeyGroup = ['Sessions', 'Arrows, 2x click, wheel', 'p: pin (*) · [me] current', 'u unread (+) · m toggle read'];
  const filters: KeyGroup = ['Filters', '1 running · 2 waiting', '3 completed · 4 live · 5 active', '0 all · g project/status'];
  const edit: KeyGroup = ['Edit', 'r: rename this HUD', 'Enter: save · Ctrl+U: clear', 'Esc: close · q: overlay'];
  const groups = overview ? [browse, sessions, filters, hud, display, edit] : [hud, display, browse, sessions, filters, edit];
  return renderPagedRows('HUD help', '?', helpRows(groups, width), data.helpPage ?? 0, width, maxLines, {
    inlineNavigation: true, context: data.overviewPeersOnly ? 'Live peers' : overview ? 'Overview' : 'Single view',
  });
}
