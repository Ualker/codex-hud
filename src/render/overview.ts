/** Overview rows, column budgets and selection visibility. */
import type { HudData, LayoutConfig, RenderOptions, SessionOverviewItem } from '../types.js';
import { filteredSessions, needsAttention, selectedSession } from '../ui/state.js';
import { colors, theme, remainingBar, getContextColor, padEnd, HAS_SELECTION_BACKGROUND,
  sanitizeTerminalText, segmentGraphemes, truncate, truncateAnsi, truncateStart, visualLength } from './colors.js';
import { renderHealthLine, renderRateLimitLine } from './lines/index.js';
import { hudDetailsExpanded } from './detail-level.js';
import { compactSessionTitle, fitOverviewTitles, fitSessionTitle } from './session-title.js';
import { sessionTitle } from '../utils/privacy.js';
import { formatCompactAge } from '../utils/format-age.js';
import { renderBuildNotice } from './viewport.js';

// Keep a stable scroll offset across upward/downward navigation so pressing `k`
// moves the highlight smoothly instead of shifting the whole list every keypress.
let lastViewportScrollTop = 0;
let lastViewportScope = '';

/** Scroll a contiguous slice of the same ordered sessions used by j/k. If
 * the current HUD is outside it, show it separately as a pinned footer. */
function overviewViewport(
  sessions: readonly SessionOverviewItem[],
  focusId: string | undefined,
  selfSessionId: string | undefined,
  capacity: number,
  scopeKey: string = ''
): readonly SessionOverviewItem[] {
  if (sessions.length <= capacity) {
    lastViewportScrollTop = 0;
    lastViewportScope = scopeKey;
    return sessions;
  }
  const focus = Math.max(0, sessions.findIndex(row => row.id === focusId));
  if (scopeKey !== lastViewportScope) {
    lastViewportScope = scopeKey;
    lastViewportScrollTop = Math.max(0, focus - capacity + 1);
  }
  const window = (size: number) => {
    const maxStart = Math.max(0, sessions.length - size);
    let start = Math.max(0, Math.min(lastViewportScrollTop, maxStart));
    if (focus < start) start = focus;
    else if (focus >= start + size) start = focus - size + 1;
    start = Math.max(0, Math.min(start, maxStart));
    lastViewportScrollTop = start;
    return sessions.slice(start, start + size);
  };
  const visible = window(capacity);
  const self = sessions.find(row => row.id === selfSessionId);
  if (capacity > 1 && self && !visible.includes(self)) {
    return [...window(capacity - 1), self];
  }
  return visible;
}

/** The summary owns the overflow count. It never consumes a target's cells. */
function overviewHeading(
  data: HudData, sessions: readonly SessionOverviewItem[], hidden: number, width: number, compact: boolean
): { line: string; sharedProject: boolean } {
  const filter = data.overviewFilter ?? 'all';
  const all = data.overview?.sessions ?? [];
  const query = sanitizeTerminalText(data.overviewSearch ?? '', true);
  const unread = sessions.reduce((count, row) => row.unread ? count + 1 : count, 0);
  const matchingCount = filter === 'unread' ? unread : sessions.length;
  const matches = `${matchingCount}/${all.length}`;
  const overflow = hidden ? ` · +${hidden} hidden` : '';
  const group = data.overviewPeersOnly ? 'Peer attention' : filter[0].toUpperCase() + filter.slice(1);
  const count = (filter === 'all' || data.overviewPeersOnly) && !query ? String(sessions.length) : matches;
  const projectMode = data.overviewGroup === 'project';
  let heading = group + ' ' + count;
  if (query || data.overviewSearching) {
    const suffix = [` · ${group} ${matches}${overflow}`, ` · ${matches}${overflow}`, overflow, '']
      .find(tail => visualLength(tail) + Math.min(8, visualLength(query)) + 2 <= width) ?? '';
    const queryBudget = Math.max(0, width - visualLength(suffix) - 1 - (data.overviewSearching ? 1 : 0));
    if (data.overviewSearching) {
      let queryText: string;
      if (data.overviewSearchCursor === undefined) {
        queryText = truncateStart(query, queryBudget) + '|';
      } else {
        const parts = segmentGraphemes(query);
        const pos = Math.max(0, Math.min(data.overviewSearchCursor, parts.length));
        const before = parts.slice(0, pos).join('');
        const after = parts.slice(pos).join('');
        const leftBudget = after ? Math.min(visualLength(before), Math.max(1, Math.floor(queryBudget * 0.7))) : queryBudget;
        const shownBefore = truncateStart(before, leftBudget);
        const rightBudget = Math.max(0, queryBudget - visualLength(shownBefore));
        queryText = shownBefore + '|' + (rightBudget > 0 ? truncate(after, rightBudget) : '');
      }
      return {
        line: truncateAnsi(theme.info('/' + queryText) + colors.dim(suffix), width),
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
    const prefix = visualLength(heading) + 13 <= width ? 'By project · ' : 'Proj · ';
    if (visualLength(prefix + heading) <= width) heading = prefix + heading;
    else if (visualLength('Proj · ' + group) <= width) heading = 'Proj · ' + group + (hidden ? ' +' + hidden : '');
  }
  const first = sessions[0];
  const room = width - visualLength(heading) - 3;
  const project = sessions.length > 1 && room >= 4 && first.cwd && first.projectName &&
    sessions.every(row => row.cwd === first.cwd && row.projectName === first.projectName) &&
    sessions.some(row => row.title || row.label)
    ? truncate(sanitizeTerminalText(first.projectName), Math.min(compact ? 18 : 24, room)) : '';
  if (project) heading = project + ' · ' + heading;
  const append = (text: string) => {
    if (visualLength(heading + ' · ' + text) <= width) heading += ' · ' + text;
  };
  if (unread && filter !== 'unread') append(`${unread} unread`);
  const attention = filter === 'all' && all.filter(needsAttention).length;
  if (attention) append(`${attention} ${attention === 1 ? 'needs' : 'need'} attention`);
  append(data.overviewPeersOnly ? 'Esc return' : filter === 'all' ? 'f filter' :
    filter === 'attention' ? 'f show all' : filter === 'unread' ? 'u show all' : '0 show all');
  return { line: colors.dim(truncateAnsi(heading, width)), sharedProject: Boolean(project) };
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
  if (session.tmuxPane && /^%\d+$/.test(session.tmuxPane) && (!hudDetailsExpanded() ||
      (maxWidth < OVERVIEW_ADDRESS_MIN_WIDTH && (session.tmuxSession?.length ?? 0) > maxWidth))) {
    return truncateStart(session.tmuxPane, maxWidth);
  }
  if (session.tmuxSession) {
    return truncateStart(
      sanitizeTerminalText(session.tmuxSession),
      Math.min(OVERVIEW_ADDRESS_WIDTH, maxWidth)
    );
  }
  const id = sanitizeTerminalText(logId ?? session.id.slice(0, 8));
  return maxWidth >= 7 ? 'log ' + truncateStart(id, maxWidth - 4) : truncate('log', maxWidth);
}

function rowTitle(row: SessionOverviewItem): string {
  return compactSessionTitle(sessionTitle(row.title, row.label), row.cwd);
}

/** A short pane must identify the selected target even when warnings also need the row. */
function compactSelectedRow(session: SessionOverviewItem, width: number, details: string[], selected = true): string {
  const title = rowTitle(session) || overviewAddress(session);
  const room = Math.max(0, width - 2);
  const pane = session.tmuxPane && /^%\d+$/.test(session.tmuxPane) ? session.tmuxPane : '';
  const address = pane && title !== pane && room >= pane.length + 10 ? ' ' + pane : '';
  const available = room - address.length;
  const urgent = needsAttention(session) && !session.unavailable;
  const detailSpace = urgent ? Math.min(visualLength(details[0] ?? ''), Math.max(0, available - 6)) : 0;
  const minimumTitle = Math.min(visualLength(title), 14, Math.ceil(available / 2), Math.max(0, available - detailSpace - 2));
  const budget = available - minimumTitle - 2;
  let tail = '';
  for (const detail of details.filter(Boolean)) {
    const part = tail ? tail + ' · ' + detail : detail;
    if (visualLength(part) <= budget) tail = part;
    else if (!tail) tail = truncateAnsi(detail, budget);
  }
  const name = fitSessionTitle(title, available - (tail ? visualLength(tail) + 2 : 0));
  const row = truncateAnsi(`${selected ? '> ' : '  '}${colors.bold(name)}${tail ? '  ' + tail : ''}${colors.dim(address)}`, width);
  return selected ? theme.selection(row) : row;
}

export function renderOverviewLayout(
  data: HudData,
  layout: LayoutConfig,
  width: number,
  maxLines: number,
  headingWidth: number = width,
  measure?: RenderOptions['measure']
): string[] {
  const finish = (rows: string[], wanted = rows.length): string[] => {
    if (measure) measure.wantedRows = wanted;
    return rows;
  };
  if (measure) measure.overviewRows = [];
  const scanned = (data.overview?.updatedAt?.getTime() ?? 0) > 0;
  const sessions = data.overview?.sessions ?? [];
  // The bound task has an identity even before the first fleet scan finishes.
  const fallback = !data.overviewPeersOnly && !scanned && !sessions.length ? boundSessionAsOverviewItem(data) : null;
  const scanning = Boolean(fallback);
  const filter = data.overviewFilter ?? 'all';
  const searching = data.overviewSearching === true;
  const showFilters = Boolean(data.overview?.namespace || data.overviewGroup === 'project' ||
    filter !== 'all' || data.overviewSearch || searching);
  const allSessions = filteredSessions(fallback ? [fallback] : sessions, filter, data.overviewSearch, data.overviewSelectionId);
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
    ? theme.warning(truncate('? This HUD · confirming session ownership · i info', width)) : null);
  if (!allSessions.length) {
    const summary = showFilters ? overviewHeading(data, [], 0, summaryWidth, compactColumns).line : null;
    const message = !scanned ? 'Looking for sessions…'
      : data.overviewPeersOnly && !sessions.length ? (healthLine ? null : 'No live peers need attention · Esc return')
      : !sessions.length ? (healthLine ? null : 'No active sessions')
      : data.overviewSearch ? 'No matching sessions · Esc clear'
      : filter === 'attention' ? 'No sessions need attention · f show all'
      : filter === 'live' ? 'No live targets · 0 show all'
      : filter === 'active' ? 'All quiet · 0 show all'
      : filter === 'unread' ? 'No unread sessions · u show all'
      : 'No matching sessions · 0 show all';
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
    ? colors.dim('Looking for other sessions…')
    : null;
  const unavailableCount = allSessions.filter((session) => session.unavailable).length;
  const overviewWarning = healthLine ?? (unavailableCount > 0
    ? theme.warning(`${unavailableCount} session log${unavailableCount === 1 ? '' : 's'} unavailable · retrying`)
    : null);
  // With four rows, two independent alerts and the heading can leave only
  // one selectable target. Share a row only when both messages fit intact.
  const bothAlerts = quotaAlert && overviewWarning ? quotaAlert + ' · ' + overviewWarning : undefined;
  const joinAlerts = maxLines >= 3 && maxLines <= 4 && bothAlerts && visualLength(bothAlerts) <= quotaWidth;
  let combined = joinAlerts ? bothAlerts : undefined;
  if (!combined && quotaAlert && overviewWarning && maxLines === 3 && searching) {
    // The editor and its highlighted target each own a row. Shorten both
    // alerts together, but request room for their full text from the fitter.
    const quota = renderRateLimitLine(data, width, now, { compact: true }) ?? quotaAlert;
    const status = healthLine ? theme.warning('! i info') : theme.warning(`${unavailableCount} unavailable`);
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
  // Enter in the search editor applies the first match unless the user moved
  // through results with Up/Down while typing.
  const selectionId = searching
    ? (data.overviewSearchSelectionId && allSessions.some(row => row.id === data.overviewSearchSelectionId)
      ? data.overviewSearchSelectionId
      : (data.overviewSearch?.trim() ? allSessions[0].id : undefined))
    : data.overviewSelectionId;
  const selected = selectedSession(allSessions, selectionId, data.overviewSelfSessionId);
  const focus = selectionId ?? (capacity === 1 || selected?.id !== data.overviewSelfSessionId ? selected?.id : undefined);
  const viewportScope = `${filter}|${data.overviewGroup ?? 'status'}|${data.overviewSearch ?? ''}|${Boolean(data.overviewPeersOnly)}`;
  const visible = overviewViewport(allSessions, focus, data.overviewSelfSessionId, capacity, viewportScope);
  const hidden = allSessions.length - visible.length;
  const heading = wantsSummary ? overviewHeading(data, allSessions, hidden, summaryWidth, compactColumns) : null;
  const wanted = allSessions.length + warnings + Number(wantsSummary) + Number(scanning) + Number(Boolean(buildNotice)) +
    Number(Boolean(combined && !joinAlerts));

  const formatAge = (timestamp: Date | undefined): string =>
    timestamp ? formatCompactAge(now - timestamp.getTime()) : '--';
  const phaseLabel = (
    session: SessionOverviewItem
  ): string => {
    if (session.unavailable) {
      return theme.warning('Unknown');
    }
    // An open session that has never run a turn is not unknown; Codex simply
    // has not written a rollout for it yet.
    if (session.neverStarted) {
      return colors.dim('Ready');
    }
    // A confirmed new session outranks the previous task's phase.
    if (session.freshPrompt) {
      return colors.dim('Ready');
    }
    if (session.refreshing && !needsAttention(session)) return colors.dim('Updating');
    const phase = session.turnActivity?.phase;
    switch (phase) {
      case 'awaiting-approval':
        return theme.warning('Approval');
      case 'running-tool':
        return theme.toolRunning('Tool');
      case 'thinking':
        return theme.toolRunning('Thinking');
      case 'responding':
        return theme.info('Responding');
      case 'aborted':
        return theme.error('Aborted');
      case 'failed':
        return theme.error('Failed');
      case 'interrupted':
        return theme.error('Interrupted');
      case 'exited':
        return colors.dim('Exited');
      case 'idle':
        return colors.dim('Idle');
      default:
        return colors.dim('Unknown');
    }
  };

  if (maxLines <= 2) {
    const shortQuota = quotaAlert && renderRateLimitLine(data, headingWidth, now, { compact: true });
    const warning = healthLine ?? (unavailableCount ? theme.warning(`${unavailableCount} unavailable`) : '');
    const alerts = [data.uiNotice, shortQuota, warning, scanningNote].filter((line): line is string => Boolean(line));
    if (maxLines === 1 && searching && heading) return finish([heading.line], wanted);
    const banner = searching ? heading?.line : alerts.join(' · ') || heading?.line;
    const separateBanner = maxLines === 2 && banner;
    const details = separateBanner ? [] : [...alerts];
    if (selected) {
      // Even two clipped titles with the same prefix must change when navigation moves.
      if (allSessions.length > 1) details.unshift(colors.dim(`${allSessions.indexOf(selected) + 1}/${allSessions.length}`));
      if (indicators(selected)) details.unshift(indicators(selected));
      const phase = phaseLabel(selected);
      const questions = !selected.freshPrompt && selected.pendingQuestionCount
        ? theme.warning(`Q${selected.pendingQuestionCount}`) : undefined;
      if (needsAttention(selected) && !selected.unavailable) {
        details.unshift(...(questions ? [questions, phase] : [phase]));
      } else details.push(phase);
      if (selected.id === data.overviewSelfSessionId) details.push('[me]');
      if (!selected.tmuxSession && !scanning && !data.uiNotice) details.push('log only');
    }
    const rowWidth = separateBanner ? width : headingWidth;
    const row = selected ? compactSelectedRow(selected, rowWidth, details)
      : truncateAnsi(['No selection · j/k choose', ...details].join(' · '), rowWidth);
    if (selected && rowWidth >= 5) measure?.overviewRows?.push({ session: selected, line: separateBanner ? 1 : 0, selected: true });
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
    indicators(session), session.id === data.overviewSelfSessionId ? '[me]' : '',
  ].filter(Boolean).join(' '));
  const prefixWidth = Math.max(...prefixes.map(visualLength));
  const projectNames = visible.map((session, index) => {
    const project = sanitizeTerminalText(session.projectName || session.cwd || session.id.slice(0, 8));
    if (showSummary && heading?.sharedProject) return prefixes[index];
    return [prefixes[index], project].filter(Boolean).join(' ');
  });
  const desiredProjectWidth = Math.min(24, Math.max(...projectNames.map(visualLength)));
  const phaseLabels = visible.map(session => {
    const phase = phaseLabel(session);
    const count = session.pendingQuestionCount ?? 0;
    const agents = !session.freshPrompt && (session.activeAgentCount ?? 0) > 0
      ? colors.dim(compactColumns ? ` · ${session.activeAgentCount}a` : ` · ${session.activeAgentCount} ${session.activeAgentCount === 1 ? 'agent' : 'agents'}`)
      : '';
    if (!count || session.freshPrompt) return phase + agents;
    return phase + theme.warning(compactColumns ? ` Q${count}` : ` · ${count} to answer`) + agents;
  });
  let phaseColumnWidth = Math.max(
    ...phaseLabels.map((label) => visualLength(label))
  );

  // Sessions without context data (never started, or a rollout that could not
  // be parsed) must still occupy the gauge column, or every column after them
  // shifts left and the table stops scanning as a table.
  const contextText = (session: SessionOverviewItem): string => {
    const ctx = session.freshPrompt || session.unavailable ? undefined : session.contextUsage;
    return ctx
      ? getContextColor(ctx.percent)(`${Math.max(0, 100 - ctx.percent)}%${compactColumns ? '' : ' left'}`)
      : colors.dim('--');
  };
  let ctxDisplays = visible.map(contextText);
  let ctxColumnWidth = Math.max(...ctxDisplays.map(visualLength));
  const ageTexts = visible.map((session) =>
    session.lastActivityAt ? `${formatAge(session.lastActivityAt)} ago` : '--'
  );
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
  const nameRoom = tableWidth - fixed - addressBudget;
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
  const hasContext = visible.some(row => row.contextUsage && !row.freshPrompt && !row.unavailable);
  if (hasContext) {
    const ctxPadding = Math.max(0, Math.min(spare, (compactColumns ? 4 : 9) - ctxColumnWidth));
    ctxColumnWidth += ctxPadding;
    spare -= ctxPadding;
    ctxDisplays = ctxDisplays.map(text => ' '.repeat(ctxColumnWidth - visualLength(text)) + text);
  }
  const phasePadding = Math.max(0, Math.min(spare, 'Interrupted'.length - phaseColumnWidth));
  phaseColumnWidth += phasePadding;
  spare -= phasePadding;
  if (models.size > 1 && spare >= separatorWidth + modelColumnWidth) {
    showModel = true;
    spare -= separatorWidth + modelColumnWidth;
  }
  const showAge = visible.some(session => session.lastActivityAt) && spare >= separatorWidth + ageColumnWidth;
  if (showAge) spare -= separatorWidth + ageColumnWidth;
  const barWidth = layout.barWidth ?? 12;
  if (barWidth > 0 && spare >= barWidth + 1 && hasContext) {
    ctxDisplays = visible.map((session, index) => {
      const bar = session.contextUsage && !session.freshPrompt && !session.unavailable
        ? remainingBar(session.contextUsage.percent, barWidth) : ' '.repeat(barWidth);
      // Match single-session gauge orientation: bar on the left, `% left` on the right.
      return bar + ' ' + padEnd(ctxDisplays[index], ctxColumnWidth);
    });
    ctxColumnWidth += barWidth + 1;
    spare -= barWidth + 1;
  }
  // Keep the phase, numbers and pane at the same right edge when values
  // change, while capping extreme expansion on ultra-wide (>160 col) terminals.
  if (titleColumnWidth) {
    const titleCap = top.length === 0
      ? Math.max(longestTitle, 68)
      : Math.max(longestTitle, 80);
    const maxTitleGrowth = Math.max(0, titleCap - titleColumnWidth);
    const growth = data.uiNotice
      ? Math.min(spare, Math.max(0, longestTitle - titleColumnWidth))
      : Math.min(spare, maxTitleGrowth);
    titleColumnWidth += Math.max(0, growth);
  }

  const fittedTitles = titleColumnWidth ? fitOverviewTitles(titles, titleColumnWidth) : [];
  const rows = visible.map((session, index) => {
    const isSelected = session === selected;
    const line = top.length + index;
    if (tableWidth >= 5 && line < maxLines) {
      measure?.overviewRows?.push({ session, line, selected: isSelected });
    }
    if (addressBudget < Math.min(addressWidth, 3) || nameRoom < nameMinimum) {
      const address = !session.tmuxSession && !scanning ? 'log' : '';
      const phase = tableWidth <= 32 && !session.freshPrompt && session.pendingQuestionCount &&
        session.turnActivity?.phase === 'awaiting-approval'
        ? theme.warning('Appr Q' + session.pendingQuestionCount) : phaseLabels[index];
      return compactSelectedRow(session, tableWidth, [phase, prefixes[index], address, contextText(session)], isSelected);
    }
    const project = projectColumnWidth === prefixWidth ? prefixes[index] : truncate(projectNames[index], projectColumnWidth);
    const destination = address(session, addressBudget);
    const titleStyle = isSelected && !HAS_SELECTION_BACKGROUND
      ? (text: string) => theme.info(colors.bold(text))
      : colors.bold;
    const projectStyle = desiredTitleWidth > 0
      ? colors.dim
      : isSelected && !HAS_SELECTION_BACKGROUND
        ? (text: string) => theme.info(colors.bold(text))
        : theme.projectName;
    const parts = [
      ...(projectColumnWidth ? [padEnd(projectStyle(project), projectColumnWidth)] : []),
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
 * view, so it can be listed before any scan has run. The tmux address is not
 * among them — that comes from the scan — and the row falls back to the short
 * id until the real snapshot replaces it.
 */
function boundSessionAsOverviewItem(
  data: HudData
): SessionOverviewItem | null {
  const session = data.session;
  if (!session) {
    return null;
  }
  return {
    id: session.id,
    cwd: session.cwd ?? data.project.cwd,
    projectName: data.project.projectName,
    title: sessionTitle(session.title),
    label: data.sessionLabel,
    model: session.model,
    turnActivity: data.turnActivity,
    pendingQuestionCount: data.pendingQuestionCount,
    activeAgentCount: data.agentActivity?.visibleAgentCount,
    lastActivityAt: data.turnActivity?.lastActivityAt,
    contextUsage: data.contextUsage,
  };
}
