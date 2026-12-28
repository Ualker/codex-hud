import type { HudData, RenderOptions } from '../types.js';
import { formatCompactAge } from '../utils/format-age.js';
import { colors, sanitizeTerminalText, theme, truncateAnsi, truncateStart, visualLength } from './colors.js';
import { text } from './locale.js';

/** Recent destinations contain only tmux coordinates and a visit time.
 * Keep the pane number visible even when the shared session prefix is long. */
export function renderSessionHistory(
  history: NonNullable<HudData['sessionHistory']>, width: number, height: number, headingWidth: number,
  measure?: RenderOptions['measure'], panel = false
): string[] {
  const { entries, selected, loading } = history;
  const count = entries.length;
  const cursor = Math.max(0, Math.min(selected, count - 1));
  const footer = !panel && height >= 4;
  const capacity = Math.max(1, Math.min(12, height) - Number(height > 1) - Number(footer));
  const first = Math.floor(cursor / capacity) * capacity;
  const position = count ? `${cursor + 1}/${count}` : '';
  const title = text('Recent sessions', '最近会话');
  const navigation = text('j/k select · Enter open · B / Esc close', 'j/k 选择 · Enter 打开 · B / Esc 关闭');
  const bodyWidth = height === 1 ? headingWidth : width;
  const rows: string[] = [];
  if (height > 1) {
    const heading = [title, position].filter(Boolean).join(' ');
    const lead = visualLength(heading) <= headingWidth ? heading : [text('Recent', '最近'), position].join(' ');
    const hint = !panel && !footer && [navigation, 'j/k · Enter', 'j/k'].find(value => visualLength(lead + ' · ' + value) <= headingWidth);
    rows.push(theme.info(truncateAnsi(lead, headingWidth)) + (hint ? colors.dim(' · ' + hint) : ''));
  }
  if (loading || !count) {
    const status = loading ? text('Checking live sessions…', '正在核对在线会话…')
      : panel ? text('No recent live sessions', '没有最近访问过的在线会话')
        : text('No recent live sessions · B / Esc close', '没有最近访问过的在线会话 · B / Esc 关闭');
    rows.push(colors.dim(truncateAnsi(status, bodyWidth)));
    return rows;
  }
  const now = Date.now();
  for (let index = first; index < Math.min(count, first + capacity); index++) {
    const item = entries[index];
    const pane = sanitizeTerminalText(item.tmuxPane);
    const name = sanitizeTerminalText(item.tmuxSession);
    const age = formatCompactAge(now - item.at) + text(' ago', '前');
    const marker = index === cursor ? '> ' : '  ';
    const prefix = marker + pane;
    const spare = bodyWidth - visualLength(prefix) - 2;
    const suffix = spare >= visualLength(age) + 10 ? '  ' + colors.dim(age) : '';
    const target = truncateStart(name, Math.max(0, spare - visualLength(suffix)));
    const row = truncateAnsi(colors.bold(prefix) + (target ? '  ' + target : '') + suffix, bodyWidth);
    if (visualLength(prefix) <= bodyWidth) measure?.historyRows?.push({ line: rows.length, index });
    rows.push(index === cursor ? theme.selection(row) : row);
  }
  if (footer) {
    const hint = visualLength(navigation) <= width ? navigation : 'j/k · Enter · Esc';
    rows.push(colors.dim(truncateAnsi(hint, width)));
  }
  return rows;
}
