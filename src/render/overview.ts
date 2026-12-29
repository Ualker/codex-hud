/** Overview rows, column budgets and selection visibility. */
import type { HudData, LayoutConfig, RenderOptions, SessionOverviewItem } from '../types.js';
import { needsAttention, overviewStatus, resolveOverviewSelection } from '../ui/state.js';
import { isChinese, settingWord, text } from './locale.js';
import { hasQuotaStop, renderCompactAlerts } from './lines/quota-line.js';
import { colors, theme, terminalStyle, contextBar, padEnd, HAS_SELECTION_BACKGROUND,
  sanitizeTerminalText, truncate, truncateAnsi, truncateStart, visualLength } from './colors.js';
import { editorText } from './label-editor.js';
import { renderHealthLine, renderRateLimitLine } from './lines/index.js';
import { renderContextUsed } from './lines/identity-line.js';
import { hudDetailsExpanded } from './detail-level.js';
import { compactSessionTitle, fitOverviewTitles, fitSessionTitle, projectLabels } from './session-title.js';
import { sessionTitle } from '../utils/privacy.js';
import { formatCompactAge } from '../utils/format-age.js';
import { attentionLabels } from './lines/peer-summary.js';
import { fleetLabels, phaseLabel } from './overview-status.js';
import { fitNotice, renderBuildNotice } from './viewport.js';

// Keep only positions and identity. A re-ordered scan must never revive an
// old row or use a different thread as a substitute for a missing target.
let viewport: { scope: string; top: number; cursor?: string; offset: number } | undefined;

/** Scroll through the same ordered sessions used by j/k. When the viewer
 * is outside the contiguous slice, keep it as an extra pinned footer. */
function overviewViewport(
  sessions: readonly SessionOverviewItem[],
  focusId: string | undefined,
  selfSessionId: string | undefined,
  capacity: number,
  scope: string
): readonly SessionOverviewItem[] {
  const focus = focusId === undefined ? 0 : sessions.findIndex(row => row.id === focusId);
  const before = viewport?.scope === scope ? viewport : undefined;
  // When another row enters or leaves above this cursor, follow the
  // selected row, not its old index. Actual j/k movement scrolls at edges.
  const preferred = before && focusId && before.cursor === focusId && focus >= 0
    ? focus - before.offset : before?.top ?? 0;
  const window = (size: number) => {
    let top = preferred;
    if (focus >= 0) top = Math.max(focus - size + 1, Math.min(top, focus));
    top = Math.max(0, Math.min(top, sessions.length - size));
    viewport = { scope, top, cursor: focus >= 0 ? focusId : undefined, offset: focus - top };
    return size >= sessions.length ? sessions : sessions.slice(top, top + size);
  };
  const visible = window(capacity);
  const self = sessions.find(row => row.id === selfSessionId);
  return capacity > 1 && self && !visible.includes(self) ? [...window(capacity - 1), self] : visible;
}

/** The summary owns the overflow count. It never consumes a target's cells. */
function overviewHeading(
  data: HudData, sessions: readonly SessionOverviewItem[], hidden: number, width: number, compact: boolean, panel: boolean
): { line: string; sharedProject: boolean } {
  const filter = data.overviewFilter ?? 'all';
  const all = data.overview?.sessions ?? [];
  const query = sanitizeTerminalText(data.overviewSearch ?? '', true);
  const unread = sessions.reduce((count, row) => row.unread ? count + 1 : count, 0);
  const matchingCount = filter === 'unread' ? unread : sessions.length;
  const matches = `${matchingCount}/${all.length}`;
  const overflow = hidden ? text(` · +${hidden} hidden`, ` · 隐藏 ${hidden} 条`) : '';
  const group = data.overviewPeersOnly ? (width < 18 ? text('Peers', '其他会话') : text('Peer attention', '其他会话待处理'))
    : isChinese ? settingWord(filter) : filter[0].toUpperCase() + filter.slice(1);
  const count = (filter === 'all' || data.overviewPeersOnly) && !query ? String(sessions.length) : matches;
  const projectMode = data.overviewGroup === 'project' && filter !== 'attention';
  let heading = group + ' ' + count;
  if (query || data.overviewSearching) {
    const suffix = [` · ${group} ${matches}${overflow}`, ` · ${matches}${overflow}`, overflow, '']
      .find(tail => visualLength(tail) + Math.min(8, visualLength(query)) + 2 <= width) ?? '';
    const queryBudget = Math.max(0, width - visualLength(suffix) - 1 - (data.overviewSearching ? 1 : 0));
    if (data.overviewSearching) {
      const limit = data.editorLimited ? (queryBudget >= 14 ? text('Limit! ', '已达上限 ') : '!') : '';
      const queryText = editorText(query, Math.max(0, queryBudget - visualLength(limit)), data.overviewSearchCursor, '|');
      return {
        line: truncateAnsi((limit ? theme.warning(limit) : '') + theme.info('/' + queryText) + colors.dim(suffix), width),
        sharedProject: false,
      };
    }
    heading = '/' + truncateStart(query, queryBudget) + suffix;
    return { line: colors.dim(truncateAnsi(heading, width)), sharedProject: false };
  }
  if (overflow) {
    if (visualLength(heading + overflow) > width) heading = group;
    heading = visualLength(heading + overflow) <= width ? heading + overflow : group + ' +' + hidden;
  }
  if (projectMode) {
    const prefix = visualLength(heading) + 13 <= width ? text('By project · ', '按项目 · ') : text('Proj · ', '项目 · ');
    if (visualLength(prefix + heading) <= width) heading = prefix + heading;
    else if (visualLength(text('Proj · ', '项目 · ') + group) <= width) heading = text('Proj · ', '项目 · ') + group + (hidden ? ' +' + hidden : '');
  }
  const first = sessions[0];
  const room = width - visualLength(heading) - 3;
  const project = sessions.length > 1 && room >= 4 && first.cwd && first.projectName &&
    sessions.every(row => row.cwd === first.cwd && row.projectName === first.projectName) &&
    sessions.some(row => sessionTitle(row.title, row.label))
    ? truncate(sanitizeTerminalText(first.projectName), Math.min(compact ? 18 : 24, room)) : '';
  if (project) heading = project + ' · ' + heading;
  heading = colors.dim(heading);
  const append = (value: string, style = colors.dim) => {
    if (visualLength(heading) + 3 + visualLength(value) <= width) heading += colors.dim(' · ') + style(value);
  };
  if (filter === 'attention') {
    const queue = { approvals: 0, questions: 0, issues: 0 };
    for (const row of sessions) {
      const kind = overviewStatus(row).attention;
      if (kind) queue[kind]++;
    }
    for (const label of attentionLabels(queue)) append(label);
    const checking = all.filter(row => overviewStatus(row).phase === 'updating').length;
    if (checking && sessions.length) append(text(`${checking} checking`, `${checking} 项核对中`), theme.info);
    if (!panel) append(text('n/N next/prev', 'n/N 下个/上个'));
  }
  if (panel && filter === 'all' && sessions.length > 1) {
    for (const [label, style] of fleetLabels(sessions, width - visualLength(heading))) append(label, style);
  } else if (filter === 'all') {
    const attention = sessions.filter(needsAttention).length;
    if (attention) append(text(`${attention} ${attention === 1 ? 'needs' : 'need'} attention`, `${attention} 项待处理`), theme.warning);
  }
  if (unread && filter !== 'unread') append(text(`${unread} unread`, `${unread} 条未读`));
  if (panel) {
    if (!data.overviewPeersOnly && filter !== 'all') append(text('0 show all', '0 显示全部'));
  } else append(data.overviewPeersOnly ? text('Esc return', 'Esc 返回') : filter === 'all' ? text('f filter', 'f 筛选') :
    filter === 'attention' ? text('f show all', 'f 显示全部') : filter === 'unread' ? text('u show all', 'u 显示全部') : text('0 show all', '0 显示全部'));
  return { line: truncateAnsi(heading, width), sharedProject: Boolean(project) };
}

function indicators(session: SessionOverviewItem): string {
  return (session.pinned ? '*' : '') + (session.unread ? '+' : '');
}

/**
 * Sized to the suffix the wrapper's own naming scheme varies:
 * `codex-hud-<project>-<hash>-<timestamp>-<pid>`, whose last two segments are
 * 19-21 columns. Wider only re-prints part of the hash every row shares.
 */
const OVERVIEW_ADDRESS_WIDTH = 22;
/** Below this a complete pane number is preferable to a clipped session name. */
const OVERVIEW_ADDRESS_MIN_WIDTH = 12;
/** First pass reserves room for state, model and age. Use spare cells below. */
const OVERVIEW_TITLE_WIDTH = 48;

function paneAddress(row: SessionOverviewItem): string {
  return row.tmuxPane && /^%\d+$/.test(row.tmuxPane) ? row.tmuxPane : '';
}

/** Keep familiar thread prefixes unless they collide. UUIDs created close
 * together often share the entire timestamp prefix. Never use the abbreviated
 * address for navigation or hit testing. */
function logAddresses(sessions: readonly SessionOverviewItem[]): Map<string, string> {
  const ids = sessions.filter(row => !row.tmuxSession && !row.tmuxPane).map(row => row.id);
  const prefixes = ids.map(id => id.slice(0, 8));
  if (new Set(prefixes).size === ids.length) return new Map();
  const byId = new Map<string, string>();
  const used = new Set<string>();
  for (const id of ids.sort()) {
    let label = id.slice(-8);
    // Imported histories can share the suffix too. Walk left to the first
    // distinguishing fragment, keeping the table width stable.
    for (let end = id.length - 1; end >= 8 && used.has(label); end--) {
      label = id.slice(end - 8, end);
    }
    if (used.has(label)) label = '#' + (byId.size + 1);
    used.add(label);
    byId.set(id, label);
  }
  return byId;
}

/**
 * The one field on an overview row the user can act on.
 *
 * Measured live with three sessions open in one project, every row read
 * "prj │ … │ 019ff4ef" — same project name, and a session id that matches
 * nothing they can type. The tmux session name is what `tmux ls` and the
 * session chooser show, and the binding scan already carries it. Truncated
 * from the head because codex-hud names share a
 * `codex-hud-<project>-<hash>-` prefix and differ only in the tail.
 */
function overviewAddress(
  session: SessionOverviewItem,
  maxWidth: number = OVERVIEW_ADDRESS_WIDTH,
  logId?: string
): string {
  const pane = paneAddress(session);
  const name = session.tmuxSession && (!pane || hudDetailsExpanded()) && sanitizeTerminalText(session.tmuxSession);
  if (pane && (!name || (maxWidth < OVERVIEW_ADDRESS_MIN_WIDTH && visualLength(name) > maxWidth))) {
    return truncateStart(pane, maxWidth);
  }
  if (name) return truncateStart(name, Math.min(OVERVIEW_ADDRESS_WIDTH, maxWidth));
  const id = sanitizeTerminalText(logId ?? session.id.slice(0, 8));
  const prefix = text('log', '日志');
  const room = maxWidth - visualLength(prefix) - 1;
  return room >= 3 ? prefix + ' ' + truncateStart(id, room) : truncate(prefix, maxWidth);
}

/** Expanded names can share their entire visible suffix. Check the list
 * outside the viewport too, so scrolling never changes a row's identity. */
function duplicateTails(sessions: readonly SessionOverviewItem[], width: number): Set<string> {
  const duplicates = new Set<string>();
  if (!hudDetailsExpanded() || width < OVERVIEW_ADDRESS_MIN_WIDTH) return duplicates;
  const seen = new Set<string>();
  for (const row of sessions) {
    if (!row.tmuxSession) continue;
    const name = overviewAddress(row, width);
    if (seen.has(name)) duplicates.add(name);
    seen.add(name);
  }
  return duplicates;
}

function rowTitle(row: SessionOverviewItem): string {
  return compactSessionTitle(sessionTitle(row.title), row.cwd, row.label);
}

/** A short pane must identify the selected target even when warnings also need the row. */
function compactSelectedRow(session: SessionOverviewItem, width: number, details: string[], selected: boolean,
  protectFirst: boolean, self: boolean): string {
  const room = Math.max(0, width - 2);
  const pane = paneAddress(session);
  const title = rowTitle(session) || (pane ? '' : overviewAddress(session));
  const address = pane ? ' ' + pane : '';
  const urgent = protectFirst || needsAttention(session);
  const first = urgent ? visualLength(details[0] ?? '') : 0;
  // At 19 physical columns a tmux popup has just 15 cells. An exact pane
  // and a current marker are more useful than two identical title fragments.
  const identity = self ? [text('[me] ', '[当前] '), text('me ', '我 '), '@ ', '@']
    .find(label => visualLength(label) + first + address.length <= room) ?? (room > address.length ? '@' : '') : '';
  const available = Math.max(0, room - address.length - visualLength(identity));
  const finish = (body: string) => {
    const suffix = room === pane.length ? pane : address;
    const row = truncateAnsi((selected ? '> ' : '  ') + theme.info(identity) + body + colors.dim(suffix), width);
    return selected ? theme.selection(row) : row;
  };
  if (pane && (!title || available - first < 5)) return finish(truncateAnsi(details[0] ?? '', available));
  const detailSpace = Math.min(first, Math.max(0, available - 4));
  const minimumTitle = Math.min(visualLength(title), 14, Math.ceil(available / 2), Math.max(0, available - detailSpace - 2));
  const budget = available - minimumTitle - 2;
  let tail = '';
  for (const detail of details.filter(Boolean)) {
    const part = tail ? tail + ' · ' + detail : detail;
    if (visualLength(part) <= budget) tail = part;
    else if (!tail) tail = truncateAnsi(detail, budget);
  }
  const name = fitSessionTitle(title, available - (tail ? visualLength(tail) + 2 : 0));
  return finish(colors.bold(name) + (tail ? '  ' + tail : ''));
}

export function renderOverviewLayout(
  data: HudData,
  layout: LayoutConfig,
  width: number,
  maxLines: number,
  headingWidth: number = width,
  measure?: RenderOptions['measure'], panel = false
): string[] {
  const finish = (rows: string[], wanted = rows.length): string[] => {
    if (measure) measure.wantedRows = wanted;
    return rows;
  };
  if (measure) {
    measure.overviewRows = [];
    measure.overviewNoticeHandled = false;
  }
  const scanned = (data.overview?.updatedAt?.getTime() ?? 0) > 0;
  const sessions = data.overview?.sessions ?? [];
  // The bound task has an identity even before the first fleet scan finishes.
  const fallback = !data.overviewPeersOnly && !scanned && !sessions.length ? boundSessionAsOverviewItem(data) : null;
  const scanning = Boolean(fallback);
  const filter = data.overviewFilter ?? 'all';
  const searching = data.overviewSearching === true;
  const showFilters = Boolean(data.overview?.namespace || data.overviewGroup === 'project' ||
    filter !== 'all' || data.overviewSearch || searching);
  const { rows: allSessions, selectionId, selected } = resolveOverviewSelection(fallback ? [fallback] : sessions, data);
  const compactColumns = width < 72;
  const now = Date.now();
  const quotaWidth = searching ? width : headingWidth;
  const quotaAlert = renderRateLimitLine(data, quotaWidth, now);
  const summaryWidth = quotaAlert && !searching ? width : headingWidth;
  const buildNotice = renderBuildNotice(data.hudBuildUpdated, width);
  const healthLine = renderHealthLine({
    ...data,
    protocolHealth: undefined,
    collectorHealth: { overview: data.collectorHealth?.overview, publication: data.collectorHealth?.publication },
  }, width) ?? (data.bindingInfo?.waitingReason && !data.codexExited
    ? theme.warning(truncate(text('? This HUD · confirming session ownership · i info', '? 当前 HUD · 核对会话归属中 · i 详情'), width)) : null);
  if (!allSessions.length) {
    const checking = filter === 'attention' && !data.overviewSearch
      ? sessions.filter(row => overviewStatus(row).phase === 'updating').length : 0;
    const summary = showFilters && !checking ? overviewHeading(data, [], 0, summaryWidth, compactColumns, panel).line : null;
    const message = !scanned ? text('Looking for sessions…', '正在查找会话…')
      : checking ? text(`Checking ${checking} for pending items…`, `正在核对 ${checking} 个会话的待办…`)
      : data.overviewPeersOnly && !sessions.length ? (healthLine ? null : panel ? text('No live peers need attention · f overview', '其他在线会话暂无待办 · f 总览') : text('No live peers need attention · Esc return', '暂无待处理的在线会话 · Esc 返回'))
      : !sessions.length ? (healthLine ? null : text('No active sessions', '暂无活跃会话'))
      : data.overviewSearch ? text('No matching sessions · Esc clear', '无匹配会话 · Esc 清除')
      : filter === 'attention' && panel ? text('No sessions need attention · 0 show all', '暂无待处理会话 · 0 显示全部')
      : filter === 'attention' ? text('No sessions need attention · f show all', '暂无待处理会话 · f 显示全部')
      : filter === 'live' ? text('No live targets · 0 show all', '暂无在线会话 · 0 显示全部')
      : filter === 'active' ? text('All quiet · 0 show all', '暂无活动 · 0 显示全部')
      : filter === 'unread' ? text('No unread sessions · u show all', '暂无未读会话 · u 显示全部')
      : text('No matching sessions · 0 show all', '无匹配会话 · 0 显示全部');
    const warnings = Number(Boolean(quotaAlert)) + Number(Boolean(healthLine));
    const room = maxLines - warnings - Number(Boolean(message));
    if (measure && !searching && room > 0 && summary) measure.overviewSummaryRow = Number(Boolean(quotaAlert));
    const rows = [searching && summary, quotaAlert, !searching && room > 0 && summary, healthLine,
      message && colors.dim(message), buildNotice].filter((row): row is string => Boolean(row));
    return finish(rows.slice(0, maxLines).map((row, i) => truncateAnsi(row, i ? width : headingWidth)), rows.length);
  }

  // The weekly quota is the one number that describes the whole fleet rather
  // than any single row, and the overview is where the fleet is. Pressure
  // takes a row from the session list the way it does in the single view;
  // a calm reading only fills a row nothing else wanted.
  const quotaCalm = renderRateLimitLine(data, width, now, {
    includeBelowPressure: true,
  });
  const scanningNote = scanning
    ? colors.dim(text('Looking for other sessions…', '正在查找其他会话…'))
    : null;
  const unavailableCount = allSessions.filter((session) => session.unavailable).length;
  const noTarget = text('Target changed · j/k to select', '目标已变化 · j/k 重新选择');
  const targetMissing = selectionId !== undefined && !selected;
  const overviewWarning = healthLine ?? (targetMissing ? theme.warning(noTarget) : unavailableCount > 0
    ? theme.warning(text(`${unavailableCount} session log${unavailableCount === 1 ? '' : 's'} unavailable · retrying`,
      `${unavailableCount} 份会话日志暂不可用 · 正在重试`)) : null);
  // With four rows, two independent alerts and the heading can leave only
  // one selectable target. Share a row only when both messages fit intact.
  const bothAlerts = quotaAlert && overviewWarning ? quotaAlert + ' · ' + overviewWarning : undefined;
  const joinAlerts = maxLines >= 3 && maxLines <= 4 && bothAlerts && visualLength(bothAlerts) <= quotaWidth;
  let combined = joinAlerts ? bothAlerts : undefined;
  if (!combined && quotaAlert && overviewWarning && maxLines === 3 && searching) {
    // The editor and its highlighted target each own a row. Shorten both
    // alerts together, but request room for their full text from the fitter.
    const quota = renderRateLimitLine(data, width, now, { compact: true }) ?? quotaAlert;
    const status = healthLine ? theme.warning(text('! i info', '! i 详情'))
      : targetMissing ? theme.warning(text('j/k choose', 'j/k 重选'))
      : theme.warning(text(`${unavailableCount} unavailable`, `${unavailableCount} 个不可用`));
    const left = Math.max(1, width - visualLength(status) - 3);
    combined = truncateAnsi(quota, left) + ' · ' + status;
  }
  const warnings = Number(Boolean(quotaAlert)) + Number(Boolean(overviewWarning)) - Number(Boolean(combined));
  const wantsSummary = showFilters || allSessions.length + warnings > maxLines || Boolean(data.uiNotice);
  const showSummary = wantsSummary && (searching || maxLines > warnings + 1);
  const remaining = maxLines - warnings - Number(showSummary) - 1;
  const showScanning = scanning && remaining > 0;
  const showBuild = Boolean(buildNotice) && remaining > Number(showScanning);
  const reserved = warnings + Number(showScanning) + Number(showSummary) + Number(showBuild);
  const capacity = maxLines <= 2 ? 1 : Math.max(0, maxLines - reserved);
  const focus = selectionId ?? (capacity === 1 || selected?.id !== data.overviewSelfSessionId ? selected?.id : undefined);
  const viewportScope = JSON.stringify([data.overview?.namespace, data.overviewSelfSessionId, filter,
    data.overviewGroup, data.overviewSearch, data.overviewPeersOnly]);
  const visible = overviewViewport(allSessions, focus, data.overviewSelfSessionId, capacity, viewportScope);
  const hidden = allSessions.length - visible.length;
  const heading = wantsSummary ? overviewHeading(data, allSessions, hidden, summaryWidth, compactColumns, panel) : null;
  const wanted = allSessions.length + warnings + Number(wantsSummary) + Number(scanning) + Number(Boolean(buildNotice)) +
    Number(Boolean(combined && !joinAlerts));

  const ageOf = (row: SessionOverviewItem): string => {
    if (filter === 'attention' && row.attentionSince) {
      const age = formatCompactAge(now - row.attentionSince.getTime());
      return text('wait ', '已等 ') + age;
    }
    return row.lastActivityAt ? formatCompactAge(now - row.lastActivityAt.getTime()) + text(' ago', ' 前') : '--';
  };
  if (maxLines <= 2) {
    if (measure) measure.overviewNoticeHandled = true;
    const stopped = hasQuotaStop(data.rateLimits, now);
    const shortQuota = quotaAlert && renderRateLimitLine(data, headingWidth, now, { compact: true });
    const warning = healthLine ?? (unavailableCount
      ? theme.warning(text(`${unavailableCount} unavailable`, `${unavailableCount} 个不可用`)) : '');
    // A transient notice must never push an exhausted window off the banner.
    const quotaLength = shortQuota ? visualLength(shortQuota) : 0;
    const separator = data.uiNoticeShort && quotaLength + 3 + visualLength(data.uiNoticeShort) > headingWidth ? ' ' : ' · ';
    const noticeRoom = headingWidth - (shortQuota ? quotaLength + separator.length : 0);
    const feedbackWidth = maxLines === 1
      ? Math.min(noticeRoom, Math.max(10, visualLength(data.uiNoticeShort ?? ''), Math.floor(noticeRoom / 3)))
      : noticeRoom;
    const notice = data.uiNotice && noticeRoom >= 4
      ? fitNotice(data.uiNotice, feedbackWidth, data.uiNoticeShort)
      : '';
    const alerts = [shortQuota, notice, warning, scanningNote].filter((line): line is string => Boolean(line));
    if (maxLines === 1 && searching && heading) return finish([heading.line], wanted);
    const banner = searching ? heading?.line : alerts.join(separator) || heading?.line;
    const separateBanner = maxLines === 2 && banner;
    const rowWidth = separateBanner ? width : headingWidth;
    const details: string[] = [];
    const includeQuota = stopped && (!separateBanner || searching);
    const feedback = !separateBanner && notice;
    if (selected) {
      const phase = phaseLabel(selected, width);
      const { attention, questions: count, turn } = overviewStatus(selected);
      const urgent = Boolean(attention && (turn || count));
      const budget = Math.max(1, rowWidth - 6 - (selected.tmuxPane ? selected.tmuxPane.length + 1 : 0));
      const position = allSessions.length > 1 ? colors.dim(`${allSessions.indexOf(selected) + 1}/${allSessions.length}`) : '';
      if (includeQuota) {
        // Leave space for feedback if the complete set of actions still fits.
        const signals = { turnActivity: turn, pendingQuestionCount: count, rateLimits: data.rateLimits };
        const space = budget - (feedback ? visualLength(feedback) + 1 : 0);
        const brief = space > 0 ? renderCompactAlerts(signals, space, now) : null;
        const status = brief && !brief.includes('…') ? brief : renderCompactAlerts(signals, budget, now);
        if (status) details.push(status);
      } else if (urgent) {
        // Keep approval and pending questions together as a single cell.
        const approval = attention === 'approvals';
        const shortPhase = approval && count && rowWidth <= 32 ? theme.warning(text('Appr', '审批')) : phase;
        const action = count ? (approval ? shortPhase + ' ' : '') + theme.warning(`Q${count}`) : phase;
        details.push(action);
      }
      // Even two clipped titles with the same prefix must change when navigation moves.
      if (position && !urgent && includeQuota && details[0] && visualLength(details[0] + ' ' + position) <= budget) {
        details[0] += ' ' + position;
      }
      if (feedback) {
        if (!details.length) details.push(feedback);
        else if (visualLength(details[0] + ' ' + feedback) <= budget) details[0] += ' ' + feedback;
      }
      if (filter === 'attention' && selected.attentionSince) details.push(colors.dim(ageOf(selected)));
      if (indicators(selected)) details.push(indicators(selected));
      if (position && (urgent || !includeQuota)) details.push(position);
      if (!separateBanner) details.push(...alerts.filter(item => item !== notice && !(includeQuota && item === shortQuota)));
      if (!urgent || (count && attention !== 'approvals')) details.push(phase);
      if (!selected.tmuxSession && !scanning && !data.uiNotice) details.push(text('log only', '仅日志'));
    }
    const row = selected ? compactSelectedRow(selected, rowWidth, details, true, Boolean(includeQuota || feedback),
      selected.id === data.overviewSelfSessionId)
      : truncateAnsi([noTarget, ...(separateBanner ? [] : alerts)].join(' · '), rowWidth);
    if (selected && rowWidth >= Math.max(5, 2 + paneAddress(selected).length)) {
      measure?.overviewRows?.push({ session: selected, line: separateBanner ? 1 : 0, selected: true });
    }
    const lines = separateBanner ? [truncateAnsi(banner, headingWidth), row] : [row];
    if (quotaCalm && !quotaAlert && lines.length < maxLines) lines.push(quotaCalm);
    return finish(lines, Math.max(lines.length, wanted));
  }

  // Keep row IDs with the cells that were actually given space. No hit tests
  // need to parse ANSI, ellipses, or the whitespace of a shared project.
  const top = [searching && heading?.line,
    combined ?? quotaAlert,
    !searching && showSummary && heading?.line, !combined && overviewWarning]
    .filter((line): line is string => Boolean(line)).map((line, i) => truncateAnsi(line, i ? width : headingWidth));
  if (measure && !searching && showSummary) measure.overviewSummaryRow = Number(Boolean(quotaAlert));
  if (!visible.length) return finish(top, wanted);
  const tableWidth = top.length ? width : headingWidth;
  const logIds = logAddresses(sessions);
  const address = (row: SessionOverviewItem, room?: number) => overviewAddress(row, room, logIds.get(row.id));
  const prefixes = visible.map(session => [
    indicators(session), session.id === data.overviewSelfSessionId ? text('[me]', '[当前]') : '',
  ].filter(Boolean).join(' '));
  const prefixWidth = Math.max(...prefixes.map(visualLength));
  const projects = projectLabels(sessions);
  const projectNames = visible.map((session, index) => {
    const project = (session.cwd && projects.get(session.cwd)) ||
      sanitizeTerminalText(session.projectName || session.cwd || session.id.slice(0, 8));
    if (showSummary && heading?.sharedProject) return prefixes[index];
    return [prefixes[index], project].filter(Boolean).join(' ');
  });
  const desiredProjectWidth = Math.min(24, Math.max(...projectNames.map(visualLength)));
  const phaseLabels = visible.map(session => {
    const { current, questions: count, attention } = overviewStatus(session);
    const phase = (terminalStyle.highContrast && attention ? '! ' : '') +
      phaseLabel(session, width);
    const agents = current && (session.activeAgentCount ?? 0) > 0
      ? colors.dim(compactColumns ? ` · ${session.activeAgentCount}a` : text(` · ${session.activeAgentCount} ${session.activeAgentCount === 1 ? 'agent' : 'agents'}`, ` · ${session.activeAgentCount} 个子代理`))
      : '';
    if (!count) return phase + agents;
    return phase + theme.warning(compactColumns ? ` Q${count}` : text(` · ${count} to answer`, ` · ${count} 项待答`)) + agents;
  });
  let phaseColumnWidth = Math.max(
    ...phaseLabels.map((label) => visualLength(label))
  );

  // Sessions without context data (never started, or a rollout that could not
  // be parsed) must still occupy the gauge column, or every column after them
  // shifts left and the table stops scanning as a table.
  const contexts = visible.map(row => overviewStatus(row).current ? row.contextUsage : undefined);
  const contextText = (compact: boolean) => contexts.map(ctx => ctx ? renderContextUsed(ctx.percent, compact) : colors.dim('--'));
  let ctxDisplays = contextText(compactColumns);
  let ctxColumnWidth = Math.max(...ctxDisplays.map(visualLength));
  const ageTexts = visible.map(ageOf);
  // Reserve 7 cells (` 5m ago` / `12m ago`) so 1-digit vs 2-digit ages never shift neighbouring columns.
  const ageColumnWidth = Math.max(7, ...ageTexts.map(visualLength));
  const ageDisplays = ageTexts.map((text) =>
    colors.dim(' '.repeat(Math.max(0, ageColumnWidth - visualLength(text))) + text)
  );

  // Only worth a column when it separates rows; with one model in play it is
  // the same word repeated down the pane.
  const models = new Set(
    allSessions
      .map((session) => session.model)
      .filter((model): model is string => Boolean(model))
  );
  let showModel = false;
  const modelDisplays = visible.map((session) =>
    colors.dim(truncate(sanitizeTerminalText(session.model ?? '--'), 20))
  );
  const modelColumnWidth = Math.max(...modelDisplays.map(visualLength));

  // The first prompt of each session, which is how a user tells two rows of
  // the same project apart. It competes with the address for the columns the
  // fixed cells leave over: shown only while the address keeps its minimum.
  const titles = visible.map(rowTitle);
  const longestTitle = Math.max(0, ...titles.map(visualLength));
  const desiredTitleWidth = Math.min(OVERVIEW_TITLE_WIDTH, longestTitle);
  const columnSeparator = compactColumns ? ' ' : '  ';
  const separatorWidth = visualLength(columnSeparator);
  // Reserve identity, phase, context number and the distinguishing end of
  // the address before adding model, age or a progress bar. A project that
  // would collapse into a lone ellipsis yields its column to the task.
  const addressWidth = Math.max(...visible.map(row => visualLength(address(row))));
  let addressBudget = Math.min(OVERVIEW_ADDRESS_MIN_WIDTH, addressWidth);
  const markerWidth = 2;
  const fixed = markerWidth + phaseColumnWidth + ctxColumnWidth + 3 * separatorWidth;
  const titleMinimum = Math.min(6, desiredTitleWidth);
  const nameMinimum = Math.max(3, prefixWidth + (prefixWidth && titleMinimum ? separatorWidth : 0) + titleMinimum);
  addressBudget = Math.min(addressBudget, Math.max(0, tableWidth - fixed - nameMinimum));
  // Waiting time is part of the queue's sort key. Reserve it before
  // expanding long titles, while still leaving a recognisable task.
  const ageWidth = separatorWidth + ageColumnWidth;
  const available = tableWidth - fixed - addressBudget;
  const reserveWait = filter === 'attention' && visible.some(row => row.attentionSince) &&
    available >= ageWidth + Math.max(nameMinimum, 12);
  const nameRoom = available - (reserveWait ? ageWidth : 0);
  const titleReserve = desiredTitleWidth ? Math.min(12, desiredTitleWidth) + separatorWidth : 0;
  let projectColumnWidth = Math.min(desiredProjectWidth, nameRoom - titleReserve);
  if (projectColumnWidth < prefixWidth + (prefixWidth ? 4 : 3)) {
    projectColumnWidth = desiredTitleWidth ? prefixWidth : Math.min(nameRoom, desiredProjectWidth);
  }
  const titleRoom = nameRoom - projectColumnWidth - (projectColumnWidth ? separatorWidth : 0);
  let titleColumnWidth = titleRoom >= Math.min(3, desiredTitleWidth) ? Math.min(desiredTitleWidth, titleRoom) : 0;
  let spare = nameRoom - projectColumnWidth - titleColumnWidth - (projectColumnWidth && titleColumnWidth ? separatorWidth : 0);
  const growAddress = Math.max(0, Math.min(spare, addressWidth - addressBudget));
  addressBudget += growAddress;
  spare -= growAddress;
  // Reserve room for 9/10/100% and Thinking/Responding without ever taking
  // the distinguishing end of an address or the task name to pad a number.
  const hasContext = contexts.some(Boolean);
  if (hasContext) {
    // Before adding a bar or age, spend spare cells spelling out what the
    // percentage means. Leave the distinguishing task and address intact.
    const full = visualLength(renderContextUsed(100));
    const expand = compactColumns && spare >= full - ctxColumnWidth;
    if (expand) ctxDisplays = contextText(false);
    const target = compactColumns && !expand ? visualLength(renderContextUsed(100, true)) : full;
    const ctxPadding = Math.max(0, Math.min(spare, target - ctxColumnWidth));
    ctxColumnWidth += ctxPadding;
    spare -= ctxPadding;
    ctxDisplays = ctxDisplays.map(text => ' '.repeat(ctxColumnWidth - visualLength(text)) + text);
  }
  const phasePadding = Math.max(0, Math.min(spare, visualLength(text('Interrupted', '已中断')) - phaseColumnWidth));
  phaseColumnWidth += phasePadding;
  spare -= phasePadding;
  // The rollout only records the branch at launch. Show that hint when
  // otherwise identical project names need it, without running Git per row.
  const branches = new Map<string, Set<string>>();
  if (spare >= 6 + separatorWidth && process.env.CODEX_HUD_HIDE_TITLES !== '1') {
    for (const { projectName, initialBranch } of sessions) {
      if (!projectName || !initialBranch) continue;
      const names = branches.get(projectName) ?? new Set<string>();
      names.add(initialBranch);
      branches.set(projectName, names);
    }
  }
  const branchNames = visible.map(row => row.projectName && row.initialBranch &&
    (branches.get(row.projectName)?.size ?? 0) > 1 ? '@' + sanitizeTerminalText(row.initialBranch) : '');
  const branchWidth = Math.min(20, Math.max(0, spare - separatorWidth), Math.max(...branchNames.map(visualLength)));
  if (branchWidth) spare -= branchWidth + separatorWidth;
  if (models.size > 1 && spare >= separatorWidth + modelColumnWidth) {
    showModel = true;
    spare -= separatorWidth + modelColumnWidth;
  }
  const showAge = reserveWait || (ageTexts.some(age => age !== '--') && spare >= ageWidth);
  if (showAge && !reserveWait) spare -= ageWidth;
  const barWidth = layout.barWidth ?? 12;
  if (barWidth > 0 && spare >= barWidth + 1 && hasContext) {
    ctxDisplays = contexts.map((ctx, index) => {
      const bar = ctx ? contextBar(ctx.percent, barWidth) : ' '.repeat(barWidth);
      return bar + ' ' + padEnd(ctxDisplays[index], ctxColumnWidth);
    });
    ctxColumnWidth += barWidth + 1;
    spare -= barWidth + 1;
  }
  // Leave breathing room after short titles without pushing the status and
  // address across the screen. Transient feedback belongs in the header.
  if (titleColumnWidth) {
    const target = Math.max(longestTitle, compactColumns ? 16 : 28);
    titleColumnWidth += Math.max(0, Math.min(spare, target - titleColumnWidth));
  }

  const fittedTitles = titleColumnWidth ? fitOverviewTitles(titles, titleColumnWidth) : [];
  const duplicates = duplicateTails(sessions, addressBudget);
  // A clipped pane number can identify another task. Use compact rows
  // rather than truncating a destination like %1410 to …410.
  const paneWidth = Math.max(0, ...visible.map(row => paneAddress(row).length));
  const compactRows = addressBudget < Math.max(paneWidth, Math.min(addressWidth, 3)) || nameRoom < nameMinimum;
  const rows = visible.map((session, index) => {
    const isSelected = session === selected;
    const line = top.length + index;
    if (tableWidth >= Math.max(5, 2 + paneAddress(session).length) && line < maxLines) {
      measure?.overviewRows?.push({ session, line, selected: isSelected });
    }
    if (compactRows) {
      const address = !session.tmuxSession && !scanning ? text('log', '日志') : '';
      const { current, questions, attention } = overviewStatus(session);
      const approval = attention === 'approvals';
      const phase = questions
        ? theme.warning((approval ? text('Appr ', '审批 ') : '') + 'Q' + questions)
        : tableWidth < 21 && approval ? theme.warning(text('Appr', '审批')) : phaseLabel(session, tableWidth);
      const agents = current && session.activeAgentCount ? session.activeAgentCount + 'a' : '';
      return compactSelectedRow(session, tableWidth, [phase, indicators(session), address, agents, ctxDisplays[index].trimStart()],
        isSelected, Boolean(paneAddress(session)), session.id === data.overviewSelfSessionId);
    }
    const project = projectColumnWidth === prefixWidth ? prefixes[index] : truncate(projectNames[index], projectColumnWidth);
    const name = address(session, addressBudget);
    const destination = duplicates.has(name) ? paneAddress(session) || name : name;
    const titleStyle = isSelected && !HAS_SELECTION_BACKGROUND
      ? (text: string) => theme.info(colors.bold(text))
      : colors.bold;
    const projectStyle = desiredTitleWidth > 0
      ? colors.dim
      : isSelected && !HAS_SELECTION_BACKGROUND
        ? (text: string) => theme.info(colors.bold(text))
        : theme.projectName;
    // Only the actual self marker is actionable. A project can itself be named "[me]".
    const self = session.id === data.overviewSelfSessionId ? prefixes[index] : '';
    const projectCell = self && project.startsWith(self)
      ? theme.info(colors.bold(self)) + (project === self ? '' : projectStyle(project.slice(self.length)))
      : projectStyle(project);
    const parts = [
      ...(projectColumnWidth ? [padEnd(projectCell, projectColumnWidth)] : []),
      ...(branchWidth ? [theme.gitBranch(padEnd(fitSessionTitle(branchNames[index], branchWidth), branchWidth))] : []),
      ...(titleColumnWidth ? [padEnd(titleStyle(fittedTitles[index]), titleColumnWidth)] : []),
      ...(showModel ? [padEnd(modelDisplays[index], modelColumnWidth)] : []),
      padEnd(phaseLabels[index], phaseColumnWidth),
      padEnd(ctxDisplays[index], ctxColumnWidth),
      ...(showAge ? [padEnd(ageDisplays[index], ageColumnWidth)] : []),
      colors.dim(' '.repeat(Math.max(0, addressBudget - visualLength(destination))) + destination),
    ];
    const marker = isSelected ? theme.info(colors.bold('> ')) : '  ';
    const row = marker + parts.join(columnSeparator);
    return isSelected ? theme.selection(row) : row;
  });

  const lines = [...top, ...rows];
  if (showScanning && scanningNote) lines.push(truncateAnsi(scanningNote, width));
  if (showBuild && buildNotice) lines.push(buildNotice);
  if (!quotaAlert && quotaCalm && lines.length < maxLines) lines.push(quotaCalm);
  return finish(lines, Math.max(wanted, lines.length));
}

/**
 * The bound session as an overview row.
 *
 * Every column the overview shows for it is already collected for the single
 * view, so it can be listed before any scan has run. A local viewer also
 * knows its own pane. Capture that address before Help or Inspect opens.
 */
function boundSessionAsOverviewItem(
  data: HudData
): SessionOverviewItem | null {
  const session = data.session;
  if (!session) {
    return null;
  }
  const viewerPane = data.hudSession === process.env.CODEX_HUD_TMUX_SESSION ? process.env.TMUX_PANE : undefined;
  return {
    id: session.id,
    ...(data.hudSession && session.id === data.overviewSelfSessionId ? {
      tmuxSession: data.hudSession, tmuxPane: viewerPane ?? data.bindingInfo?.paneId ?? undefined,
    } : {}),
    cwd: session.cwd ?? data.project.cwd,
    projectName: data.project.projectName,
    title: sessionTitle(session.title),
    label: data.sessionLabel,
    model: session.model,
    turnActivity: data.turnActivity,
    pendingQuestionCount: data.pendingQuestionCount,
    activeAgentCount: data.agentActivity?.activeAgentCount,
    lastActivityAt: data.turnActivity?.lastActivityAt,
    contextUsage: data.contextUsage,
  };
}
