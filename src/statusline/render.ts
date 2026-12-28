import { basename } from 'node:path';
import { terminalStyle, truncate, visualLength, type TerminalStyle } from '../render/colors.js';
import { isChinese } from '../render/locale.js';
import { formatCompoundDuration } from '../utils/format-age.js';
import { label, measurements, statusName, validCount, type Reading, type Snapshot } from './snapshot.js';

const ribbon = { ink: '#111522', model: '#C6ACFF', project: '#8BC9FF', branch: '#64E4E0',
  active: '#94F1B0', ready: '#B5E6D8', waiting: '#FFC581' };
const dark = { muted: '#A2AEC3', track: '#464F63', ctx: '#64E4E0', short: '#94F1B0', week: '#C6ACFF',
  accent: '#8BC9FF', warn: '#FFC581', danger: '#FF8C91' };
const light = { muted: '#526078', track: '#CAD4E3', ctx: '#006D73', short: '#12693E', week: '#6844A6',
  accent: '#235BA3', warn: '#965200', danger: '#B52037' };

export interface Cell { value: string; color?: string; background?: string; bold?: boolean }
type Line = Cell[];
const cell = (value: string, color?: string, bold = false): Cell => ({ value, color, bold });
const width = (line: Line) => line.reduce((n, c) => n + visualLength(c.value), 0);

function appearance(style: TerminalStyle) {
  const palette = style.light ? light : dark;
  return { ...palette, color: style.color, ascii: style.ascii || !style.color,
    muted: style.highContrast ? undefined : palette.muted, zh: style.chinese ?? isChinese };
}
type Style = ReturnType<typeof appearance>;

function identity({ thread }: Snapshot, data: Reading, columns: number, style: Style): Line {
  const { model, agent } = thread;
  const { ascii, color, zh } = style;
  const fit = (value: string, limit: number) => truncate(value, limit, ascii ? '.' : '…');
  const name = label(model.display_name) || label(model.id) || 'Codex';
  const effort = label(model.reasoning_level);
  const fast = ['priority', 'fast'].includes(model.service_tier ?? '') ||
    label(model.service_tier_display_name).toLowerCase() === 'fast';
  const state = agent.state;
  const status = statusName(state, zh);
  const dot = state === 'ready' ? '✓ ' : state === 'waiting' ? '! ' : '● ';
  const accent = state === 'waiting' ? ribbon.waiting : state === 'ready' ? ribbon.ready : ribbon.active;
  const prefix = ascii ? '' : '✦ ';
  const suffix = fast ? ascii ? ' Fast' : ' ϟ' : '';
  const level = effort ? ' ' + effort : '';
  const full = fit(name, 27) + level;
  const short = name.split(' ', 1)[0];

  // Reserve the state and complete reasoning level before fitting directories
  // and decorations. A Powerline segment costs two spaces and one separator.
  const cost = color && ascii ? 2 : 3;
  const room = columns - visualLength(status) - 2 * cost + (color ? 0 : cost);
  let modelText = prefix + full + suffix;
  let mark = ascii ? '' : dot;
  if (visualLength(modelText + mark) > room) {
    mark = '';
    const compact = short + level;
    const budget = room - visualLength(level);
    const choice = [full + suffix, full, compact].find(v => visualLength(v) <= room) ??
      (budget >= 8 ? fit(short, budget) + level : undefined);
    if (!choice) {
      const space = columns - visualLength(status) - 1;
      const plain = [full, compact, short].find(v => visualLength(v) <= space) ??
        (space >= 6 ? fit(short, space) : undefined);
      const line = plain ? [cell(plain + ' ', style.week, true)] : [];
      line.push(cell(fit(status, columns), state === 'waiting' ? style.warn : style.short, true));
      return line;
    }
    modelText = choice;
  }
  const line: Line = [];
  let before: string | undefined;
  function segment(value: string, background: string) {
    if (!color) {
      if (line.length) line.push(cell(' | '));
      line.push(cell(value));
    } else {
      if (before && !ascii) line.push({ value: '', color: before, background });
      line.push({ value: ' ' + value + ' ', color: ribbon.ink, background, bold: true });
    }
    before = background;
  }
  segment(modelText, ribbon.model);
  let spare = room - visualLength(modelText + mark);
  const branch = label(data.branch);
  const icon = ascii ? 0 : 2;
  const branchRoom = Math.min(18, spare - cost - icon);
  const git = branch && branchRoom >= Math.min(5, visualLength(branch)) ? fit(branch, branchRoom) : '';
  if (git) spare -= cost + icon + visualLength(git);
  const projectRoom = Math.min(20, spare - cost - icon);
  if (projectRoom > 0) {
    const project = label(basename(thread.workspace.cwd));
    if (project && projectRoom >= Math.min(6, visualLength(project))) {
      segment((ascii ? '' : ' ') + fit(project, projectRoom), ribbon.project);
    }
  }
  if (git) segment((ascii ? '' : ' ') + git, ribbon.branch);
  segment(mark + status, accent);
  if (color && !ascii) line.push(cell('', before));
  return line;
}

type Metrics = ReturnType<typeof measurements>;
const compactCount = (n: number) => n >= 1000 ? Number((n / 1000).toFixed(1)) + 'k' : String(n);

function usage({ used, capacity, percent, quotas }: Metrics, columns: number, style: Style): Line {
  const { ascii, muted, zh } = style;
  const ctxColor = percent == null ? muted : percent >= 90 ? style.danger : percent >= 75 ? style.warn : style.ctx;
  const ctxValue = percent == null ? (ascii ? '-' : '—') : percent + '%';
  const count = percent != null && validCount(used) && validCount(capacity) && capacity > 0
    ? '  ' + compactCount(used) + '/' + compactCount(capacity) : '';
  const windows = quotas.map(q => ({
    ...q, value: q.left + '%', reset: q.reset ? (ascii ? ' ~' : ' ↻') + q.reset : '',
    color: q.left <= 10 ? style.danger : q.left <= 25 ? style.warn : q.name === '5h' ? style.short : style.week,
  }));
  const line: Line = [];
  function meter(pct: number, size: number, color?: string) {
    if (!size) return;
    const n = pct === 0 ? 0 : pct === 100 ? size : Math.max(1, Math.min(size - 1, Math.round(pct * size / 100)));
    if (n) line.push(cell((ascii ? '#' : '▮').repeat(n), color));
    if (n < size) line.push(cell((ascii ? '-' : '▮').repeat(size - n), style.track));
    line.push(cell(' '));
  }

  // Measure optional parts once. Build only the selected row, keeping whole
  // percentages even when a reset clock rolls from minutes to hours.
  const base = 4 + ctxValue.length + windows.reduce((sum, q) => sum + q.name.length + 2 + q.value.length, 0);
  const resets = windows.reduce((sum, q) => sum + q.reset.length, 0);
  const notes = (percent == null ? 0 : 5) + windows.length * 5;
  for (const [bar, quotaBar, reset, counts, explain, gap] of [
    [11, 10, 1, 1, 1, 3], [8, 7, 1, 1, 1, 3], [8, 6, 1, 0, 1, 3],
    [5, 4, 1, 0, 1, 3], [6, 5, 0, 0, 1, 3], [4, 3, 0, 0, 1, 3],
    [10, 0, 0, 0, 0, 3], [8, 0, 0, 0, 0, 3], [4, 0, 0, 0, 0, 1], [0, 0, 0, 0, 0, 1],
  ]) {
    const bars = (bar && percent != null ? bar + 1 : 0) + (quotaBar ? windows.length * (quotaBar + 1) : 0);
    if (base + bars + windows.length * (gap - 1) + reset * resets + counts * count.length + explain * notes > columns) continue;
    line.push(cell(explain && zh && percent != null ? 'CTX 已用 ' : 'CTX ', muted));
    if (percent != null) meter(percent, bar, ctxColor);
    line.push(cell(ctxValue, ctxColor, percent != null));
    if (explain && !zh && percent != null) line.push(cell(' used', muted));
    if (counts && count) line.push(cell(count, muted));
    for (const q of windows) {
      const note = explain ? (zh ? ' 剩余' : ' left') : '';
      line.push(cell(gap === 1 ? ' ' : ascii ? ' | ' : ' │ ', muted), cell(q.name + note + ' ', muted));
      meter(q.left, quotaBar, q.color);
      line.push(cell(q.value, q.color, true));
      if (reset && q.reset) line.push(cell(q.reset, muted));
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
  for (const q of windows.filter(q => q.left <= 10).sort((a, b) => a.left - b.left)) add(q.name + ' ' + q.value, q.color);
  add('C' + ctxValue, ctxColor);
  for (const q of windows) if (q.left > 10) add(q.name + ' ' + q.value, q.color);
  return line.length ? line : [cell(ascii ? '-' : '…', muted)];
}

class Row {
  room: number;
  constructor(readonly cells: Line, columns: number) { this.room = columns - width(cells); }

  append(cells: Line): boolean {
    const space = this.cells.length ? '  ' : '';
    const cost = width(cells) + space.length;
    if (cost > this.room) return false;
    if (space) this.cells.push(cell(space));
    this.cells.push(...cells);
    this.room -= cost;
    return true;
  }
}

export function renderStatusline(snapshot: Snapshot, data: Reading, columns: number,
  terminal: TerminalStyle = terminalStyle): Line[] {
  const style = appearance(terminal);
  const { ascii, zh, muted } = style;
  const available = Math.max(1, Math.min(columns, 512));
  const metrics = measurements(snapshot, data.now);
  const first = new Row(identity(snapshot, data, available, style), available);
  const second = new Row(usage(metrics, available, style), available);
  const third = new Row([], available);
  const speed = validCount(data.tps) ? [cell(data.tps.toFixed(1), undefined, true), cell(' tok/s', muted)] : [];
  const deferSpeed = speed.length && !first.append(speed);
  if (validCount(data.ttftMs)) first.append([cell('TTFT ', muted), cell((data.ttftMs / 1000).toFixed(1) + 's', undefined, true)]);
  if (metrics.cache != null) first.append([cell(zh ? '缓存 ' : 'Cache ', muted), cell(metrics.cache + '%', undefined, true)]);

  const { thread } = snapshot;
  const busy = thread.agent.state !== 'ready' || !!data.agents?.length;
  const permission = label(thread.permissions?.display_name);
  if (busy) {
    const names = data.agents;
    const spacious = available >= 68;
    function group(cells: Line) {
      if (third.cells.length && spacious && third.append([cell(ascii ? '|  ' : '│  ', muted), ...cells])) return;
      third.append(cells);
    }
    if (names?.length) {
      const icon = !ascii && available >= 39 ? '◌ ' : '';
      third.append([cell(icon + (zh ? '子代理 ' : 'Agents '), muted), cell(String(names.length), undefined, true)]);
      if (spacious) for (const [i, agent] of names.slice(0, 2).entries()) {
        const name = label(agent);
        if (name && third.room >= 32) third.append([cell(ascii ? '* ' : '● ', i ? style.short : style.week),
          cell(truncate(name, Math.min(12, third.room - 24), ascii ? '.' : '…'))]);
      }
    }
    if (data.plan) group([cell(zh ? '计划 ' : 'Plan ', style.accent), cell(data.plan.done + '/' + data.plan.total)]);
    if (validCount(data.mcps)) group([cell('MCP ', muted), cell(String(data.mcps), undefined, true)]);
    if (validCount(data.skills)) group([cell(zh ? '技能 ' : 'Skills ', muted), cell(String(data.skills), undefined, true)]);
    const hasActivity = third.cells.length > 0;
    if (deferSpeed) third.append(speed);
    if (thread.agent.state !== 'ready' && validCount(data.startedAt) && data.startedAt <= data.now) {
      group([cell(zh ? '本轮 ' : 'Turn ', muted), cell(formatCompoundDuration(data.now - data.startedAt))]);
    }
    if (!hasActivity && permission && (available >= 60 || !third.cells.length)) third.append([cell(permission, muted)]);
    if (!third.cells.length) {
      const count = thread.usage.total?.output_tokens;
      const fallback = validCount(count) ? (zh ? '输出 ' : 'Out ') + count : label(thread.model.provider) || 'Codex';
      third.append([cell(truncate(fallback, available, ascii ? '.' : '…'), muted)]);
    }
  } else if (permission && (available >= 60 || metrics.percent == null)) second.append([cell(permission, muted)]);
  const last = busy ? third : second;
  const keys = data.keys ?? 'S';
  const overview = keys.includes('H') ? (ascii ? 'C-b H ' : '⌃B ⇧H ') + (zh ? '总览' : 'Overview') : '';
  const details = data.details && keys.includes('S') ? (ascii ? 'C-b S ' : '⌃B ⇧S ') + (zh ? '详情' : 'Details') : '';
  const shortcuts = [overview, details].filter(Boolean).join('  ');
  const hint = [shortcuts, overview, details].find(s => s && last.room - visualLength(s) >= 3);
  if (hint) last.cells.push(cell(' '.repeat(last.room - visualLength(hint)) + hint, muted));
  const lines = busy ? [first.cells, second.cells, third.cells] : [first.cells, second.cells];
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
        // In Codex 0.180 setting maxLines on a text node trims both ends
        // even with preserveWhitespace. Keep the separator cells intact.
        const element = { type: 'text', props: { color, preserveWhitespace: true, weight: bold ? 'bold' : undefined }, children: [value] };
        return background ? { type: 'row', props: { gap: 0, background }, children: [element] } : element;
      }),
    })),
  };
}
