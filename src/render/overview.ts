/** Overview rows, column budgets and selection visibility. */
import type { HudData, LayoutConfig, RenderOptions, SessionOverviewItem } from '../types.js';
import { filteredSessions, needsAttention, selectedSession } from '../ui/state.js';
import { colors, theme, remainingBar, getContextColor, padEnd,
  sanitizeTerminalText, truncate, truncateAnsi, truncateStart, visualLength } from './colors.js';
import { renderHealthLine, renderRateLimitLine } from './lines/index.js';
import { hudDetailsExpanded } from './detail-level.js';
import { compactSessionTitle } from './session-title.js';
import { formatCompactAge } from '../utils/format-age.js';
import { markHiddenRows } from './viewport.js';

/** Scroll a contiguous slice of the same ordered sessions used by j/k. If
 * the current HUD is outside it, show it separately as a pinned footer. */
function overviewViewport(
  sessions: readonly SessionOverviewItem[],
  focusId: string | undefined,
  selfSessionId: string | undefined,
  capacity: number
): { sessions: readonly SessionOverviewItem[]; pinned?: SessionOverviewItem } {
  if (sessions.length <= capacity) return { sessions };
  const focus = Math.max(0, sessions.findIndex(row => row.id === focusId));
  const window = (size: number) => {
    const start = Math.max(0, focus - size + 1);
    return sessions.slice(start, start + size);
  };
  const visible = window(capacity);
  const self = sessions.find(row => row.id === selfSessionId);
  if (capacity > 1 && self && !visible.includes(self)) {
    return { sessions: [...window(capacity - 1), self], pinned: self };
  }
  return { sessions: visible };
}

/**
 * Sized to the suffix the wrapper's own naming scheme varies:
 * `codex-hud-<project>-<hash>-<timestamp>-<pid>`, whose last two segments are
 * 19-21 columns. Wider only re-prints part of the hash every row shares.
 */
const OVERVIEW_ADDRESS_WIDTH = 22;
/**
 * Below this the tail says nothing (`…-20…` was measured at 80 columns), so
 * the column is dropped whole instead of printing a stub.
 */
const OVERVIEW_ADDRESS_MIN_WIDTH = 12;
/** The session's first prompt; narrower than on row 1, it shares a table. */
const OVERVIEW_TITLE_WIDTH = 48;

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
  maxWidth: number = OVERVIEW_ADDRESS_WIDTH
): string {
  if (!hudDetailsExpanded() && session.tmuxPane && /^%\d+$/.test(session.tmuxPane)) {
    return session.tmuxPane;
  }
  if (session.tmuxSession) {
    return truncateStart(
      sanitizeTerminalText(session.tmuxSession),
      Math.min(OVERVIEW_ADDRESS_WIDTH, maxWidth)
    );
  }
  // Not running under a codex-hud pane: the id is all there is.
  return session.id.length > 8 ? session.id.slice(0, 8) : session.id;
}

/** A short pane must identify the selected target even when warnings also need the row. */
function compactSelectedRow(session: SessionOverviewItem, width: number, details: string[]): string {
  const title = compactSessionTitle(session.title, session.cwd) || overviewAddress(session);
  const room = Math.max(0, width - 2);
  const minimumTitle = Math.min(visualLength(title), 14, Math.ceil(room / 2));
  const tail = truncateAnsi(details.filter(Boolean).join(' · '), room - minimumTitle - 2);
  const name = truncateAnsi(title, room - (tail ? visualLength(tail) + 2 : 0));
  return theme.selection(truncateAnsi(`> ${colors.bold(name)}${tail ? '  ' + tail : ''}`, width));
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
  const scanned = (data.overview?.updatedAt?.getTime() ?? 0) > 0;
  const sessions = data.overview?.sessions ?? [];
  const attentionCount = sessions.filter(needsAttention).length;
  const summary = data.overviewFilter === 'attention'
    ? `Attention ${attentionCount}/${sessions.length} · f show all`
    : `All ${sessions.length} · ${attentionCount} need attention · f filter`;
  const compactColumns = width < 72;
  const matching = filteredSessions(sessions, data.overviewFilter ?? 'all');
  const first = matching[0];
  const now = Date.now();
  const quotaAlert = renderRateLimitLine(data, width, now);
  const summaryWidth = quotaAlert ? width : headingWidth;
  const groupWidth = Math.min(18, summaryWidth - visualLength(summary) - 3);
  const sharedProject = compactColumns && matching.length > 1 && data.overview?.namespace && groupWidth >= 4 &&
    first.cwd && first.projectName && matching.every(row => row.cwd === first.cwd) && matching.some(row => row.title)
      ? truncate(sanitizeTerminalText(first.projectName), groupWidth) : '';
  const summaryLine = data.overview?.namespace ? colors.dim(sharedProject ? `${sharedProject} · ${summary}` : summary) : null;
  const healthLine = renderHealthLine({
    ...data,
    protocolHealth: undefined,
    collectorHealth: { overview: data.collectorHealth?.overview },
  }, width);
  const emptyStateWarnings = [
    ...(quotaAlert ? [quotaAlert] : []),
    ...(summaryLine ? [truncateAnsi(summaryLine, width)] : []),
    ...(healthLine ? [healthLine] : []),
  ];
  let allSessions = data.overview?.sessions;
  let scanning = false;
  if (!allSessions || allSessions.length === 0) {
    // The snapshot refreshes asynchronously, and the overview cache is cold
    // until the first toggle, so the scan is on screen for a few seconds every
    // time. The session this HUD is bound to needs no scan — it is already on
    // the rest of the pane — and one real row beats a screen of blanks.
    const self = boundSessionAsOverviewItem(data);
    if (!scanned && self) {
      allSessions = [self];
      scanning = true;
    } else {
      return finish([
        ...emptyStateWarnings,
        ...(!healthLine ? [colors.dim(scanned ? 'No active sessions' : 'Looking for sessions…')] : []),
      ]);
    }
  }

  allSessions = allSessions === sessions ? matching : filteredSessions(allSessions, data.overviewFilter ?? 'all');
  if (!allSessions.length) return finish([
    ...emptyStateWarnings,
    colors.dim(healthLine ? 'No matching cached sessions · f: show all' : 'No sessions need attention · f: show all'),
  ]);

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
  const warnings = Number(Boolean(quotaAlert)) + Number(Boolean(overviewWarning));
  const showSummary = Boolean(summaryLine) && maxLines > warnings + 1;
  const reserved = warnings + Number(Boolean(scanningNote)) + Number(showSummary);
  const capacity = Math.max(1, maxLines - reserved);
  const selected = selectedSession(allSessions, data.overviewSelectionId, data.overviewSelfSessionId);
  const focus = data.overviewSelectionId ?? (capacity === 1 || selected?.id !== data.overviewSelfSessionId ? selected?.id : undefined);
  const overview = overviewViewport(allSessions, focus, data.overviewSelfSessionId, capacity);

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
    const shortQuota = quotaAlert && renderRateLimitLine(data, width, now, { compact: true });
    const warning = healthLine ?? (unavailableCount ? theme.warning(`${unavailableCount} unavailable`) : '');
    const alerts = [data.uiNotice, shortQuota, warning, scanningNote].filter((line): line is string => Boolean(line));
    const banner = alerts.join(' · ') || summaryLine;
    const separateBanner = maxLines === 2 && banner;
    const details = separateBanner ? [] : [...alerts];
    if (selected) {
      // Even two clipped titles with the same prefix must change when navigation moves.
      if (allSessions.length > 1) details.unshift(colors.dim(`${allSessions.indexOf(selected) + 1}/${allSessions.length}`));
      details.push(phaseLabel(selected));
      if (!selected.freshPrompt && selected.pendingQuestionCount) details.push(theme.warning(`Q${selected.pendingQuestionCount}`));
      if (selected.id === data.overviewSelfSessionId) details.push('[me]');
      if (!selected.tmuxSession && !scanning && !data.uiNotice) details.push('log only');
    }
    const rowWidth = separateBanner ? width : headingWidth;
    const row = selected ? compactSelectedRow(selected, rowWidth, details)
      : truncateAnsi(['No selection · j/k choose', ...details].join(' · '), rowWidth);
    if (measure && selected && rowWidth >= 4) measure.selectedOverviewRow = { session: selected, line: separateBanner ? 1 : 0 };
    const lines = separateBanner ? [truncateAnsi(banner, headingWidth), row] : [row];
    if (quotaCalm && !quotaAlert && lines.length < maxLines) lines.push(quotaCalm);
    return finish(lines, Math.max(lines.length, allSessions.length + warnings + Number(Boolean(summaryLine)) + Number(scanning)));
  }

  // Pad the leading columns to shared widths so the overview scans as a table.
  const projectNames = overview.sessions.map((session) => {
    if (sharedProject && showSummary) return session.id === data.overviewSelfSessionId ? '[me]' : '';
    const shortId = session.id.length > 8 ? session.id.slice(0, 8) : session.id;
    const project =
      sanitizeTerminalText(
        session.projectName ?? session.cwd ?? shortId
      ) || shortId;
    return session.id === data.overviewSelfSessionId ? `[me] ${truncate(project, 19)}` : truncate(project, 24);
  });
  const desiredProjectWidth = Math.max(
    ...projectNames.map((name) => visualLength(name))
  );
  const phaseLabels = overview.sessions.map(session => {
    const phase = phaseLabel(session);
    const count = session.pendingQuestionCount ?? 0;
    if (!count || session.freshPrompt) return phase;
    return phase + theme.warning(compactColumns ? ` Q${count}` : ` · ${count} to answer`);
  });
  const phaseColumnWidth = Math.max(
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
  let ctxDisplays = overview.sessions.map(contextText);
  let ctxColumnWidth = Math.max(...ctxDisplays.map(visualLength));
  const ageDisplays = overview.sessions.map((session) =>
    colors.dim(
      session.lastActivityAt ? `${formatAge(session.lastActivityAt)} ago` : '--'
    )
  );
  const ageColumnWidth = Math.max(
    ...ageDisplays.map((display) => visualLength(display))
  );

  // Only worth a column when it separates rows; with one model in play it is
  // the same word repeated down the pane.
  const models = new Set(
    allSessions
      .map((session) => session.model)
      .filter((model): model is string => Boolean(model))
  );
  let showModel = false;
  const modelDisplays = overview.sessions.map((session) =>
    colors.dim(truncate(sanitizeTerminalText(session.model ?? '--'), 20))
  );
  const modelColumnWidth = Math.max(...modelDisplays.map(visualLength));

  // The first prompt of each session, which is how a user tells two rows of
  // the same project apart. It competes with the address for the columns the
  // fixed cells leave over: shown only while the address keeps its minimum.
  const titleDisplays = overview.sessions.map((session) =>
    session.title
      ? colors.bold(
          truncate(compactSessionTitle(session.title, session.cwd), OVERVIEW_TITLE_WIDTH)
        )
      : ''
  );
  const desiredTitleWidth = Math.max(
    0,
    ...titleDisplays.map((display) => visualLength(display))
  );
  const columnSeparator = compactColumns ? ' ' : '  ';
  const separatorWidth = visualLength(columnSeparator);
  const markerWidth = 2;
  // Identity, phase and remaining context get a budget before decoration.
  // A narrow table must still tell two sessions in the same project apart.
  const addressMinimum = Math.min(OVERVIEW_ADDRESS_MIN_WIDTH,
    Math.max(...overview.sessions.map((session) => visualLength(overviewAddress(session)))));
  const titleReserve = desiredTitleWidth > 0 ? Math.min(12, desiredTitleWidth) + separatorWidth : 0;
  const projectColumnWidth = Math.max(1, Math.min(desiredProjectWidth,
    width - markerWidth - phaseColumnWidth - ctxColumnWidth - addressMinimum - separatorWidth * 3 - titleReserve));
  let addressBudget = Math.max(0, Math.min(addressMinimum,
    width - markerWidth - projectColumnWidth - phaseColumnWidth - ctxColumnWidth - separatorWidth * 3));
  const showAddress = addressBudget > 0;
  let spare = width - markerWidth - projectColumnWidth - phaseColumnWidth - ctxColumnWidth
    - (showAddress ? addressBudget : 0) - separatorWidth * (showAddress ? 3 : 2);
  let titleColumnWidth = 0;
  if (desiredTitleWidth > 0 && spare >= separatorWidth + Math.min(8, desiredTitleWidth)) {
    titleColumnWidth = Math.min(desiredTitleWidth, spare - separatorWidth);
    spare -= titleColumnWidth + separatorWidth;
  }
  const overviewBarWidth = layout.barWidth ?? 12;
  if (spare >= overviewBarWidth + 1) {
    const withBars = overview.sessions.map((session) =>
      `${session.contextUsage && !session.freshPrompt && !session.unavailable
        ? remainingBar(session.contextUsage.percent, overviewBarWidth)
        : ' '.repeat(overviewBarWidth)} ${contextText(session)}`);
    const withBarsWidth = Math.max(...withBars.map(visualLength));
    spare -= withBarsWidth - ctxColumnWidth;
    ctxDisplays = withBars;
    ctxColumnWidth = withBarsWidth;
  }
  if (models.size > 1 && spare >= separatorWidth + modelColumnWidth) {
    showModel = true;
    spare -= separatorWidth + modelColumnWidth;
  }
  const showAge = spare >= separatorWidth + ageColumnWidth;
  if (showAge) spare -= separatorWidth + ageColumnWidth;
  if (showAddress && (hudDetailsExpanded() || desiredTitleWidth === 0)) addressBudget += Math.min(spare, OVERVIEW_ADDRESS_WIDTH - addressBudget);

  const rows = overview.sessions.map((session, index) => {
    const parts = [
      padEnd((desiredTitleWidth > 0 ? colors.dim : theme.projectName)(
        truncate(projectNames[index], projectColumnWidth)
      ), projectColumnWidth),
      ...(titleColumnWidth ? [padEnd(truncateAnsi(titleDisplays[index], titleColumnWidth), titleColumnWidth)] : []),
      ...(showModel ? [padEnd(modelDisplays[index], modelColumnWidth)] : []),
      padEnd(phaseLabels[index], phaseColumnWidth),
      padEnd(ctxDisplays[index], ctxColumnWidth),
      ...(showAge ? [padEnd(ageDisplays[index], ageColumnWidth)] : []),
      ...(showAddress
        ? [colors.dim(overviewAddress(session, addressBudget))]
        : []),
    ];
    const isSelected = session === selected;
    const marker = isSelected ? theme.info('> ') : '  ';
    const pinned = session === overview.pinned ? colors.dim('Current HUD: ') : '';
    const row = truncateAnsi(pinned + marker + parts.join(columnSeparator), width);
    return isSelected ? theme.selection(row) : row;
  });

  const hidden = allSessions.length - overview.sessions.length;
  if (hidden) {
    const last = rows.length - (overview.pinned ? 2 : 1);
    if (overview.sessions[last] !== selected || width >= 16) rows[last] = markHiddenRows(rows[last], hidden, width);
  }
  if (scanningNote) {
    rows.push(scanningNote);
  }
  if (overviewWarning) rows.unshift(truncateAnsi(overviewWarning, width));
  if (summaryLine && showSummary) rows.unshift(truncateAnsi(summaryLine, width));
  if (quotaAlert) {
    // A quota this high outlives the sessions it would be listed under, and
    // the bottom of an overflowing list is exactly where the viewport clips.
    rows.unshift(quotaAlert);
  } else if (quotaCalm && rows.length < maxLines) {
    rows.push(quotaCalm);
  }
  if (measure && selected && width >= 4) {
    const index = overview.sessions.indexOf(selected);
    if (index >= 0) measure.selectedOverviewRow = { session: selected, line: index + warnings + Number(showSummary) };
  }
  return finish(rows, rows.length + hidden + Number(Boolean(summaryLine) && !showSummary));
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
    title: data.sessionLabel || session.title,
    model: session.model,
    turnActivity: data.turnActivity,
    pendingQuestionCount: data.pendingQuestionCount,
    lastActivityAt: data.turnActivity?.lastActivityAt,
    contextUsage: data.contextUsage,
  };
}
