import { runtimePermissions } from '../utils/runtime-permissions.js';
import { renderOverviewLayout } from './overview.js';
import { hasQuotaStop, renderCompactAlerts } from './lines/quota-line.js';
import { renderContextUsed } from './lines/identity-line.js';
import { fullAccessBadge } from './lines/environment-line.js';
import { renderPlanPage, renderTurnWithTool, visibleToolActivity } from './lines/activity-line.js';
import { text } from './locale.js';
/**
 * Header line renderer
 * 
 * Layout:
 * Row 1: task title  project-name git:(branch *)  model effort  [view]
 * Next: required actions, quota pressure and warnings, then current work.
 * Remaining space: capacity, other sessions, agents, plan and details.
 */

import type {
  AgentActivity,
  HudData,
  RenderOptions,
  LayoutConfig,
} from '../types.js';
import { DEFAULT_LAYOUT } from '../types.js';
import {
  colors,
  usagePressure,
  theme,
  icons,
  inlineSeparator,
  padEnd,
  sanitizeTerminalText,
  truncateAnsi,
  visualLength,
} from './colors.js';
import {
  renderIdentityLine,
  renderProjectLine,
  renderEnvironmentLine,
  renderEnvironmentRows,
  renderUsageLine,
  renderTokenLine,
  renderSessionDetailLine,
  renderToolsLine,
  renderTodosLine,
  renderAgentLines,
  renderTurnActivityLine,
  renderRateLimitLine,
  renderHealthLine,
  renderNoteLine,
  renderAgentSummaryLine,
  renderBindingHintLine,
} from './lines/index.js';
import { hudDetailsExpanded } from './detail-level.js';
import { compactSessionTitle, fitSessionTitle } from './session-title.js';
import { renderPeerBadge, renderPeerSummary } from './lines/peer-summary.js';
import { renderHelp } from './help.js';
import { renderInspection } from './inspection.js';
import { renderSessionHistory } from './history.js';
import { renderLabelEditor } from './label-editor.js';
import { headingContentWidth, hiddenRowContentWidth, renderBuildNotice, renderPagedRows } from './viewport.js';

export function renderCompactAgentSummary(agentActivity: AgentActivity | undefined): string | null {
  if (!agentActivity) {
    return null;
  }
  if (agentActivity.rootTrackingError) {
    return theme.error(text('Agents: tracking error', '子代理跟踪异常'));
  }
  if (agentActivity.visibleAgentCount > 0) {
    return theme.agentType(`${text('Agents:', '子代理')} ${agentActivity.visibleAgentCount}`);
  }
  return null;
}

function readyLine(): string {
  return colors.dim(`${icons.pending} ${text('Session ready · no turns yet', '会话就绪 · 等待首条消息')}`);
}

/**
 * Render the compact layout (single line)
 * Format: task | [Model] █████ 45% used | project git:(branch *) | 2 MCPs | up 10m
 */
function renderCompactLayout(data: HudData, layout: LayoutConfig, width: number): string[] {
  const title = taskTitle(data);
  const alerts = renderCompactAlerts(data, width);
  if (alerts) {
    if (data.codexExited || data.turnActivity?.phase === 'exited') {
      const context = data.contextUsage ? renderContextUsed(data.contextUsage.percent) : '';
      const status = context && visualLength(alerts + '  ' + context) <= width ? alerts + '  ' + context : alerts;
      const available = width - visualLength(status) - 2;
      return [title && available >= 8 ? colors.bold(fitSessionTitle(title, available)) + '  ' + status : status];
    }
    const budget = width - visualLength(alerts) - 2;
    return [title && budget >= 8 ? `${alerts}  ${colors.bold(fitSessionTitle(title, budget))}` : alerts];
  }
  const parts: string[] = [];
  
  // Identity (model + context bar)
  const identityLine = renderIdentityLine(data, layout, { maxWidth: width });
  if (!identityLine) return [truncateAnsi(title ? colors.bold(title) : renderProjectLine(data), width)];
  parts.push(identityLine);
  
  // Project + git
  parts.push(renderProjectLine(data));
  if (data.paneFreshSession) parts.push(readyLine());

  const agentSummary = renderCompactAgentSummary(data.agentActivity);
  if (agentSummary) {
    parts.push(agentSummary);
  }
  
  // Quick stats (just MCP count)
  const mcpCount = data.project.mcpCount;
  if (mcpCount > 0) {
    parts.push(theme.info(`${mcpCount}`) + colors.dim(text(' MCPs', ' 个 MCP')));
  }
  
  // Duration
  const usageLine = renderUsageLine(data, layout);
  if (usageLine) {
    parts.push(usageLine);
  }
  
  const separator = layout.showSeparators ? theme.separator(' │ ') : ' ';
  if (title) {
    // Retain the only context gauge and the active-agent count even when
    // the title replaces the project, inventory and uptime.
    const live = [parts[0], agentSummary].filter(Boolean).join(separator);
    const budget = width - visualLength(live) - visualLength(separator);
    if (budget >= Math.min(8, visualLength(title))) {
      const task = colors.bold(fitSessionTitle(title, Math.min(SESSION_TITLE_WIDTH, budget)));
      const full = [task, ...parts].join(separator);
      return [visualLength(full) <= width ? full : task + separator + live];
    }
  }
  let row = parts.join(separator);
  if (visualLength(row) <= width) {
    return [row];
  }

  if (agentSummary) {
    const identity = parts[0] ?? '';
    const project = parts[1] ?? '';

    const withoutMcp = [identity, project, agentSummary];
    if (usageLine) {
      withoutMcp.push(usageLine);
    }
    row = withoutMcp.join(separator);
    if (visualLength(row) <= width) {
      return [row];
    }

    const withoutDuration = [identity, project, agentSummary];
    row = withoutDuration.join(separator);
    if (visualLength(row) <= width) {
      return [row];
    }

    const reservedWidth = visualLength(identity)
      + visualLength(agentSummary)
      + (2 * visualLength(separator));
    const availableForProject = width - reservedWidth;
    if (availableForProject > 0) {
      const shortenedProject = renderProjectLine(data, {
        includeFileStats: false,
        maxWidth: availableForProject,
      });
      row = [identity, shortenedProject, agentSummary].join(separator);
      if (visualLength(row) <= width) {
        return [row];
      }
    }

    row = [identity, agentSummary].join(separator);
    if (visualLength(row) <= width) {
      return [row];
    }

    const availableForIdentity = width - visualLength(agentSummary) - visualLength(separator);
    if (availableForIdentity > 0) {
      const shortenedIdentity = renderIdentityLine(data, layout, { maxWidth: availableForIdentity });
      row = [shortenedIdentity, agentSummary].join(separator);
      if (visualLength(row) <= width) {
        return [row];
      }
    }

    if (visualLength(agentSummary) <= width) {
      return [agentSummary];
    }
    return [truncateAnsi(agentSummary, width)];
  }

  const trimmedParts = parts.slice(0, 2);
  row = trimmedParts.join(separator);
  if (visualLength(row) <= width) {
    return [row];
  }

  const identity = parts[0] ?? '';
  const availableForProject = Math.max(0, width - visualLength(identity) - visualLength(separator));
  if (availableForProject < 2) return [identity];
  const project = renderProjectLine(data, { includeFileStats: false, maxWidth: availableForProject });
  return [truncateAnsi(identity + separator + project, width)];
}

/** Longest a session title gets on row 1; the overview column is narrower. */
const SESSION_TITLE_WIDTH = 64;

/**
 * The session's first prompt identifies the task. Two sessions open in the same
 * project rendered identical headers (measured live: both read `prj`) and the
 * only distinguishing cell was the session id on the last row, which is the
 * first row to go.
 */
function taskTitle(data: HudData): string {
  return compactSessionTitle(data.session?.title, data.session?.cwd ?? data.project.cwd, data.sessionLabel);
}

/** Keep an exact sandbox name ahead of static project metadata. Never
 * abbreviate a permission value just to fit it into the heading. */
function permissionBadge(data: HudData, width: number): string | null {
  const sandbox = runtimePermissions(data).sandboxMode;
  if (sandbox === undefined && data.panelIdentity === 'native') return null;
  if (sandbox === 'danger-full-access') return fullAccessBadge();
  if (sandbox === undefined) return colors.dim(text('[ACCESS ?]', '[权限未知]'));
  const badge = `[${sanitizeTerminalText(sandbox)}]`;
  return visualLength(badge) <= width ? theme.info(badge) : null;
}

function renderCurrentPlan(data: HudData, width: number): string | null {
  const plan = data.planProgress;
  if (!plan) return null;
  if (data.focusMode && !plan.steps.some(step => step.status === 'in_progress')) return null;
  const complete = plan.totalSteps > 0 && plan.completedSteps === plan.totalSteps;
  const started = data.turnActivity?.turnStartedAtMs;
  const earlierTurn = started !== undefined && plan.lastUpdate?.getTime() < started;
  if (complete && (data.turnActivity?.phase === 'idle' || earlierTurn) && !hudDetailsExpanded()) return null;
  return renderTodosLine(plan, width, !data.focusMode);
}

/** Measure the peer action only once we know which rows survived compression. */
function finishSingleLayout(
  rows: string[], data: HudData, width: number, headingWidth: number, maxLines: number,
  cells: {
    peers: string | null; tokenLine: string | null; state: string | null;
    permissions: string | null; urgentQuota: string | null;
    tools: HudData['toolActivity']; toolsLine: string | null;
  },
  measure: RenderOptions['measure']
): string[] {
  // In a two-line pane the header already owns one row. Combine a quota
  // stop with the action the user can take before viewport clipping.
  const { peers, tokenLine, state, permissions, urgentQuota } = cells;
  if (urgentQuota && maxLines === 2) return [rows[0], renderCompactAlerts(data, width) ?? urgentQuota];
  if (rows.length > maxLines) {
    // Reflow the actual last row with the space the viewport will leave.
    // Cropping the right edge can erase an exit code or pending questions.
    const room = hiddenRowContentWidth(rows.length - maxLines, width);
    const last = rows[maxLines - 1];
    if (room > 0 && last && visualLength(last) > room) {
      if (last === urgentQuota) {
        rows[maxLines - 1] = renderCompactAlerts({ rateLimits: data.rateLimits }, room) ?? last;
      } else if (last === state && data.turnActivity && !data.paneFreshSession) {
        rows[maxLines - 1] = renderTurnActivityLine(data.turnActivity, room, Date.now(),
          data.pendingQuestionCount, cells.tools?.turn, data.agentActivity?.activeAgentCount) ?? last;
      } else if (last === cells.toolsLine) {
        rows[maxLines - 1] = renderToolsLine(cells.tools, room, Date.now(), data.partialHistory,
          data.turnActivity?.phase === 'awaiting-approval', data.session?.cwd ?? data.project.cwd) ?? last;
      } else if (last === tokenLine) {
        rows[maxLines - 1] = renderTokenLine(data, room) ?? last;
      }
    }
  }
  if (!peers) return rows;
  const row = rows.indexOf(peers, 1);
  // The viewport adds a hidden-row count to its last line. A peer row
  // cropped there would advertise a clickable action without a hit area.
  if (row >= 0 && row < maxLines && (row < maxLines - 1 || rows.length <= maxLines)) {
    if (measure) {
      measure.peerSummaryRow = row;
      measure.peerSummaryWidth = visualLength(peers);
    }
    return rows;
  }
  if (row >= 0) rows.splice(row, 1);
  const badge = renderPeerBadge(data);
  if (!badge || !Number.isFinite(width)) return rows;
  const badgeWidth = visualLength(badge);
  const budget = headingWidth - badgeWidth - 1;
  if (visualLength(rows[0]) > budget) {
    // Let static project/model metadata yield before shortening the task.
    // Keep the permission cells complete, even if the badge has to move.
    const label = taskTitle(data) || sanitizeTerminalText(data.project.projectName);
    const labelSize = visualLength(label);
    // A short approval cell can preserve a complete task beside a peer
    // action. Never trade away a full-access or unknown-access warning.
    const sandbox = runtimePermissions(data).sandboxMode;
    const shorter = permissions && sandbox && sandbox !== 'danger-full-access' && budget > labelSize
      ? renderEnvironmentLine(data, budget - labelSize - 2, { compact: true }) : null;
    const permission = shorter ?? permissions;
    const labelWidth = budget - (permission ? visualLength(permission) + 2 : 0);
    if (labelWidth >= Math.min(8, labelSize)) {
      rows[0] = [colors.bold(fitSessionTitle(label, labelWidth)), permission].filter(Boolean).join('  ');
    }
  }
  const visible = rows.length > maxLines ? maxLines - 1 : rows.length;
  const columnAt = (index: number) => (index === 0 ? headingWidth : width) - badgeWidth;
  let slot = rows.findIndex((line, i) => i < visible && visualLength(line) < columnAt(i));
  // A three-line pane can be completely occupied. Shrink a standalone
  // gauge or the question suffix before sacrificing an approval or command.
  const room = width - badgeWidth - 1;
  if (slot < 0 && room >= 24) {
    for (let i = 1; i < visible; i++) {
      let compact: string | null = null;
      if (rows[i] === tokenLine && data.contextUsage) {
        compact = renderTokenLine(data, room);
      } else if (rows[i] === state && data.turnActivity?.phase === 'awaiting-approval') {
        compact = renderTurnActivityLine(data.turnActivity, room, Date.now(), data.pendingQuestionCount);
      }
      if (!compact) continue;
      rows[i] = compact;
      slot = i;
      break;
    }
  }
  if (slot < 0) return rows;
  const column = columnAt(slot);
  rows[slot] = padEnd(rows[slot], column) + badge;
  if (measure) {
    measure.peerSummaryRow = slot;
    measure.peerSummaryColumn = column;
    measure.peerSummaryWidth = badgeWidth;
  }
  return rows;
}

function renderExpandedLayout(
  data: HudData,
  layout: LayoutConfig,
  width: number,
  maxLines: number = Number.POSITIVE_INFINITY,
  reservedRow1Width: number = 0,
  measure?: RenderOptions['measure']
): string[] {
  const separator = layout.showSeparators ? inlineSeparator() : '  ';
  // The small view button stays reachable even with a long project/model.
  // The longer teaching hint uses spare space without evicting the title.
  const headingWidth = headingContentWidth(width, reservedRow1Width);

  const fullDetails = hudDetailsExpanded();
  const narrow = width < 72;
  const wide = width >= 120;
  // Retain useful title text before uptime or a long branch. Variable cells
  // use the remaining budget instead of disappearing as one whole cell.
  const identityLine = renderIdentityLine(data, layout, {
    maxWidth: headingWidth, showContext: false, framed: false,
  });
  const task = taskTitle(data);
  const title = (budget: number) => task ? colors.bold(fitSessionTitle(task, Math.min(SESSION_TITLE_WIDTH, budget))) : '';
  const fullTitle = title(SESSION_TITLE_WIDTH);
  const projectLine = renderProjectLine(data, { includeFileStats: fullDetails, emphasizeName: !task });
  const usageLine = narrow && task ? null : renderUsageLine(data, layout);
  const buildRow1 = (suffix: string | null): string => {
    const join = (parts: (string | null)[]): string => parts.filter(Boolean).join(separator);
    const all = join([fullTitle, projectLine, identityLine, usageLine, suffix]);
    if (visualLength(all) <= headingWidth) return all;
    const gap = visualLength(separator);
    const contentWidth = Math.max(0,
      headingWidth - (suffix ? visualLength(suffix) + gap : 0));
    if (contentWidth === 0) return truncateAnsi(suffix ?? '', headingWidth);
    if (fullTitle) {
      const taskWidth = visualLength(fullTitle);
      const projectWidth = Math.min(12, visualLength(sanitizeTerminalText(data.project.projectName)));
      const minimum = Math.min(24, taskWidth) + projectWidth + gap;
      if (contentWidth < minimum) return join([title(contentWidth), suffix]);
      const model = contentWidth >= minimum + gap + visualLength(identityLine) ? identityLine : null;
      const available = contentWidth - gap - (model ? gap + visualLength(model) : 0);
      const project = renderProjectLine(data, {
        includeFileStats: false, emphasizeName: false,
        maxWidth: Math.max(projectWidth, available - taskWidth),
      });
      return join([title(available - visualLength(project)), project, model, suffix]);
    }
    const withoutUptime = join([projectLine, identityLine, suffix]);
    if (visualLength(withoutUptime) <= headingWidth) return withoutUptime;
    const projectMinimum = Math.min(
      visualLength(sanitizeTerminalText(data.project.projectName)),
      12,
      Math.max(0, contentWidth - gap - 8)
    );
    const shrunkIdentity = renderIdentityLine(data, layout, {
      maxWidth: Math.max(1, contentWidth - (projectMinimum ? projectMinimum + gap : 0)),
      showContext: false,
      framed: false,
    });
    const shrunkProject = renderProjectLine(data, {
      includeFileStats: false,
      maxWidth: Math.max(0, contentWidth - visualLength(shrunkIdentity) - gap),
    });
    return truncateAnsi(
      [shrunkProject, shrunkIdentity, suffix].filter(Boolean).join(separator),
      headingWidth
    );
  };

  // Reserve the same permission cells throughout idle, running and completed
  // phases. On narrow panes protect the task first, then retain the model at
  // medium widths and more of the distinguishing title on large terminals.
  const sandbox = runtimePermissions(data).sandboxMode;
  const fullAccess = sandbox === 'danger-full-access';
  const badge = permissionBadge(data, headingWidth - Math.min(8, visualLength(task)) - visualLength(separator));
  const envFull = renderEnvironmentLine(data, Infinity, { compact: true });
  const row1Plain = buildRow1(null);
  const minTitle = Math.min(visualLength(task || data.project.projectName), wide ? 36 : narrow ? 16 : 24);
  const minIdentity = minTitle + (narrow ? 0 : 2 + visualLength(identityLine));
  const headingBudget = !fullDetails && (fullAccess || !narrow)
    ? Math.min(visualLength(row1Plain), minIdentity) : visualLength(row1Plain);
  const canMergeEnv = Boolean(envFull && headingBudget + visualLength(separator) + visualLength(envFull) <= headingWidth);
  const inlinePermissions = canMergeEnv ? envFull : badge;
  const compactHeading = inlinePermissions ? buildRow1(inlinePermissions) : row1Plain;
  const badgeInHeading = !fullDetails && badge !== null;
  const envLines = !fullDetails && canMergeEnv ? [] :
    renderEnvironmentRows(data, width, { compact: !fullDetails, badgeInHeading });
  const peers = renderPeerSummary(data, width);

  // Collector/protocol warnings outrank ordinary usage details.
  const healthLine = renderHealthLine(data, width);
  // Unknown top-level record types and slow probes are a dim note, not a
  // warning, and the last row the budget ladder hands out.
  const noteLine = renderNoteLine(data, width);
  const buildLine = renderBuildNotice(data.hudBuildUpdated, width);

  // A successful thread/start can precede the new ID and rollout. The same
  // presentation also serves the conservative footer fallback for old CLIs.
  const paneFreshLine = data.paneFreshSession ? truncateAnsi(readyLine(), width) : null;

  // Context capacity is actionable and remains ahead of activity history.
  const tokenLine = renderTokenLine(data, width);
  // Two readings of the same account quota: the alert form only appears under
  // pressure, the calm form always states where the window stands. The calm
  // one is worth a row only when there is one to spare, so the ladder picks.
  const nowMs = Date.now();
  const rateLimitAlertLine = renderRateLimitLine(data, width, nowMs);
  const urgentQuota = hasQuotaStop(data.rateLimits, nowMs) ? rateLimitAlertLine : null;
  const rateLimitCalmLine = renderRateLimitLine(data, width, nowMs, {
    includeBelowPressure: true,
  });
  const buildUsageRows = (rateLimitLine: string | null): string[] => {
    const rows: string[] = [];
    if (tokenLine) {
      const usageSeparator = inlineSeparator();
      let displayedTokenLine = tokenLine;
      let combined = rateLimitLine
        ? `${displayedTokenLine}${usageSeparator}${rateLimitLine}`
        : displayedTokenLine;
      if (rateLimitLine && visualLength(combined) > width) {
        const tokenBudget =
          width - visualLength(usageSeparator) - visualLength(rateLimitLine);
        // Near the real 146-column geometry, dropping token breakdown cells
        // saves a whole row and keeps the account quota visible. Below this
        // floor the context gauge itself would be sacrificed to a calm quota,
        // so the two signals stay on separate rows and the layout ladder picks.
        if (tokenBudget >= 80) {
          const compressedTokenLine = renderTokenLine(data, tokenBudget);
          if (compressedTokenLine) {
            const compressed =
              `${compressedTokenLine}${usageSeparator}${rateLimitLine}`;
            if (visualLength(compressed) <= width) {
              displayedTokenLine = compressedTokenLine;
              combined = compressed;
            }
          }
        }
      }
      if (visualLength(combined) <= width) {
        rows.push(combined);
      } else {
        rows.push(displayedTokenLine);
        if (rateLimitLine) {
          rows.push(rateLimitLine);
        }
      }
    } else if (rateLimitLine) {
      rows.push(rateLimitLine);
    }
    return rows;
  };

  // The variant ladder can try several layouts. Format each capacity row
  // only once and reuse it in all candidates.
  const usage = buildUsageRows(urgentQuota ? null : rateLimitAlertLine);
  const calmUsage = !urgentQuota && rateLimitCalmLine && rateLimitCalmLine !== rateLimitAlertLine
    ? buildUsageRows(rateLimitCalmLine) : usage;
  const capacityPressure = usagePressure(data.contextUsage?.percent ?? 0) !== 'normal' || Boolean(rateLimitAlertLine);
  const visibleTools = visibleToolActivity(data, nowMs);
  const hasRunningTool = Boolean(visibleTools?.runningCalls?.length);
  const combine = (wide || (!narrow && maxLines <= 4)) && !fullDetails && !data.pendingQuestionCount;
  const combinedWork = combine
    ? renderTurnWithTool(data.turnActivity, visibleTools, width, nowMs, data.session?.cwd ?? data.project.cwd) : null;
  const turnLineShown = paneFreshLine ?? (combinedWork ? null : renderTurnActivityLine(
    data.turnActivity, width, nowMs, data.pendingQuestionCount, visibleTools?.turn, data.agentActivity?.activeAgentCount));
  const urgentTurn = Boolean(turnLineShown &&
    ((data.pendingQuestionCount ?? 0) > 0 || ['awaiting-approval', 'failed', 'interrupted', 'aborted'].includes(data.turnActivity?.phase ?? '')) &&
    !paneFreshLine);
  const toolsLine = combinedWork ?? renderToolsLine(
    visibleTools, width, nowMs, data.partialHistory,
    data.turnActivity?.phase === 'awaiting-approval',
    data.session?.cwd ?? data.project.cwd
  );
  const showFailure = data.turnActivity?.phase === 'failed' && visibleTools?.turn?.lastFailure && !hasRunningTool;
  const agentLines = renderAgentLines(data.agentActivity, width);
  const agentSummaryLine = renderAgentSummaryLine(data.agentActivity, width);
  const planLine = renderCurrentPlan(data, width);
  const sessionLine = renderSessionDetailLine(data, width);
  // Nothing bound yet: say so instead of rendering three rows and letting the
  // blank remainder read as a broken HUD.
  const bindingHintLine = renderBindingHintLine(data, width);

  /**
   * The rows the budget can hand out, each independent of the others. The
   * frame is assembled from the most compressed shape and the features are
   * added back by value, so a taller pane only ever shows more.
   */
  interface LayoutVariant {
    showPeers: boolean;
    /** One row per agent instead of the `N agents` count. */
    expandAgents: boolean;
    /** The turn row beside the running-tool row: it counts a different thing. */
    keepTurnWithTool: boolean;
    /** The calm quota reading (pressure always renders). */
    showCalmQuota: boolean;
    /** The environment content on its own row rather than row 1 or the badge. */
    envRow: boolean;
    showSession: boolean;
    /** The dim unknown-record note. */
    showNote: boolean;
    showBuild: boolean;
  }

  const assemble = (variant: LayoutVariant, environmentRows = 1): string[] => {
    const lines: string[] = [];
    const envOnRow = envLines.length > 0 && variant.envRow;
    lines.push(envOnRow && !badgeInHeading ? row1Plain : compactHeading);
    // A request for human action gets a reserved row before diagnostics and
    // capacity. This remains visible even if the minimum frame overflows.
    if (urgentTurn && turnLineShown) lines.push(turnLineShown);
    if (urgentQuota) lines.push(urgentQuota);
    if (showFailure && toolsLine) lines.push(toolsLine);
    if (healthLine) {
      lines.push(healthLine);
    }
    const capacity = variant.showCalmQuota ? calmUsage : usage;
    // Keep the action before its capacity unless pressure would be clipped.
    const capacityFirst = capacityPressure && ((narrow && maxLines <= 3) || lines.length + capacity.length >= maxLines);
    if (capacityFirst) lines.push(...capacity);

    // `turnActivity.since` is the phase start, not the current tool's start,
    // so the two rows carry different numbers: "executing tools for 4m" versus
    // "this command has run 12s". Collapsing them lost the first, which is the
    // one that separates a long grind from a fresh call — and the turn row is
    // also where the `event N ago` staleness marker lives.
    const showTurnWithTool = Boolean(
      variant.keepTurnWithTool && !combinedWork &&
        hasRunningTool &&
        turnLineShown &&
        toolsLine
    );
    if (!urgentTurn && (!hasRunningTool || !toolsLine || showTurnWithTool)) {
      const state = turnLineShown ?? bindingHintLine;
      if (state) lines.push(state);
    }
    if (hasRunningTool && toolsLine && (!urgentTurn || showTurnWithTool)) lines.push(toolsLine);
    if (!capacityFirst) lines.push(...capacity);
    if (peers && variant.showPeers) lines.push(peers);

    if (!variant.expandAgents && agentSummaryLine) {
      lines.push(agentSummaryLine);
    } else {
      lines.push(...agentLines);
    }
    if (planLine) {
      lines.push(planLine);
    }
    if (!hasRunningTool && !showFailure && toolsLine) {
      lines.push(toolsLine);
    }
    if (envOnRow) lines.push(...envLines.slice(0, environmentRows));
    if (buildLine && variant.showBuild) lines.push(buildLine);
    // Static identity (Dir/Session/CLI) never changes mid-session; keep it
    // last so small panes hide it before live plan/tool state.
    if (fullDetails && sessionLine && variant.showSession) {
      lines.push(sessionLine);
    }
    if (noteLine && variant.showNote) {
      lines.push(noteLine);
    }

    return lines;
  };

  const everything: LayoutVariant = {
    showPeers: true,
    expandAgents: true,
    keepTurnWithTool: true,
    showCalmQuota: true,
    envRow: true,
    showSession: true,
    showNote: true,
    showBuild: true,
  };
  const complete = assemble(everything, envLines.length);
  // Peer reminders borrow a row without resizing Codex.
  if (measure) measure.wantedRows = complete.length - (peers ? 1 : 0);
  const finish = (rows: string[]) => finishSingleLayout(rows, data, width, headingWidth, maxLines, {
    peers, tokenLine, state: turnLineShown, urgentQuota, tools: visibleTools, toolsLine,
    permissions: rows[0] === row1Plain ? null : inlinePermissions,
  }, measure);
  if (!Number.isFinite(maxLines)) {
    return finish(complete);
  }

  // Start from the most compressed frame and add rows back by value, keeping
  // each addition only while the frame still fits. A linear ladder used to
  // stop at the first rung that fit: at the live 146x7 geometry it left one
  // row blank with three agents on screen, and it could never reach "turn row
  // plus collapsed agents", which fit exactly — while the static environment
  // row outlived the turn row and its staleness marker.
  //
  // With its content merged onto row 1 the environment row is cosmetic and
  // comes last; when it cannot be merged it still yields to live turn state
  // but outranks the static session row it used to outlive.
  const order: (keyof LayoutVariant)[] = canMergeEnv
    ? ['showPeers', 'expandAgents', 'keepTurnWithTool', 'showCalmQuota', 'showSession', 'envRow', 'showBuild', 'showNote']
    : ['showPeers', 'expandAgents', 'keepTurnWithTool', 'showCalmQuota', 'envRow', 'showSession', 'showBuild', 'showNote'];
  let variant: LayoutVariant = {
    showPeers: false,
    expandAgents: false,
    keepTurnWithTool: false,
    showCalmQuota: false,
    envRow: false,
    showSession: false,
    showNote: false,
    showBuild: false,
  };
  let rendered = assemble(variant);
  if (rendered.length > maxLines) {
    // Nothing left to give back; the viewport clips what remains.
    return finish(rendered);
  }
  for (const feature of order) {
    const candidate = { ...variant, [feature]: true };
    const lines = assemble(candidate);
    if (lines.length <= maxLines) {
      variant = candidate;
      rendered = lines;
    }
  }
  if (variant.envRow && envLines.length > 1 && rendered.length < maxLines) {
    rendered = assemble(variant, 1 + maxLines - rendered.length);
  }
  return finish(rendered);
}

/** A companion to Codex's native status line: activity first, calm capacity in details. */
function renderCoexistLayout(data: HudData, width: number, maxLines: number, reservedRow1Width: number, measure?: RenderOptions['measure']): string[] {
  const title = taskTitle(data) || sanitizeTerminalText(data.project.projectName);
  const headingWidth = headingContentWidth(width, reservedRow1Width);
  const focus = Boolean(data.focusMode);
  const fullDetails = !focus && hudDetailsExpanded();
  const labelBudget = Math.min(visualLength(title), Math.floor(width * .5));
  const badge = permissionBadge(data, headingWidth - Math.min(8, labelBudget) - 2);
  const compact = renderEnvironmentLine(data, Infinity, { compact: true });
  let environment = compact && visualLength(compact) + 2 + labelBudget <= headingWidth ? compact : badge;
  const heading = (): string => {
    const available = headingWidth - (environment ? visualLength(environment) + 2 : 0);
    const focusLabel = text('[z] Focus', '[z] 专注');
    const showFocus = focus && available >= visualLength(focusLabel) + Math.min(8, visualLength(title)) + 2;
    const labelWidth = available - (showFocus ? visualLength(focusLabel) + 2 : 0);
    const label = labelWidth > 0 ? colors.bold(fitSessionTitle(title, labelWidth)) : '';
    return [showFocus && theme.info(focusLabel), label, environment].filter(Boolean).join('  ');
  };
  const phase = data.turnActivity?.phase;
  const now = Date.now();
  const liveTools = visibleToolActivity(data, now);
  const hasRunningTool = Boolean(liveTools?.runningCalls?.length);
  const toolCwd = data.session?.cwd ?? data.project.cwd;
  const combine = !fullDetails && phase === 'running-tool' && width >= 72 && (focus || maxLines <= 4) && !data.pendingQuestionCount;
  const combinedWork = combine ? renderTurnWithTool(data.turnActivity, liveTools, width, now, toolCwd) : null;
  // Actionable state and capacity precede expandable agent/history rows.
  const state = combinedWork && maxLines > 1 ? null : data.paneFreshSession
    ? readyLine()
    : renderTurnActivityLine(data.turnActivity, width, now, data.pendingQuestionCount, liveTools?.turn,
      data.agentActivity?.activeAgentCount) ?? renderBindingHintLine(data, width);
  const urgentQuota = hasQuotaStop(data.rateLimits, now) ? renderRateLimitLine(data, width, now) : null;
  const tools = combinedWork ?? renderToolsLine(liveTools, width, now, data.partialHistory, phase === 'awaiting-approval', toolCwd);
  const showFailure = phase === 'failed' && liveTools?.turn?.lastFailure && !hasRunningTool;
  const rows = [
    heading(), combinedWork ? null : state,
    urgentQuota,
    showFailure ? tools : null,
    renderHealthLine(data, width),
    !urgentQuota
      ? renderRateLimitLine(data, width, now, { includeBelowPressure: data.paneFreshSession === true }) : null,
  ];
  const tokenLine = !data.paneFreshSession && (fullDetails || usagePressure(data.contextUsage?.percent ?? 0) !== 'normal')
    ? renderTokenLine(data, width) : null;
  rows.push(tokenLine);
  if (!showFailure) rows.push(tools);
  const peers = renderPeerSummary(data, width);
  const summary = focus && renderAgentSummaryLine(data.agentActivity, width, now);
  const agents = summary ? [summary] : renderAgentLines(data.agentActivity, width, now);
  const plan = renderCurrentPlan(data, width);
  const tail = [plan, renderBuildNotice(data.hudBuildUpdated, width)];
  let envLines = fullDetails ? renderEnvironmentRows(data, width) : [];
  const details = fullDetails ? [renderSessionDetailLine(data, width), renderNoteLine(data, width)]
    .filter((line): line is string => Boolean(line)) : [];
  const coreRows = rows.filter(Boolean).length;
  if (measure) measure.wantedRows = coreRows + agents.length + tail.filter(Boolean).length + envLines.length + details.length;
  if (maxLines === 1) {
    const alert = renderCompactAlerts(data, headingWidth, now);
    if (alert) return [alert];
    const h = heading();
    const shortPhase = state && !data.paneFreshSession && visualLength(h) + 2 < headingWidth
      ? truncateAnsi(state, headingWidth - visualLength(h) - 2) : null;
    return [shortPhase && visualLength(shortPhase) >= 8 ? `${h}  ${shortPhase}` : h];
  }
  let remaining = Math.max(0, maxLines - coreRows);
  if (peers && remaining > (agents.length ? 1 : 0)) {
    rows.push(peers);
    remaining--;
  }
  if (agents.length > remaining && remaining > 0) {
    const count = data.agentActivity?.visibleAgentCount ?? agents.length;
    const summary = data.agentActivity?.activeAgentCount === count
      ? text(`Agents: ${count} active · a list`, `${count} 个活跃子代理 · a 列表`)
      : text(`Agents: ${count} · a list`, `${count} 个子代理 · a 列表`);
    rows.push(...agents.slice(0, remaining - 1), colors.dim(summary));
  } else {
    rows.push(...agents);
  }
  rows.push(...tail);
  const visible = rows.filter((row): row is string => Boolean(row)).map(row => truncateAnsi(row, width));
  // Static details may use spare rows. Keep the access badge in the
  // heading until the complete permission inventory fits below it.
  const space = maxLines - visible.length;
  if (fullDetails && space > 0) {
    if (envLines.length && envLines.length <= space) {
      environment = null;
    } else if (badge) {
      environment = badge;
      envLines = renderEnvironmentRows(data, width, { badgeInHeading: true });
    }
    visible[0] = heading();
    visible.push(...[...envLines, ...details].slice(0, space));
  }
  return finishSingleLayout(visible, data, width, headingWidth, maxLines,
    { peers, tokenLine, state, permissions: environment,
      urgentQuota, tools: liveTools, toolsLine: tools }, measure);
}

export function renderHud(data: HudData, options: RenderOptions): string[] {
  if (options.measure) {
    delete options.measure.peerSummaryRow;
    delete options.measure.peerSummaryColumn;
    delete options.measure.peerSummaryWidth;
    delete options.measure.overviewSummaryRow;
    delete options.measure.overviewNoticeHandled;
    delete options.measure.overviewRows;
    delete options.measure.historyRows;
  }
  if (process.env.CODEX_HUD_HIDE_TITLES === '1') {
    data = { ...data,
      session: data.session ? { ...data.session, title: undefined } : undefined,
      overview: data.overview ? { ...data.overview, sessions: data.overview.sessions.map(row => ({ ...row, title: row.label })) } : undefined,
    };
  }
  let layout = options.layout ?? DEFAULT_LAYOUT;
  // A live working/exited phase is newer evidence than the cached footer.
  const freshSession = data.paneFreshSession === true && (!data.turnActivity ||
    ['idle', 'aborted', 'failed', 'interrupted'].includes(data.turnActivity.phase));
  if (freshSession && data.displayMode !== 'overview') {
    data = { ...data, session: undefined, contextUsage: undefined, tokenUsage: undefined,
      toolActivity: undefined, agentActivity: undefined, planProgress: undefined,
      protocolHealth: undefined, partialHistory: undefined, runtimeStateComplete: false,
      boundWithoutRollout: false };
    layout = { ...layout, showDuration: false };
  } else if (data.paneFreshSession && !freshSession) {
    data = { ...data, paneFreshSession: false };
  }
  const width = options.width;
  const height = options.maxLines ?? Infinity;
  const headingWidth = headingContentWidth(width, options.reservedRow1Width);
  const pageWidth = height === 1 ? headingWidth : width;
  let rows: string[];
  if (data.labelDraft !== undefined) {
    rows = renderLabelEditor(data.labelDraft, width, height, data.labelCursor, data.editorLimited);
  } else if (data.helpVisible) {
    rows = renderHelp(data, pageWidth, options.maxLines, options.panel);
  } else if (data.inspectionVisible) {
    rows = renderInspection(data, pageWidth, options.maxLines, options.panel);
  } else if (data.sessionHistory) {
    if (options.measure) options.measure.historyRows = [];
    rows = renderSessionHistory(data.sessionHistory, width, height, headingWidth, options.measure, options.panel);
  } else if (data.agentPage !== undefined) {
    const agents = renderAgentLines(data.agentActivity, pageWidth, Date.now(), true);
    if (!agents.length) agents.push(text('No active agents', '暂无活跃子代理'));
    const title = data.agentActivity?.tree?.length ? text('Agent tree', '子代理树') : text('Active agents', '活跃子代理');
    rows = renderPagedRows(title, 'a', agents, data.agentPage, pageWidth, height, {
      shortTitle: text('Agents', '子代理'), panel: options.panel,
    });
  } else if (data.planPage !== undefined) {
    rows = renderPlanPage(data.planProgress, data.planPage, pageWidth, height, options.panel);
  } else if (data.displayMode === 'overview') {
    rows = renderOverviewLayout(data, layout, width, height, headingWidth, options.measure, options.panel);
    if (rows.length && headingWidth < width) rows[0] = truncateAnsi(rows[0], headingWidth);
    return rows;
  } else if (data.focusMode || data.layoutPreset === 'coexist') {
    return renderCoexistLayout(data, width, height, options.reservedRow1Width ?? 0, options.measure);
  } else if (layout.mode === 'compact' || (!options.layout && height === 1)) {
    rows = renderCompactLayout(data, layout, headingWidth);
    if (height === 1 && options.measure) {
      // Compact output always has one row. Use the expanded demand so
      // changes in content can release a one-row manual override.
      const expanded = { wantedRows: 0 };
      renderExpandedLayout(data, layout, width, Infinity, options.reservedRow1Width, expanded);
      options.measure.wantedRows = expanded.wantedRows;
      return rows;
    }
  } else {
    return renderExpandedLayout(data,layout,width,options.maxLines ?? Infinity,options.reservedRow1Width ?? 0,options.measure);
  }
  if(options.measure) options.measure.wantedRows=rows.length;
  return rows;
}
