import { basename } from 'node:path';
import { terminalStyle, truncate, usagePressure, visualLength, type TerminalStyle } from '../render/colors.js';
import { isChinese } from '../render/locale.js';
import { formatCompoundDuration } from '../utils/format-age.js';
import { footerSymbols, metrics as defaultMetrics } from '../utils/terminal-style.js';
import { bindingLabels, contextLabel, linkingBadge, unknownPercent, usedLabel } from './format.js';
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
  const custom = style.color && !style.highContrast ? style.colors : undefined;
  const ascii = style.ascii || !style.color;
  const nerd = !ascii && style.nerd === true;
  return { ...palette, color: style.color, ascii, nerd, symbols: footerSymbols(ascii, nerd, style.highContrast),
    accent: custom?.accent ?? palette.accent, ctx: custom?.ctx ?? palette.ctx,
    short: custom?.['5h'] ?? palette.short, week: custom?.['7d'] ?? palette.week,
    track: style.highContrast ? palette.muted : palette.track,
    muted: style.highContrast ? undefined : palette.muted, zh: style.chinese ?? isChinese };
}
type Style = ReturnType<typeof appearance>;

function identity({ thread }: Snapshot, data: Reading, columns: number, style: Style): Line {
  const { model, agent } = thread;
  const { ascii, color, nerd, zh, symbols } = style;
  const fit = (value: string, limit: number) => truncate(value, limit, ascii ? '.' : '…');
  const name = label(model.display_name) || label(model.id) || 'Codex';
  const effort = label(model.reasoning_level);
  const fast = ['priority', 'fast'].includes(model.service_tier ?? '') ||
    label(model.service_tier_display_name).toLowerCase() === 'fast';
  const state = agent.state;
  const status = statusName(state, zh);
  const dot = state === 'ready' ? symbols.ready : state === 'waiting' ? symbols.wait : symbols.busy;
  const accent = state === 'waiting' ? ribbon.waiting : state === 'ready' ? ribbon.ready : ribbon.active;
  const prefix = symbols.model;
  const suffix = fast ? symbols.fast : '';
  const level = effort ? ' ' + effort : '';
  const full = fit(name, 27) + level;
  const short = name.split(' ', 1)[0];

  // A plain color block only needs padding. Only a patched font can
  // reliably draw the Powerline dividers and private-use project symbols.
  const cost = color && !nerd ? 2 : 3;
  const labelSpace = columns - 2 * cost + (color ? 0 : cost);
  const room = labelSpace - visualLength(status);
  let modelText = prefix + full + suffix;
  let mark = dot;
  if (visualLength(modelText + mark) > room) {
    mark = '';
    const compact = short + level;
    const budget = room - visualLength(level);
    const choice = [full + suffix, full, compact, short].find(v => visualLength(v) <= room) ??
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
      if (before && nerd) line.push({ value: symbols.divider, color: before, background });
      line.push({ value: ' ' + value + ' ', color: ribbon.ink, background, bold: true });
    }
    before = background;
  }
  segment(modelText, ribbon.model);
  // Leave space for Thinking/Starting so state transitions do not shuffle
  // the directory and branch in and out of an otherwise unchanged ribbon.
  let spare = labelSpace - visualLength(statusName('thinking', zh)) - visualLength(modelText + mark);
  const branch = label(data.branch);
  const { branch: branchPrefix, folder } = symbols;
  function take(value: string, prefix: string, min: number, max: number) {
    const room = Math.min(max, spare - cost - visualLength(prefix));
    if (!value || room < Math.min(min, visualLength(value))) return '';
    const result = prefix + fit(value, room);
    spare -= cost + visualLength(result);
    return result;
  }
  // In a split, the project distinguishes two checkouts on main. Prefer
  // a feature branch when it carries more specific worktree information.
  const ordinary = branch === 'main' || branch === 'master';
  const feature = ordinary ? '' : take(branch, branchPrefix, 5, 18);
  const project = take(label(basename(thread.workspace.cwd)), folder, 6, 20);
  const git = ordinary ? take(branch, branchPrefix, 5, 18) : feature;
  if (project) segment(project, ribbon.project);
  if (git) segment(git, ribbon.branch);
  segment(mark + status, accent);
  if (nerd) line.push(cell(symbols.end, before));
  return line;
}

type Metrics = ReturnType<typeof measurements>;

// In order of preference: context cells, allowance cells, resets, counts.
const meterLayouts = [
  [11, 10, 1, 1], [8, 7, 1, 1], [6, 5, 1, 1], [5, 4, 1, 1],
  [8, 6, 1, 0], [5, 4, 1, 0], [6, 5, 0, 0], [4, 3, 0, 0], [4, 0, 0, 0],
];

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

export function sampleMeter(terminal: TerminalStyle) {
  const style = appearance(terminal);
  const cells: Line = [];
  meter(cells, style, 50, 10, style.ctx);
  return cells;
}

function usage({ contextBreakdown, percent, quotas }: Metrics, columns: number, style: Style, short = false): Line {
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
  const base = contextLabel.length + ctxValue.length + windows.reduce((sum, q) => sum + q.name.length + 2 + q.value.length, 0);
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
    const [bar, quotaBar, reset, counts] = mini ? [3, 2, 0, 0] : meterLayouts.find(([ctx, quota, clock, pair]) => {
      const bars = (percent == null ? 0 : ctx + 1) + (quota ? windows.length * (quota + 1) : 0);
      return bars + clock * resets + pair * tokens <= available;
    }) ?? [0, 0, 0, 0];
    const spare = columns - base - (mini ? 4 + windows.length * 3 : 0);
    const explainCtx = percent != null && spare >= (windows.length ? 12 : 5);
    const extra = spare - (explainCtx ? 5 : 0);
    const full = !mini && extra >= windows.length * 7;
    const separated = full || extra >= 2 * windows.length && extra < 5;
    line.push(cell(explainCtx && zh ? usedLabel : contextLabel, muted));
    if (percent != null) meter(line, style, percent, bar, ctxColor);
    line.push(cell(ctxValue, ctxColor, percent != null));
    if (explainCtx && !zh) line.push(cell(' used', muted));
    if (counts && count) line.push(cell(count, muted));
    if (!full && extra >= 5) {
      const gap = extra >= 7 ? divider : ' ';
      line.push(cell(gap + (zh ? '剩余' : 'left'), muted));
    }
    for (const q of windows) {
      const note = full ? (zh ? ' 剩余' : ' left') : '';
      line.push(cell(separated ? divider : ' ', muted), cell(q.name + note + ' ', muted));
      meter(line, style, q.left, quotaBar, q.color);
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
  const urgent = windows.filter(q => usagePressure(100 - q.left) === 'danger').sort((a, b) => a.left - b.left);
  for (const q of urgent) add(q.name + ' ' + q.value, q.color);
  add('C' + ctxValue, ctxColor);
  for (const q of windows) if (!urgent.includes(q)) add(q.name + ' ' + q.value, q.color);
  return line.length ? line : [cell(ascii ? '-' : '…', muted)];
}

class Row {
  room: number;
  constructor(readonly cells: Line, columns: number) { this.room = columns - width(cells); }

  append(cells: Line, align: 'left' | 'right' = 'left', minGap = 2): boolean {
    const length = width(cells);
    const gap = this.cells.length ? minGap : 0;
    if (!cells.length || length + gap > this.room) return false;
    const space = align === 'right' ? this.room - length : gap;
    if (space) this.cells.push(cell(' '.repeat(space)));
    this.cells.push(...cells);
    this.room -= length + space;
    return true;
  }
}

// The shared provider receives a thread ID, no terminal. Put the live
// percentages on the one row that survives even in a 14-line terminal.
// Keep it on one row: a second row adds an ellipsis in Codex's short mode.
export function renderUnrouted(snapshot: Snapshot, now: number, expired: boolean): Line[] {
  const style = appearance({ ascii: true, color: false, chinese: false });
  const row = new Row(usage(measurements(snapshot, now), 32 - linkingBadge.length - 1, style), 56);
  row.append([cell(linkingBadge)], 'left', 1);
  if (expired) row.append([cell('codex-hud --doctor')]);
  else {
    const { model } = snapshot.thread;
    const name = (label(model.display_name) || label(model.id)).replace(/[^ -~]/g, '').trim() || 'Codex';
    row.append([cell(truncate(name, row.room - 2, '.'))]);
  }
  return [row.cells.map(({ value }) => ({ value }))];
}

export function renderStatusline(snapshot: Snapshot, data: Reading, columns: number,
  terminal: TerminalStyle = terminalStyle, height = Infinity): Line[] {
  const style = appearance(terminal);
  const { ascii, zh, muted } = style;
  const available = Math.max(1, Math.min(columns, 512));
  const metrics = measurements(snapshot, data.now);
  const { thread } = snapshot;
  const busy = thread.agent.state !== 'ready' || !!data.agents?.length;
  const pending = data.bindingStatus ? bindingLabels[data.bindingStatus][zh ? 1 : 0] : '';
  function finish(...lines: Line[]) {
    return style.color ? lines : lines.map(line => line.map(({ value }) => ({ value })));
  }

  // Codex 0.180 truncates the whole tree after one row below 15 terminal
  // rows and two below 21. Keep the usage row even in stable-height mode.
  if (height < 15) {
    // Leave room for the model and state only after all three percentages.
    const badge = pending ? visualLength(pending) + 2 : 0;
    const room = available - badge;
    // First the percentages, then the state and a short model. Grow the
    // meters before expanding the ribbon. No all-or-nothing width cutoff.
    const reserved = Math.min(28, Math.max(17, room - 60));
    const budget = Math.min(available, Math.max(24, Math.min(room, Math.max(28, room - reserved))));
    const row = new Row(usage(metrics, budget, style, true), available);
    if (available < 24) return finish(row.cells);
    // Never let a shorter, reassuring "Ready" displace a health warning.
    if (pending && !row.append([cell(pending, style.accent)], 'left', row.room === badge - 1 ? 1 : 2)) {
      return finish(row.cells);
    }
    if (row.room >= visualLength(statusName(thread.agent.state, zh)) + 2) {
      const space = metrics.quotas.length === 2 && metrics.percent != null && budget < 60
        ? Math.min(reserved, row.room) : row.room;
      row.append(identity(snapshot, data, space - 2, style), 'right');
    }
    return finish(row.cells);
  }

  const first = new Row(identity(snapshot, data, available, style), available);
  // Right-align telemetry so changes in output speed or label lengths
  // leave the cache rate and latency in place.
  const telemetry = new Row([], first.room - 2);
  const speed = validCount(data.tps) ? [cell(data.tps.toFixed(1), undefined, true), cell(' tok/s', muted)] : [];
  let deferSpeed = false;
  for (const metric of terminal.metrics ?? defaultMetrics) {
    if (metric === 'speed' && speed.length) deferSpeed = !telemetry.append(speed);
    if (metric === 'ttft' && validCount(data.ttftMs)) {
      telemetry.append([cell('TTFT ', muted), cell((data.ttftMs / 1000).toFixed(1) + 's', undefined, true)]);
    }
    if (metric === 'cache' && metrics.cache != null) {
      telemetry.append([cell(zh ? '缓存 ' : 'Cache ', muted), cell(metrics.cache + '%', undefined, true)]);
    }
  }
  first.append(telemetry.cells, 'right');

  const expanded = height >= 21 && (busy || terminal.stableHeight);
  const reserved = pending && !expanded && available >= 32 ? visualLength(pending) + 1 : 0;
  const second = new Row(usage(metrics, available - reserved, style), available);
  const third = new Row([], available);
  const permission = label(thread.permissions?.display_name);
  if (busy && expanded) {
    if (pending) third.append([cell(pending, style.accent)]);
    const names = data.agents;
    const groups: Line[] = [];
    if (data.plan) groups.push([cell(zh ? '计划 ' : 'Plan ', style.accent), cell(data.plan.done + '/' + data.plan.total)]);
    if (validCount(data.mcps)) groups.push([cell('MCP ', muted), cell(String(data.mcps), undefined, true)]);
    if (validCount(data.skills)) groups.push([cell(zh ? '技能 ' : 'Skills ', muted), cell(String(data.skills), undefined, true)]);
    const hasActivity = names?.length || groups.length > 0;
    if (thread.agent.state !== 'ready' && validCount(data.startedAt) && data.startedAt <= data.now) {
      groups.push([cell(zh ? '本轮 ' : 'Turn ', muted), cell(formatCompoundDuration(data.now - data.startedAt))]);
    }
    if (deferSpeed) groups.push(speed);
    // Agent names and separators may use the space left after the counters.
    const required = groups.reduce((sum, group) => sum + 2 + width(group), 0);
    if (names?.length) {
      const icon = available >= 39 ? style.symbols.agents : '';
      third.append([cell(icon + (zh ? '子代理 ' : 'Agents '), muted), cell(String(names.length), undefined, true)]);
      if (available >= 68) for (const [i, agent] of names.slice(0, 2).entries()) {
        const budget = Math.min(12, third.room - required - 4);
        if (budget < 4) break;
        const name = label(agent);
        if (name) third.append([cell(style.symbols.agent, i ? style.short : style.week),
          cell(truncate(name, budget, ascii ? '.' : '…'))]);
      }
    }
    const separate = available >= 68 && third.room >= required + 3 * groups.length;
    for (const group of groups) {
      if (separate && third.cells.length) third.append([cell(style.symbols.pipe + '  ', muted), ...group]);
      else third.append(group);
    }
    if (!hasActivity && permission && (available >= 60 || !third.cells.length)) third.append([cell(permission, muted)]);
    if (!third.cells.length) {
      const count = thread.usage.total?.output_tokens;
      const fallback = validCount(count) ? (zh ? '输出 ' : 'Out ') + count : label(thread.model.provider) || 'Codex';
      third.append([cell(truncate(fallback, available, ascii ? '.' : '…'), muted)]);
    }
  } else if (expanded) {
    if (pending) third.append([cell(pending, style.accent)]);
    if (permission) third.append([cell(permission, muted)]);
    const out = thread.usage.total?.output_tokens;
    if (validCount(out)) third.append([cell(zh ? '累计输出 ' : 'Total out ', muted), cell(String(out))]);
    if (!third.cells.length) third.append([cell(truncate(statusName('ready', zh), available, ascii ? '.' : '…'), muted)]);
  } else if (pending) {
    // A compact row may still be missing a whole quota. Don't fill its
    // future space with a badge that would disappear as the split grows.
    if (available >= 8 + 8 * metrics.quotas.length) second.append([cell(pending, style.accent)], 'right', 1);
  } else if (permission && (available >= 60 || metrics.percent == null)) second.append([cell(permission, muted)]);
  const last = expanded ? third : second;
  const keys = pending ? '' : data.keys ?? 'S';
  const overview = keys.includes('H') ? style.symbols.overview + (zh ? '总览' : 'Overview') : '';
  const details = data.details && keys.includes('S') ? style.symbols.details + (zh ? '详情' : 'Details') : '';
  const shortcuts = [overview, details].filter(Boolean).join('  ');
  for (const hint of [shortcuts, overview, details]) {
    if (hint && last.append([cell(hint, muted)], 'right', 3)) break;
  }
  return expanded ? finish(first.cells, second.cells, third.cells) : finish(first.cells, second.cells);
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
