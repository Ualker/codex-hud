import { usagePressure } from '../render/colors.js';
import { cell, type Line, type Style } from './cells.js';
import { contextLabel, unknownPercent, usedLabel } from './format.js';
import type { measurements } from './snapshot.js';

type Metrics = ReturnType<typeof measurements>;

// In order of preference: context cells, allowance cells, resets, counts.
const meterLayouts = [
  [11, 10, 1, 1], [8, 7, 1, 1], [6, 5, 1, 1], [5, 4, 1, 1],
  [8, 6, 1, 0], [5, 4, 1, 0], [6, 5, 0, 0], [4, 3, 0, 0], [4, 0, 0, 0],
];

// A lone allowance can use a longer, balanced pair of bars on wide screens.
const singleLayouts = [[16, 16, 1, 1], [14, 14, 1, 1], ...meterLayouts];

// The shortest complete row is "C38% 5h 64% 7d 42%". Reserve this before
// spending columns on a longer health label, separators, counts or meters.
export function compactUsageWidth({ percent, quotas }: Metrics) {
  return 1 + (percent == null ? 1 : String(percent).length + 1) +
    quotas.reduce((total, q) => total + q.name.length + 3 + String(q.left).length, 0);
}

function tokenCount(breakdown: Metrics['contextBreakdown']): string {
  if (!breakdown) return '';
  const { used, total, percent } = breakdown;
  const compact = (n: number) => n >= 1000 ? Math.round(n / 100) * 100 : n;
  const a = compact(used), b = compact(total);
  // Keep the exact counts if abbreviation would change the displayed ratio.
  if (Math.round(a / b * 100) !== percent) return '  ' + used + '/' + total;
  const format = (n: number) => n >= 1000 ? n / 1000 + 'k' : String(n);
  return '  ' + format(a) + '/' + format(b);
}

function meter(line: Line, style: Style, pct: number, size: number, color?: string) {
  if (!size) return;
  const n = pct === 0 ? 0 : pct === 100 ? size : Math.max(1, Math.min(size - 1, Math.round(pct * size / 100)));
  if (n) line.push(cell(style.symbols.full.repeat(n), color));
  if (n < size) line.push(cell(style.symbols.empty.repeat(size - n), style.track));
  line.push(cell(' '));
}

export function sampleMeter(style: Style) {
  const cells: Line = [];
  meter(cells, style, 50, 10, style.ctx);
  return cells;
}

export function usage(metrics: Metrics, columns: number, style: Style, short = false): Line {
  const { contextBreakdown, percent, quotas } = metrics;
  const { ascii, muted, zh } = style;
  function pressureColor(used: number, base: string) {
    const level = usagePressure(used);
    return level === 'danger' ? style.danger : level === 'warning' ? style.warn : base;
  }
  const ctxColor = percent == null ? muted : pressureColor(percent, style.ctx);
  const ctxValue = percent == null ? unknownPercent(ascii) : percent + '%';
  const count = tokenCount(contextBreakdown);
  const windows = quotas.map(q => ({
    ...q, value: q.left + '%', reset: q.reset ? ' ' + style.symbols.reset + q.reset : '',
    color: pressureColor(100 - q.left, q.name === '5h' ? style.short : style.week),
  }));
  const line: Line = [];
  // Prefer the meaning of each percentage to a longer meter. In compact
  // splits the two allowances share one "left" label.
  const base = compactUsageWidth(metrics) + contextLabel.length - 1;
  if (base <= columns) {
    const divider = ' ' + style.symbols.pipe + ' ';

    // Allow for 100%, reset clocks like 2h15m, and 999.9k/999.9k. A tick
    // across a digit boundary should not make the meters resize.
    const available = columns - (percent == null ? 5 : 13) - windows.length * 15;
    const resets = windows.reduce((sum, q) => sum + (q.reset ? Math.max(7, q.reset.length) : 0), 0);
    const tokens = count ? Math.max(15, count.length) : 0;
    // A single row has to share space with the model and status. Use
    // three short meters and one shared allowance label before expanding.
    const mini = short && percent != null && windows.length > 0 &&
      columns >= 8 + windows.length * 8 + 7 + 4 + windows.length * 3 && available < 5 + windows.length * 4;
    const layouts = windows.length === 1 ? singleLayouts : meterLayouts;
    const [bar, quotaBar, reset, counts] = mini ? [3, 2, 0, 0] : layouts.find(([ctx, quota, clock, pair]) => {
      const bars = (percent == null ? 0 : ctx + 1) + (quota ? windows.length * (quota + 1) : 0);
      return bars + clock * resets + pair * tokens <= available;
    }) ?? [0, 0, 0, 0];
    const spare = columns - base - (mini ? 4 + windows.length * 3 : 0);
    const explainCtx = percent != null && spare >= (windows.length ? 12 : 5);
    const extra = spare - (explainCtx ? 5 : 0);
    const full = !mini && extra >= windows.length * 7;
    // Never put "left" next to CTX's used percentage. Treat the allowances
    // as one group until there is room to explain each one individually.
    const sharedLabel = !full && extra >= 7;
    line.push(cell(explainCtx && zh ? usedLabel : contextLabel, muted));
    if (percent != null) meter(line, style, percent, bar, ctxColor);
    line.push(cell(ctxValue, ctxColor, percent != null));
    if (explainCtx && !zh) line.push(cell(' used', muted));
    // A lone quota has room to keep its label and permission at fixed
    // positions as percentages, token counts and countdowns change.
    const aligned = !short && windows.length === 1 && full && bar > 0 && quotaBar > 0;
    const ctxSlack = aligned && percent != null ? 4 - ctxValue.length + counts * (tokens - count.length) : 0;
    const beforeCount = counts && count ? Math.floor(ctxSlack / 2) : 0;
    if (counts && count) line.push(cell(' '.repeat(beforeCount) + count, muted));
    if (sharedLabel) line.push(cell(divider + (zh ? '剩余' : 'left'), muted));
    for (const q of windows) {
      const note = full ? (zh ? ' 剩余' : ' left') : '';
      const separated = full || (!sharedLabel && extra >= 2 && q === windows[0]);
      line.push(cell(' '.repeat(ctxSlack - beforeCount) + (separated ? divider : ' '), muted), cell(q.name + note + ' ', muted));
      meter(line, style, q.left, quotaBar, q.color);
      line.push(cell(q.value, q.color, true));
      const clock = reset ? q.reset : '';
      const tail = aligned ? ' '.repeat(4 - q.value.length + (clock ? Math.max(0, 7 - clock.length) : 0)) : '';
      if (clock || tail) line.push(cell(clock + tail, muted));
    }
    return line;
  }
  // Extremely narrow splits can only show a subset. Give a depleted window
  // precedence over a healthy context and avoid dangling, unlabeled numbers.
  let left = columns;
  function add(value: string, color?: string) {
    if (value.length > left) return;
    line.push(cell((line.length ? ' ' : '') + value, color, true));
    left -= value.length + 1;
  }
  const urgent = windows.filter(q => usagePressure(100 - q.left) === 'danger').sort((a, b) => a.left - b.left);
  for (const q of urgent) add(q.name + ' ' + q.value, q.color);
  add('C' + ctxValue, ctxColor);
  for (const q of windows) if (!urgent.includes(q)) add(q.name + ' ' + q.value, q.color);
  return line.length ? line : [cell(ascii ? '-' : '…', muted)];
}
