import { basename } from 'node:path';
import { stripExtendedPathPrefix } from '../utils/codex-path.js';
import { terminalStyle, truncate, visualLength, type TerminalStyle } from '../render/colors.js';
import { formatCompoundDuration } from '../utils/format-age.js';
import { metrics as defaultMetrics } from '../utils/terminal-style.js';
import { appearance, cell, ribbon, Row, width, type Line, type Style } from './cells.js';
import { bindingLabels, compactBindingLabels, linkingBadge } from './format.js';
import { effectivePermission, label, measurements, statusName, validCount, type Reading, type Snapshot } from './snapshot.js';
import { compactUsageWidth, usage } from './usage.js';

function modelName(model: Snapshot['thread']['model']): string {
  return label(model.display_name) || label(model.id) || 'Codex';
}

function identity({ thread }: Snapshot, data: Reading, columns: number, style: Style): Line {
  const { model, agent } = thread;
  const { ascii, color, nerd, zh, symbols } = style;
  const fit = (value: string, limit: number) => truncate(value, limit, ascii ? '.' : '…');
  const name = modelName(model);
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
    // Keep a complete name and effort ahead of decorative padding.
    const space = columns - visualLength(status) - 1;
    if (!choice || (visualLength(full) > room && visualLength(full) <= space)) {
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
  const project = take(label(basename(stripExtendedPathPrefix(thread.workspace.cwd))), folder, 6, 20);
  const git = ordinary ? take(branch, branchPrefix, 5, 18) : feature;
  if (project) segment(project, ribbon.project);
  if (git) segment(git, ribbon.branch);
  segment(mark + status, accent);
  if (nerd) line.push(cell(symbols.end, before));
  return line;
}

// The shared provider receives a thread ID, no terminal. Put the live
// percentages on the one row that survives even in a 14-line terminal.
// Keep it on one row: a second row adds an ellipsis in Codex's short mode.
export function renderUnrouted(snapshot: Snapshot, now: number, state: 'binding' | 'expired' | 'side'): Line[] {
  const style = appearance({ ascii: true, color: false, chinese: false });
  const badge = state === 'side' ? 'Side' : linkingBadge;
  const row = new Row(usage(measurements(snapshot, now), 32 - badge.length - 1, style), 56);
  row.append([cell(badge)], 'left', 1);
  if (state === 'expired') row.append([cell('codex-hud --doctor')]);
  else {
    const name = modelName(snapshot.thread.model).replace(/[^ -~]/g, '').trim() || 'Codex';
    row.append([cell(truncate(name, row.room - 2, '.'))]);
  }
  return [row.cells.map(({ value }) => ({ value }))];
}

// The agent state and the log reader's health are independent. A narrow
// viewport must be able to report a failure even when the agent is Ready.
const longLabels = { failed: '日志读取失败', unavailable: '采集器未连接', scanning: '记录同步中',
  ambiguous: '多窗口共享', pending: '会话绑定中' } as const;
function healthBadge(data: Reading, style: Style, columns: number, minUsage = 0): Line {
  const status = data.bindingStatus;
  if (!status) return [];
  const language = style.zh ? 1 : 0;
  const full = style.zh && columns >= 60 ? longLabels[status] : bindingLabels[status][language];
  const compact = compactBindingLabels[status];
  const space = columns - (minUsage ? 1 : 0);
  const text = visualLength(full) + minUsage <= space ? full :
    visualLength(compact[language]) + Math.min(minUsage, 6) <= space ? compact[language] : compact[2];
  const color = status === 'failed' ? style.danger :
    status === 'unavailable' || status === 'ambiguous' ? style.warn : style.accent;
  const badge = [cell(text, color, true)];
  const seconds = Math.floor((data.now - (data.statusSince ?? data.now)) / 1000);
  if (columns >= 72 && seconds >= 2) {
    const age = seconds < 60 ? seconds + 's' : Math.floor(seconds / 60) + 'm';
    const next = seconds >= 10 && data.keys && data.keys !== '-' ? style.zh ? ' 面板按 i' : ' panel i' : '';
    badge.push(cell(' ' + age + next, style.muted));
  }
  return badge;
}

function shortcuts(last: Row, data: Reading, style: Style) {
  if (data.bindingStatus) return;
  const keys = data.keys ?? 'S';
  const { symbols, zh, ascii } = style;
  const names = [];
  if (keys.includes('H')) names.push([symbols.overview, zh ? '总览' : 'Overview']);
  if (data.details && keys.includes('S')) names.push([symbols.details, zh ? '详情' : 'Details']);
  if (!names.length) return;
  // One prefix applies to either capital letter. Drop labels before
  // dropping a registered binding when two names would not fit.
  const gap = ascii ? ' / ' : ' · ';
  for (const showNames of [true, false]) {
    const hint = symbols.prefix + names.map(([key, name]) => showNames ? key + ' ' + name : key).join(gap);
    if (last.append([cell(hint, style.muted)], 'right', 3)) return;
  }
}

export function renderStatusline(snapshot: Snapshot, data: Reading, columns: number,
  terminal: TerminalStyle = terminalStyle, height = Infinity): Line[] {
  const style = appearance(terminal);
  const { ascii, zh, muted } = style;
  const available = Math.max(1, Math.min(columns, 512));
  const metrics = measurements(snapshot, data.now);
  const { thread } = snapshot;
  const busy = thread.agent.state !== 'ready' || !!data.agents?.length;
  const expanded = height >= 21 && (busy || terminal.stableHeight);
  const badge = healthBadge(data, style, available, height < 15 ? compactUsageWidth(metrics) : 0);
  const badgeSpace = badge.length ? width(badge) + 1 : 0;
  const permission = effectivePermission(snapshot, data);
  const fullAccess = /^(?:full[ -]access|danger-full-access|完全访问(?:权限)?)$/i.test(permission);
  const policy = permission ? [cell(permission, fullAccess ? style.warn : muted, fullAccess)] : [];
  const policySpace = fullAccess ? width(policy) + 2 : 0;
  function finish(...lines: Line[]) {
    return style.color ? lines : lines.map(line => line.map(({ value }) => ({ value })));
  }

  // Codex 0.180 truncates the whole tree after one row below 15 terminal
  // rows and two below 21. Health and percentages share the surviving row.
  if (height < 15) {
    if (badge.length && available < 7) return finish(badge);
    const showPolicy = fullAccess && available - badgeSpace - policySpace >= 60;
    const room = available - badgeSpace - (showPolicy ? policySpace : 0);
    // The plain identity needs two columns before the name and one before
    // the state. Grow that reservation before upgrading meters, keeping
    // space for three 100% readings even on a single row.
    const statusWidth = visualLength(statusName(thread.agent.state, zh));
    const plainWidth = visualLength(modelName(thread.model)) + statusWidth + 3;
    const reserved = Math.min(28, Math.max(17, plainWidth, room - 60));
    const budget = Math.min(room, Math.max(24, room - reserved));
    const row = new Row(usage(metrics, budget, style, true), available);
    if (badge.length) row.append(badge, 'left', 1);
    if (showPolicy) row.append(policy);
    if (budget >= 24 && row.room >= statusWidth + 2) {
      const space = metrics.quotas.length === 2 && metrics.percent != null && budget < 60
        ? Math.min(reserved, row.room) : row.room;
      row.append(identity(snapshot, data, space - 2, style), 'right');
    }
    return finish(row.cells);
  }

  // With two rows, move the badge to the ribbon before it could displace
  // a percentage. With three rows, give it the first activity slot.
  const badgeFirst = !expanded && badgeSpace > 0 && available - badgeSpace < compactUsageWidth(metrics);
  const identitySpace = available - (badgeFirst ? badgeSpace : 0);
  const first = new Row(badgeFirst && identitySpace < visualLength(statusName(thread.agent.state, zh))
    ? [] : identity(snapshot, data, identitySpace, style), available);
  if (badgeFirst) first.append(badge, first.cells.length ? 'right' : 'left', 1);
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

  const resourceSpace = available - (badgeFirst || expanded ? 0 : badgeSpace);
  // Reserve the full CTX label and 100% for each metric. Narrow grammar
  // allows a status at the end, never an arbitrary permission label.
  const metricSpace = 8 + 8 * metrics.quotas.length;
  const keepPolicy = fullAccess && resourceSpace - policySpace >= metricSpace;
  const second = new Row(usage(metrics, resourceSpace - (keepPolicy ? policySpace : 0), style), available);
  const third = new Row([], available);
  if (expanded) third.append(badge);
  // Full access has a fixed spot beside usage, even while tools run. Other
  // profiles can use spare room and the stable idle row.
  const showPolicy = keepPolicy || (!badge.length && (busy || !expanded) &&
    (available >= 60 || (metrics.percent == null && available >= metricSpace)));
  const displayed = showPolicy && second.append(policy);
  if (expanded && !displayed && (fullAccess || !busy)) third.append(policy);
  if (busy && expanded) {
    const names = data.agents;
    const groups: Line[] = [];
    if (data.plan) groups.push([cell(zh ? '计划 ' : 'Plan ', style.accent), cell(data.plan.done + '/' + data.plan.total)]);
    if (validCount(data.mcps)) groups.push([cell('MCP ', muted), cell(String(data.mcps), undefined, true)]);
    if (validCount(data.skills)) groups.push([cell(zh ? '技能 ' : 'Skills ', muted), cell(String(data.skills), undefined, true)]);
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
    if (!displayed && !fullAccess && (available >= 60 || !third.cells.length)) third.append(policy);
    if (!third.cells.length) {
      const count = thread.usage.total?.output_tokens;
      const fallback = validCount(count) ? (zh ? '输出 ' : 'Out ') + count : label(thread.model.provider) || 'Codex';
      third.append([cell(truncate(fallback, available, ascii ? '.' : '…'), muted)]);
    }
  } else if (expanded) {
    const out = thread.usage.total?.output_tokens;
    if (validCount(out)) third.append([cell(zh ? '累计输出 ' : 'Total out ', muted), cell(String(out))]);
    if (!third.cells.length) third.append([cell(truncate(statusName('ready', zh), available, ascii ? '.' : '…'), muted)]);
  } else if (!badgeFirst) second.append(badge, 'right', 1);
  shortcuts(expanded ? third : second, data, style);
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
