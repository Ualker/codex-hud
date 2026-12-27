import { basename } from 'node:path';
import { truncate, visualLength } from '../render/colors.js';
import { text } from '../render/locale.js';
import { formatCompoundDuration } from '../utils/format-age.js';
import { label, measurements, validCount, type Reading, type Snapshot } from './snapshot.js';

const ink = '#111522', lavender = '#C6ACFF', blue = '#8BC9FF', cyan = '#64E4E0';
const green = '#94F1B0', amber = '#FFC581', red = '#FF8C91', muted = '#97A3BA';

export interface Cell { value: string; color?: string; background?: string; bold?: boolean }
type Line = Cell[];
const cell = (value: string, color?: string, bold = false): Cell => ({ value, color, bold });
const width = (line: Line) => line.reduce((n, c) => n + visualLength(c.value), 0);

interface Style { ascii: boolean; color: boolean }

function identity({ thread }: Snapshot, data: Reading, columns: number, style: Style) {
  const { model, agent } = thread;
  const { ascii, color } = style;
  const name = label(model.display_name) || label(model.id) || 'Codex';
  const fast = ['priority', 'fast'].includes(model.service_tier ?? '') ||
    label(model.service_tier_display_name).toLowerCase() === 'fast';
  const detail = [name, label(model.reasoning_level), fast && (ascii ? 'Fast' : 'ϟ')].filter(Boolean).join(' ');
  const state = agent.state;
  const status = state[0].toUpperCase() + state.slice(1);
  const dot = state === 'ready' ? '✓' : state === 'waiting' ? '!' : '●';
  const accent = state === 'waiting' ? amber : green;
  const project = label(basename(thread.workspace.cwd));
  const branch = label(data.branch);

  function ribbon(parts: [string, string][]): Line {
    const line: Line = [];
    let before: string | undefined;
    for (const [value, background] of parts) {
      if (!color) {
        if (line.length) line.push(cell(' | '));
        line.push(cell(value));
      } else {
        if (before && !ascii) line.push({ value: '', color: before, background });
        line.push({ value: ' ' + value + ' ', color: ink, background, bold: true });
      }
      before = background;
    }
    if (color && !ascii) line.push(cell('', before));
    return line;
  }

  // Prefer entire segments over wrapping the ribbon. Keep the state even
  // when a long model name or a CJK branch has to be shortened.
  const fit = (value: string, limit: number) => truncate(value, limit, ascii ? '.' : '…');
  let line: Line = [cell(fit(status, columns), accent, true)];
  for (const [modelWidth, projectWidth, branchWidth] of [[27, 20, 18], [22, 12, 11], [19, 0, 9], [15, 0, 6], [14, 0, 0], [8, 0, 0]]) {
    const parts: [string, string][] = [[(ascii || modelWidth < 14 ? '' : '✦ ') +
      fit(modelWidth < 14 ? name : detail, modelWidth), lavender]];
    if (project && projectWidth) parts.push([(ascii ? '' : ' ') + fit(project, projectWidth), blue]);
    if (branch && branchWidth) parts.push([(ascii ? '' : ' ') + fit(branch, branchWidth), cyan]);
    parts.push([(ascii ? '' : dot + ' ') + status, accent]);
    const candidate = ribbon(parts);
    if (width(candidate) <= columns) { line = candidate; break; }
  }
  return line;
}

type Metrics = ReturnType<typeof measurements>;

function usage(metrics: Metrics, columns: number, ascii: boolean): Line {
  const { used, capacity, percent, quotas } = metrics;
  const compact = (n: number) => n >= 1000 ? Number((n / 1000).toFixed(1)) + 'k' : String(n);
  const ctxColor = percent == null ? muted : percent >= 90 ? red : percent >= 75 ? amber : cyan;
  function meter(pct: number, length: number, color: string): Line {
    if (!length) return [];
    const n = Math.round(pct * length / 100);
    return [cell((ascii ? '#' : '▮').repeat(n), color),
      cell((ascii ? '-' : '▮').repeat(length - n), '#495163'), cell(' ')];
  }
  for (const [bar, quotaBar, resets, counts, gap] of [
    [11, 10, 1, 1, 3], [8, 7, 1, 1, 3], [8, 6, 1, 0, 3],
    [10, 0, 0, 0, 3], [8, 0, 0, 0, 3], [4, 0, 0, 0, 1], [0, 0, 0, 0, 1],
  ]) {
    const line = [cell('CTX ', muted)];
    if (percent == null) line.push(cell(ascii ? '-' : '—', muted));
    else {
      line.push(...meter(percent, bar, ctxColor), cell(percent + '%', ctxColor, true));
      if (counts && validCount(used) && validCount(capacity) && capacity > 0) {
        line.push(cell('  ' + compact(used) + '/' + compact(capacity), muted));
      }
    }
    for (const quota of quotas) {
      const color = quota.left <= 10 ? red : quota.left <= 25 ? amber : quota.name === '5h' ? green : amber;
      line.push(cell(gap === 1 ? ' ' : ascii ? ' | ' : ' │ ', muted), cell(quota.name + ' ', muted),
        ...meter(quota.left, quotaBar, color), cell(quota.left + '%', color, true));
      if (resets && quota.reset) line.push(cell((ascii ? ' ~' : ' ↻') + quota.reset, muted));
    }
    if (width(line) <= columns) return line;
  }
  const compactUsage = ['C' + (percent ?? '-') + (percent == null ? '' : '%'),
    ...quotas.map(q => q.name + ' ' + q.left + '%')].join(' ');
  return [cell(truncate(compactUsage, columns, ascii ? '.' : '…'), ctxColor)];
}

export function renderStatusline(snapshot: Snapshot, data: Reading, columns: number,
  style: Style = { ascii: false, color: true }): Line[] {
  const available = Math.max(1, Math.min(columns, 512));
  const metrics = measurements(snapshot, data.now);
  const first = identity(snapshot, data, available, style);
  const second = usage(metrics, available, style.ascii || !style.color);
  const third: Line = [];
  function append(line: Line, cells: Line, gap = 2): boolean {
    const space = line.length ? gap : 0;
    if (width(line) + space + width(cells) > available) return false;
    if (space) line.push(cell(' '.repeat(space)));
    line.push(...cells);
    return true;
  }
  const speed = validCount(data.tps) ? [cell(data.tps.toFixed(1), undefined, true), cell(' tok/s', muted)] : [];
  const deferSpeed = speed.length && !append(first, speed);
  if (validCount(data.ttftMs)) append(first, [cell('TTFT ', muted), cell((data.ttftMs / 1000).toFixed(1) + 's', undefined, true)]);
  if (metrics.cache != null) append(first, [cell('Cache ', muted), cell(metrics.cache + '%', undefined, true)]);

  const { thread } = snapshot;
  const busy = thread.agent.state !== 'ready' || !!data.agents?.length;
  const permission = label(thread.permissions?.display_name);
  if (busy) {
    const names = data.agents;
    const spacious = available >= 68;
    function group(cells: Line) {
      if (third.length && spacious && append(third, [cell(style.ascii ? '|  ' : '│  ', muted), ...cells])) return;
      append(third, cells);
    }
    if (names?.length) {
      const icon = !style.ascii && available >= 39 ? '◌ ' : '';
      append(third, [cell(icon + 'Agents ', muted), cell(String(names.length), undefined, true)]);
      if (spacious) for (const [i, agent] of names.slice(0, 2).entries()) {
        append(third, [cell(style.ascii ? '* ' : '● ', i ? green : lavender), cell(truncate(label(agent), 12, style.ascii ? '.' : '…'))]);
      }
    }
    if (data.plan) group([cell('Plan ', blue), cell(data.plan.done + '/' + data.plan.total)]);
    if (validCount(data.mcps)) group([cell('MCP ', muted), cell(String(data.mcps), undefined, true)]);
    if (validCount(data.skills)) group([cell('Skills ', muted), cell(String(data.skills), undefined, true)]);
    const hasActivity = third.length > 0;
    if (deferSpeed) append(third, speed);
    if (!hasActivity && thread.agent.state !== 'ready' && validCount(data.startedAt) && data.startedAt <= data.now) {
      append(third, [cell('Turn ', muted), cell(formatCompoundDuration(data.now - data.startedAt))]);
    }
    if (!hasActivity && permission && (available >= 60 || !third.length)) append(third, [cell(permission, muted)]);
    if (!third.length) {
      const count = thread.usage.total?.output_tokens;
      const fallback = validCount(count) ? 'Out ' + count : label(thread.model.provider) || 'Codex';
      third.push(cell(truncate(fallback, available, style.ascii ? '.' : '…'), muted));
    }
  } else if (permission && (available >= 60 || metrics.percent == null)) append(second, [cell(permission, muted)]);
  const last = busy ? third : second;
  if (data.details) {
    const hint = (style.ascii ? 'C-b S ' : '⌃B ⇧S ') + text('Details', '详情');
    const pad = available - width(last) - visualLength(hint);
    if (pad >= 3) last.push(cell(' '.repeat(pad) + hint, muted));
  }
  const lines = busy ? [first, second, third] : [first, second];
  return style.color ? lines : lines.map(line => line.map(({ value }) => ({ value })));
}

// Codex supports backgrounds on row nodes only. Nest each painted segment
// in its own content-width row so the last one never fills the viewport.
export function toUiTree(lines: Line[]) {
  return {
    type: 'col', props: { gap: 0 },
    children: lines.map(line => ({
      type: 'row', props: { gap: 0, wrap: 'nowrap' },
      children: line.filter(c => c.value).map(({ value, color, background, bold }) => {
        const element = { type: 'text', props: { color, preserveWhitespace: true, weight: bold ? 'bold' : undefined }, children: [value] };
        return background ? { type: 'row', props: { gap: 0, background }, children: [element] } : element;
      }),
    })),
  };
}
