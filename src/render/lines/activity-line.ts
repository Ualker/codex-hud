/**
 * Activity Line Renderer
 * Renders: ◐ Edit: file.ts | ✓ Read ×3
 * Shows current and recent tool/agent activity
 */

import {
  theme,
  colors,
  remainingBar,
  inlineSeparator,
  icons,
  getSpinnerFrame,
  sanitizeTerminalText,
  stripAnsi,
  truncate,
  truncateStart,
  truncateAnsi,
  visualLength,
} from '../colors.js';
import type {
  AgentActivity,
  AgentActivityRow,
  HudData,
  ToolActivity,
  ToolCall,
  PlanProgress,
  TurnActivity,
} from '../../types.js';
import { quotaFreshness, renderCompactAlerts } from './quota-line.js';
import { renderRemainingContext } from './identity-line.js';
import { hudDetailsExpanded } from '../detail-level.js';
import { isExecutionTool } from '../../utils/tool-names.js';
import { extractCommandHead } from '../../utils/command-head.js';
import {
  formatCompactAge,
} from '../../utils/format-age.js';
import { osc8Link, fileUrl } from '../../utils/hyperlinks.js';
import { buildContextUsage } from '../../context-usage.js';
import { isChinese, text } from '../locale.js';
import { renderPagedRows, wrapOverlayText } from '../viewport.js';

export type ToolDetailsMode = 'off' | 'targets' | 'full';

// Runtime override set by the `t` hotkey; the environment variable only
// provides the initial mode.
let toolDetailsModeOverride: ToolDetailsMode | null = null;

export function toolDetailsMode(): ToolDetailsMode {
  if (toolDetailsModeOverride !== null) {
    return toolDetailsModeOverride;
  }
  const value = process.env.CODEX_HUD_TOOL_DETAILS;
  if (value === 'off' || value === 'full' || value === 'targets') {
    return value;
  }
  return 'targets';
}

const TOOL_DETAILS_MODE_ORDER: readonly ToolDetailsMode[] = [
  'targets',
  'full',
  'off',
];

/** Cycle targets → full → off. All user feedback comes from the UI notice. */
export function cycleToolDetailsMode(step: 1 | -1 = 1): ToolDetailsMode {
  const index = TOOL_DETAILS_MODE_ORDER.indexOf(toolDetailsMode());
  const length = TOOL_DETAILS_MODE_ORDER.length;
  toolDetailsModeOverride = TOOL_DETAILS_MODE_ORDER[(index + step + length) % length];
  return toolDetailsModeOverride;
}

/**
 * Tools whose display detail is a filesystem path. Paths carry their most
 * specific information at the end, so they truncate from the start.
 */
const PATH_DETAIL_TOOLS = new Set(['read', 'write', 'edit']);

function isPathDetailTool(toolName: string): boolean {
  return PATH_DETAIL_TOOLS.has(toolName.toLowerCase());
}

export function formatAgentElapsed(startedAt: Date, nowMs: number = Date.now()): string {
  const startedAtMs = startedAt.getTime();
  if (!Number.isFinite(startedAtMs)) {
    throw new Error('Agent elapsed startedAt must be a valid Date');
  }
  if (!Number.isFinite(nowMs)) {
    throw new Error('Agent elapsed nowMs must be finite');
  }

  // startedAt comes from rollout events written by another process; clock
  // skew can put it slightly in the future. Render "just started" instead of
  // failing the whole frame.
  const elapsedSeconds = Math.max(0, Math.floor((nowMs - startedAtMs) / 1000));
  if (elapsedSeconds < 60) {
    return `${elapsedSeconds}s`;
  }

  const elapsedMinutes = Math.floor(elapsedSeconds / 60);
  if (elapsedMinutes < 60) {
    const seconds = elapsedSeconds % 60;
    return `${elapsedMinutes}m${seconds.toString().padStart(2, '0')}s`;
  }

  const hours = Math.floor(elapsedMinutes / 60);
  const minutes = elapsedMinutes % 60;
  return `${hours}h${minutes.toString().padStart(2, '0')}m`;
}

function renderAgentRow(
  icon: string,
  label: string,
  suffix: string,
  color: (text: string) => string,
  width: number
): string {
  const fixedWidth = visualLength(icon) + 1 + visualLength(suffix);
  const plain = width >= fixedWidth + 1
    ? `${icon} ${truncate(label, width - fixedWidth)}${suffix}`
    : `${icon} ${label}${suffix}`;
  return truncateAnsi(color(plain), width);
}

type TreeAgent = NonNullable<AgentActivity['tree']>[number];

function agentAction(row: TreeAgent): string {
  if (row.status === 'idle') return text('Idle', '空闲');
  switch (row.lastAction) {
    case 'started': return text('Started', '已启动');
    case 'thinking': return text('Thinking', '思考中');
    case 'responding': return text('Responding', '回复中');
    case 'completed': return text('Completed', '已完成');
    case 'tool-call':
    case 'tool-result': {
      const action = row.lastAction === 'tool-call' ? text('Tool', '执行') : text('Result', '返回');
      const tool = row.toolName && toolDetailsMode() !== 'off' ? sanitizeTerminalText(row.toolName) : '';
      return tool ? action + ' ' + tool : action;
    }
    default: return row.status === 'starting' ? text('Starting', '启动中') : '';
  }
}

function renderAgentActivityRow(row: AgentActivityRow | TreeAgent, width: number, nowMs: number, showActivity: boolean): string {
  const safeLabel = sanitizeTerminalText(row.label) || text('agent', '子代理');
  const depth = 'depth' in row ? Math.floor(row.depth) : 0;
  const prefix = depth > 0 ? ' '.repeat(Math.min((depth - 1) * 2, Math.floor(width / 4), 16)) + icons.descendant + ' ' : '';
  if (row.status === 'tracking-error') {
    return renderAgentRow(prefix + icons.cross, safeLabel, text(' tracking error', ' 跟踪异常'), theme.error, width);
  }
  const idle = row.status === 'idle';
  // Unknown upstream statuses or a missing/invalid timer degrade to a visible
  // error row. Throwing here would fail renderHud every frame and blank the
  // whole HUD over one bad rollout record.
  const timerInvalid = row.elapsedStartedAt ? !Number.isFinite(row.elapsedStartedAt.getTime()) : !('depth' in row);
  if (!idle && (timerInvalid || (row.status !== 'starting' && row.status !== 'running'))) {
    return renderAgentRow(prefix + icons.cross, safeLabel, text(' display error', ' 显示异常'), theme.error, width);
  }

  const spinner = prefix + (idle ? icons.pending : getSpinnerFrame());
  const style = idle ? colors.dim : theme.agentRunning;
  const elapsed = !idle && row.elapsedStartedAt ? ' ' + formatAgentElapsed(row.elapsedStartedAt, nowMs) : '';
  const descendants = 'activeDescendantCount' in row && row.activeDescendantCount > 0
    ? ` ${icons.descendant}${row.activeDescendantCount}`
    : '';
  const suffix = elapsed + descendants;
  if (!showActivity) return renderAgentRow(spinner, safeLabel, suffix, style, width);
  const action = 'depth' in row ? agentAction(row) : '';
  const minimumWidth = visualLength(spinner + suffix) + 1 + Math.min(visualLength(safeLabel), 12);
  // Elapsed time and silence answer different questions. Do not imply that
  // a quiet agent has stalled, or sacrifice its name just to show two clocks.
  if (row.lastActivityAt && Number.isFinite(row.lastActivityAt.getTime())) {
    const age = formatAgentElapsed(row.lastActivityAt, nowMs);
    const full = text(` · last activity ${age} ago`, ` · 最近活动 ${age} 前`);
    const note = [
      ...(action ? [' · ' + action + full, ' · ' + action + text(` ${age} ago`, ` ${age} 前`)] : []),
      full,
      text(` · ${age} ago`, ` · ${age} 前`),
      text(` ${age} ago`, ` ${age} 前`),
    ].find(clue => visualLength(clue) + minimumWidth <= width);
    if (note) {
      const status = renderAgentRow(spinner, safeLabel, suffix, style, width - visualLength(note));
      return status + colors.dim(note);
    }
  }
  const detail = action && minimumWidth + 3 + visualLength(action) <= width ? ' · ' + action : '';
  return renderAgentRow(spinner, safeLabel, suffix + detail, style, width);
}

export function renderAgentLines(
  agentActivity: AgentActivity | undefined,
  width: number,
  nowMs: number = Date.now(),
  showActivity = false
): string[] {
  if (!agentActivity) {
    return [];
  }
  if (agentActivity.rootTrackingError) {
    return [renderAgentRow(icons.cross, text('agent', '子代理'), text(' tracking error', ' 跟踪异常'), theme.error, width)];
  }
  const rows = showActivity && agentActivity.tree?.length ? agentActivity.tree : agentActivity.rows;
  return rows.map((row) => renderAgentActivityRow(row, width, nowMs, showActivity));
}

/**
 * One-row stand-in for several agent rows, used when the pane cannot show all
 * of them. Collapsing keeps the fact that N agents are running — plain
 * truncation used to drop the extra agents *and* the plan row underneath them,
 * hiding the most work exactly when the most work was happening.
 *
 * Returns null when the rows carry per-row information a count cannot express
 * (errors), so the caller falls back to another compression step.
 */
export function renderAgentSummaryLine(
  agentActivity: AgentActivity | undefined,
  width: number,
  nowMs: number = Date.now()
): string | null {
  const rows = agentActivity?.rows;
  if (!agentActivity || agentActivity.rootTrackingError || !rows || rows.length < 2) {
    return null;
  }

  let oldestStartedAtMs = Number.POSITIVE_INFINITY;
  let descendants = 0;
  for (const row of rows) {
    if (row.status !== 'starting' && row.status !== 'running') {
      return null;
    }
    const startedAtMs = row.elapsedStartedAt?.getTime();
    if (startedAtMs === undefined || !Number.isFinite(startedAtMs)) {
      return null;
    }
    oldestStartedAtMs = Math.min(oldestStartedAtMs, startedAtMs);
    descendants += row.activeDescendantCount;
  }

  const spinner = getSpinnerFrame();
  const elapsed = formatAgentElapsed(new Date(oldestStartedAtMs), nowMs);
  const descendantSuffix = descendants > 0 ? ` ${icons.descendant}${descendants}` : '';
  return truncateAnsi(
    theme.agentRunning(
      `${spinner} ${rows.length} ${text('agents', '个子代理')} ${elapsed}${descendantSuffix}`
    ),
    width
  );
}

/**
 * Shown while the HUD has no live turn state to display. Without it the HUD
 * silently renders three rows in a seven-row pane and a first-time user cannot
 * tell "waiting for Codex to start" apart from "the HUD is broken".
 *
 * Codex creates a rollout lazily, on the
 * first turn, so a session can be bound and identified — its id comes from the
 * session store, not the rollout — while nothing has been written for the HUD
 * to read. Observed live on a session sitting at the prompt for 19 hours with
 * no rollout file anywhere on disk.
 */
export function renderBindingHintLine(
  data: HudData,
  width: number = Number.POSITIVE_INFINITY
): string | null {
  if (data.turnActivity) {
    return null;
  }
  const binding = data.bindingInfo;
  if (!data.codexExited && !data.session && (binding?.waitingReason || binding?.error)) {
    const reason = binding.error ? text('Session lookup failed', '会话查找失败')
      : binding.waitingReason === 'Connection logs unavailable' ? text('Connection logs unavailable', '无法读取连接日志')
      : binding.waitingReason === 'Catching up on connection history' ? text('Reading connection history', '正在读取连接历史')
      : binding.waitingReason?.startsWith('Multiple') ? text('Multiple connections match', '匹配到多个连接')
      : text('Verifying session ownership', '正在核对会话归属');
    const short = `${icons.pending} ${reason}`;
    const full = short + text(' · retrying · i info', ' · 正在重试 · i 详情');
    return theme.warning(truncate(visualLength(full) <= width ? full : short + ' · i', width));
  }
  // With Codex gone, both texts below become lies: nothing is starting and
  // nothing is waiting. Observed live — Codex quit at the trust prompt and
  // the pane kept saying "Waiting for a Codex session…".
  const message =
    data.codexExited === true
      ? text('Codex exited · run codex to restart', 'Codex 已退出 · 运行 codex 重启')
      : data.session
        ? text('Session ready · no turns yet', '会话就绪 · 等待首条消息')
        : text('Waiting for a Codex session…', '等待 Codex 会话…');
  return truncateAnsi(colors.dim(`${icons.pending} ${message}`), width);
}

type ToolGroupStatus = 'completed' | 'error' | 'yielded';

interface ToolCallGroup extends ToolCall {
  count: number;
  detail?: string;
  combinedDuration?: number;
}

export function formatToolDuration(durationMs: number): string {
  if (durationMs < 1000) {
    return `${Math.max(0, Math.round(durationMs))}ms`;
  }

  const seconds = durationMs / 1000;
  if (seconds < 60) {
    return `${seconds.toFixed(seconds < 10 ? 1 : 0)}s`;
  }

  const wholeSeconds = Math.floor(seconds);
  const minutes = Math.floor(wholeSeconds / 60);
  const remainingSeconds = wholeSeconds % 60;
  return `${minutes}m${remainingSeconds.toString().padStart(2, '0')}s`;
}

const formatAge = formatCompactAge;
const COMPLETION_VISIBLE_MS = 8000;

/** Codex's error codes in the words a user would act on. */
const TURN_ERROR_LABELS: Record<string, string> = {
  usage_limit_exceeded: text('usage limit', '额度用尽'),
  server_overloaded: text('model at capacity', '模型繁忙'),
};

const MAX_TURN_ERROR_REASON_LENGTH = 48;

/**
 * A known code gets its label; anything else falls back to the message's
 * first clause (`stream disconnected before completion: error sending…`
 * reads as `stream disconnected before completion`), then to the bare code.
 */
function describeTurnError(
  error: TurnActivity['lastTurnError']
): string | null {
  if (!error) {
    return null;
  }
  const label = error.code ? TURN_ERROR_LABELS[error.code] : undefined;
  if (label) {
    return label;
  }
  const clause = error.message?.split(/[.:(]/)[0]?.trim();
  if (clause) {
    return truncate(sanitizeTerminalText(clause), MAX_TURN_ERROR_REASON_LENGTH);
  }
  return error.code ? sanitizeTerminalText(error.code) : null;
}

function turnPhasePresentation(
  activity: TurnActivity
): { label: string; icon: string; color: (text: string) => string } {
  switch (activity.phase) {
    case 'awaiting-approval':
      return {
        label: text('Approval needed', '等待审批'),
        icon: icons.pause,
        color: theme.warning,
      };
    case 'thinking':
      return {
        label: text('Thinking', '思考中'),
        icon: getSpinnerFrame(),
        color: theme.toolRunning,
      };
    case 'running-tool':
      return {
        label: text('Running tool', '正在执行'),
        icon: getSpinnerFrame(),
        color: theme.toolRunning,
      };
    case 'responding':
      return {
        label: text('Responding', '回复中'),
        icon: getSpinnerFrame(),
        color: theme.info,
      };
    case 'aborted':
      return {
        label: text('Turn aborted', '回合已取消'),
        icon: icons.cross,
        color: theme.error,
      };
    case 'failed': {
      // The provider ended the turn; say why in the words the user would
      // search for, never as a completion.
      const reason = describeTurnError(activity.lastTurnError);
      return {
        label: text('Turn failed', '回合失败') + (reason ? ` · ${reason}` : ''),
        icon: icons.cross,
        color: theme.error,
      };
    }
    case 'interrupted':
      // Backed by a confirmed error banner on the main pane; the freshness
      // suffix alongside says how long the turn has been silent.
      return {
        label: text('Turn likely interrupted', '回合可能已中断'),
        icon: icons.cross,
        color: theme.error,
      };
    case 'exited':
      // The pane is back at the user's shell; nothing will consume input.
      // Not an error — quitting is normal — but "Idle · waiting for you"
      // would be a lie, so say what happened and the one-word way back.
      return {
        label: text('Codex exited · run codex to restart', 'Codex 已退出 · 运行 codex 重启'),
        icon: icons.pending,
        color: colors.dim,
      };
    case 'idle':
      return {
        label: text('Idle · waiting for you', '空闲 · 等待输入'),
        icon: icons.check,
        color: theme.value,
      };
  }
}

function turnCallCount(tools: NonNullable<ToolActivity['turn']>, scope: 'this' | 'last' | ''): string {
  const number = `${tools.partial ? icons.atLeast : ''}${tools.calls}`;
  if (isChinese) return `${scope === 'this' ? '本轮' : scope ? '上轮' : ''}调用 ${number} 次`;
  return `${number} tool ${plural(tools.calls, 'call')}${scope ? ' ' + scope + ' turn' : ''}`;
}

export function renderTurnActivityLine(
  activity: TurnActivity | undefined,
  width: number = Number.POSITIVE_INFINITY,
  nowMs: number = Date.now(),
  pendingQuestions = 0,
  tools?: ToolActivity['turn'],
  activeAgents = 0
): string | null {
  const pending = pendingQuestions > 0 ? theme.warning(text(`${pendingQuestions} to answer`, `${pendingQuestions} 项待答`)) : '';
  if (!activity) return pending || null;
  const presentation = turnPhasePresentation(activity);
  const durationMs = activity.lastTurnDurationMs;
  const hasDuration =
    durationMs !== undefined && Number.isFinite(durationMs) && durationMs >= 0;
  // Use the end of the completed turn, not the most recent log append. A
  // replayed session or a later background event must not restart the cue.
  const idleMs = hasDuration && activity.phase === 'idle' ? nowMs - activity.since.getTime() : -1;
  const justCompleted = hasDuration && !pending && !activity.lastTurnError &&
    idleMs >= 0 && idleMs < COMPLETION_VISIBLE_MS;
  const elapsed = ['thinking', 'running-tool', 'responding'].includes(activity.phase)
    ? formatAge(nowMs - activity.since.getTime()) : '';
  const eventAgeMs = Math.max(
    0,
    nowMs - activity.lastActivityAt.getTime()
  );
  // A phase often starts with the latest event. Only show a second clock
  // when the displayed ages differ or the phase has no clock of its own.
  const eventAge = !justCompleted && eventAgeMs >= 5000 ? formatAge(eventAgeMs) : '';
  const freshness = eventAge && eventAge !== elapsed
    ? colors.dim(text(` · event ${eventAge} ago`, ` · 最近活动 ${eventAge} 前`)) : '';
  // The last turn's wall time is parsed from every task_complete but never
  // reached the screen: it is the anchor for "how long does a turn here
  // usually take". Idle is where that question gets asked, and the cell is
  // the first to go when the row is too narrow.
  // A failed turn's wall time is how much work was lost, not how long a turn
  // here usually takes — stated, but never as "last turn".
  const ttftMs = activity.lastTimeToFirstTokenMs;
  const ttftPart =
    hudDetailsExpanded() &&
    activity.phase === 'idle' &&
    !justCompleted &&
    ttftMs !== undefined &&
    Number.isFinite(ttftMs) &&
    ttftMs >= 0
      ? ` · ttft ${formatToolDuration(ttftMs)}`
      : '';
  const lastTurn =
    hasDuration && activity.phase === 'idle' && !justCompleted
      ? colors.dim(` · ${text('last turn', '上轮')} ${formatToolDuration(durationMs)}${ttftPart}`)
      : hasDuration && activity.phase === 'failed'
        ? colors.dim(` · ${text('after', '耗时')} ${formatToolDuration(durationMs)}`)
        : '';
  const label = pending && activity.phase === 'idle' ? text('Idle', '空闲') : presentation.label;
  const base = justCompleted
    ? theme.success(`${icons.check} ${text('Completed in', '已完成，耗时')} ${formatToolDuration(durationMs)} · ${text('Idle', '空闲')}`)
    : presentation.color(`${presentation.icon} ${label}${elapsed ? ' ' + elapsed : ''}`);
  const questions = pending && visualLength(base) + 3 + visualLength(pending) > width
    ? theme.warning(`Q${pendingQuestions}`) : pending;
  const status = questions ? `${base} · ${questions}` : base;
  if (questions && visualLength(status) > width) {
    return renderCompactAlerts({ turnActivity: activity, pendingQuestionCount: pendingQuestions }, width, nowMs);
  }
  let line = status + lastTurn + freshness;
  if (lastTurn && Number.isFinite(width) && visualLength(line) > width) {
    line = status + freshness;
  }
  if (freshness && visualLength(line) > width) line = status;
  if (tools?.calls && activity.phase !== 'exited') {
    const scope = activity.phase !== 'idle' ? 'this'
      : justCompleted || (lastTurn && line.includes(lastTurn)) ? '' : 'last';
    const count = turnCallCount(tools, scope);
    const room = width - visualLength(line) - visualLength(count) - 3;
    if (room >= 0) {
      // Do not shift the count column as elapsed time crosses 9s → 10s.
      const timerPad = (elapsed ? Math.max(0, 3 - elapsed.length) : 0)
        + (freshness && line.includes(freshness) ? Math.max(0, 3 - eventAge.length) : 0);
      const countPad = Number(tools.calls < 10 && !tools.partial && !isChinese && room > timerPad);
      line += ' '.repeat(Math.min(room, timerPad)) + inlineSeparator() + colors.dim(' '.repeat(countPad) + count);
    }
  }
  // Agents may outlive a turn. This count describes what is still active,
  // since the active tree cannot establish how many agents ran in the past.
  if (justCompleted && activeAgents > 0) {
    const agents = text(` · ${activeAgents} active ${plural(activeAgents, 'agent')}`, ` · ${activeAgents} 个活跃子代理`);
    if (visualLength(line) + visualLength(agents) <= width) line += colors.dim(agents);
  }
  return truncateAnsi(line, width);
}

/**
 * Collector keys are internal names; the health row is the one place a user
 * reads them, so each gets a phrase that says what stopped working. "git
 * stale" and "protocol unknown 17" both prompted "what does that mean?".
 */
function plural(count: number, noun: string): string {
  return count === 1 ? noun : `${noun}s`;
}

export const COLLECTOR_LABELS: Record<string, string> = {
  git: text('git status', 'Git 状态'),
  rollout: text('session log', '会话日志'),
  agents: text('agent tracking', '子代理跟踪'),
  session: text('session binding', '会话绑定'),
  publication: text('overview sync', '总览同步'),
  environment: text('project scan', '项目扫描'),
  project: text('project', '项目'),
  config: text('Codex config', 'Codex 配置'),
  overview: text('session overview', '会话总览'),
  renderer: text('HUD display', 'HUD 显示'),
};

export const COLLECTOR_ERROR_HINTS = {
  'missing-file': text('file missing', '文件缺失'),
  'access-denied': text('permission denied', '权限不足'),
  'invalid-log': text('invalid log', '日志损坏'),
  'read-limit': text('log record too large', '日志记录过大'),
  truncated: text('log changed', '日志已变更'),
};

export function renderHealthLine(
  data: HudData,
  width: number = Number.POSITIVE_INFINITY,
  nowMs: number = Date.now()
): string | null {
  const warnings: string[] = [];
  if (data.pendingBytes && data.pendingBytes >= 1024 * 1024) {
    const backlog = Math.ceil(data.pendingBytes / 1024 / 1024);
    warnings.push(text(`Catching up · ${backlog} MiB queued`, `正在追赶日志 · 剩余 ${backlog} MiB`));
  }
  for (const [name, health] of Object.entries(
    data.collectorHealth ?? {}
  )) {
    if (!health) {
      continue;
    }
    const label = COLLECTOR_LABELS[name] ?? name;
    if (health.status === 'error') {
      if (name === 'publication') {
        warnings.push(text('Overview sync pending · retrying', '总览同步待确认 · 正在重试'));
        continue;
      }
      const hint = health.errorKind ? COLLECTOR_ERROR_HINTS[health.errorKind] : undefined;
      const detail = hint ?? (name === 'agents' ? text('see --doctor', '查看 --doctor') : undefined);
      warnings.push(label + text(' unavailable', '不可用') + (detail ? ` (${detail})` : ''));
    } else if (health.status === 'stale') {
      // A stale collector has succeeded before, so it always carries a
      // timestamp; `pending` covers the never-succeeded case and stays silent.
      const age = health.lastSuccessAt
        ? formatAge(nowMs - health.lastSuccessAt.getTime()) + text(' old', ' 前更新')
        : text('not refreshing', '未刷新');
      warnings.push(`${label} ${age}`);
    }
  }

  const protocolHealth = data.protocolHealth;
  if (protocolHealth) {
    // Unknown response/event types can hide tool or turn state the HUD
    // renders, so they are warnings. Unknown top-level records are a separate,
    // dim note (renderProtocolNoteLine): Codex adds those with releases, and
    // every one so far arrived beside the records the HUD already reads.
    const nested = describeUnknownRecords(
      mergeUnknownCounters(
        protocolHealth.unknownResponseTypes,
        protocolHealth.unknownEventTypes
      )
    );
    if (nested) {
      const types = Object.keys(mergeUnknownCounters(protocolHealth.unknownTopLevelTypes,
        protocolHealth.unknownResponseTypes, protocolHealth.unknownEventTypes)).length;
      warnings.push(hudDetailsExpanded() ? nested : text(`Protocol compatibility · ${types} ${plural(types, 'type')} · d details`,
        `协议兼容性 · ${types} 种未知类型 · d 详情`));
    }
    if (protocolHealth.malformedLines > 0) {
      const count = protocolHealth.malformedLines;
      warnings.push(text(`${count} unreadable session-log ${plural(count, 'line')}`, `${count} 行会话日志无法解析`));
    }
  }

  if (warnings.length === 0) {
    return null;
  }
  return truncateAnsi(
    theme.warning(`${healthIcon()} ${warnings.join(' · ')} · i ${text('info', '详情')}`),
    width
  );
}

function healthIcon(): string {
  return process.env.CODEX_HUD_ASCII === '1' ? '!' : '⚠';
}

function mergeUnknownCounters(
  ...counters: Record<string, number>[]
): Record<string, number> {
  const merged: Record<string, number> = {};
  for (const counter of counters) {
    for (const [name, count] of Object.entries(counter)) {
      merged[name] = (merged[name] ?? 0) + count;
    }
  }
  return merged;
}

/** How many type names the note spells out before trailing off. */
const MAX_NAMED_UNKNOWN_TYPES = 3;

/**
 * `2 unrecognized Codex records: token_usage_record`. The bare count used to
 * be the whole message, and "what is that?" was the user's first question:
 * the type name is what a release note or a whitelist search needs.
 */
function describeUnknownRecords(
  counters: Record<string, number>
): string | null {
  const entries = Object.entries(counters).filter(([, count]) => count > 0);
  const total = entries.reduce((sum, [, count]) => sum + count, 0);
  if (total === 0) {
    return null;
  }
  const names = entries
    .sort(([leftName, left], [rightName, right]) =>
      right - left || leftName.localeCompare(rightName)
    )
    .map(([name]) => sanitizeTerminalText(name))
    .filter(Boolean);
  const named = names.slice(0, MAX_NAMED_UNKNOWN_TYPES);
  const suffix = names.length > named.length ? ', …' : '';
  return text(`${total} unrecognized Codex ${plural(total, 'record')}: `, `${total} 条未知 Codex 记录 · `) +
    named.join(', ') + suffix;
}

/**
 * Dim note for record types this build does not know at the top level. Kept
 * off the warning row: a warning color for a harmless new record trained the
 * user to ignore the one row that reports real faults, while the row budget
 * ladder can drop this note first when live state needs the row.
 */
function noteIcon(): string {
  return process.env.CODEX_HUD_ASCII === '1' ? 'i' : icons.pending;
}

export function renderProtocolNoteLine(
  data: HudData,
  width: number = Number.POSITIVE_INFINITY
): string | null {
  const protocolHealth = data.protocolHealth;
  if (!protocolHealth) {
    return null;
  }
  const note = describeUnknownRecords(protocolHealth.unknownTopLevelTypes);
  if (!note) {
    return null;
  }
  return truncateAnsi(colors.dim(`${noteIcon()} ${note}`), width);
}

/**
 * The dim note row: unknown top-level records, and probes that have gone
 * slow. Past their budgets tmux and ps probes time out and every consumer
 * degrades silently (the overview loses bindings, liveness stays unknown)
 * while the pane looks healthy; measured 0.3-5.4s per tmux round trip at
 * load average 96. Saying so is the difference between "the HUD is stale"
 * and "the machine is".
 */
export function renderNoteLine(
  data: HudData,
  width: number = Number.POSITIVE_INFINITY
): string | null {
  const notes: string[] = [];
  const protocolNote = data.protocolHealth
    ? describeUnknownRecords(data.protocolHealth.unknownTopLevelTypes)
    : null;
  const nested = data.protocolHealth && Object.keys({...data.protocolHealth.unknownResponseTypes,...data.protocolHealth.unknownEventTypes}).length > 0;
  if (protocolNote && (hudDetailsExpanded() || !nested)) {
    const types = Object.keys(data.protocolHealth!.unknownTopLevelTypes).length;
    notes.push(hudDetailsExpanded() ? protocolNote : text(`Protocol notice · ${types} ${plural(types, 'type')} · d details`,
      `协议提示 · ${types} 种未知类型 · d 详情`));
  }
  if (hudDetailsExpanded() && data.rateLimitsObservedAt) {
    notes.push(quotaFreshness(data));
  }
  const slowest = data.slowProbes?.[0];
  if (slowest) {
    notes.push(
      `${text('probes slow', '探测缓慢')} · ${sanitizeTerminalText(slowest.name)} ${formatToolDuration(slowest.ms)}`
    );
  }
  if (notes.length === 0) {
    return null;
  }
  const prefix = slowest ? healthIcon() : noteIcon();
  return truncateAnsi(colors.dim(`${prefix} ${notes.join(' · ')}`), width);
}

/** Compact layouts share one failure window, even if later calls fill the history. */
export function visibleToolActivity(data: HudData, nowMs: number): ToolActivity | undefined {
  const activity = data.toolActivity;
  const phase = data.turnActivity?.phase;
  if (!activity || data.paneFreshSession || phase === 'exited') return;
  const { turn, recentCalls } = activity;
  const runningCalls = activity.runningCalls ?? recentCalls.filter(call => call.status === 'running');
  const current = turn ? recentCalls.slice(Math.max(0, recentCalls.length - turn.calls)) : recentCalls;
  const full = !data.focusMode && hudDetailsExpanded();
  const history = full ? current.filter(call => call.status !== 'running') : [];
  // Older logs without a start marker can only supply the bounded history.
  const failure = turn ? turn.lastFailure : [...current].reverse().find(call => call.status === 'error');
  // Only a confirmed failure in this turn persists with its failed state.
  // Older logs and running turns still expire the transient error cue.
  if (failure && phase !== 'idle' &&
      ((phase === 'failed' && turn?.lastFailure) ||
        nowMs - (turn?.lastFailure?.endedAtMs ?? failure.timestamp.getTime() + (failure.duration ?? 0)) < 60_000) &&
      !history.some(call => call.id === failure.id)) {
    history.unshift(failure);
  }
  const visible = [...history, ...runningCalls];
  return { ...activity, recentCalls: visible, runningCalls, totalCalls: full ? activity.totalCalls : visible.length };
}

function formatToolWorkdir(workdir: string): string {
  const normalized = workdir.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalized) {
    return '/';
  }
  return normalized.slice(normalized.lastIndexOf('/') + 1) || normalized;
}

function presentationStatus(call: ToolCall): ToolGroupStatus {
  if (call.status === 'error') {
    return 'error';
  }
  if (call.result?.kind === 'yielded') {
    return 'yielded';
  }
  return 'completed';
}

/**
 * Safe display detail for an execution tool in `targets` mode.
 * write_stdin targets are collector-synthesized labels without command
 * content, so they pass through unchanged.
 */
function executionDisplayHead(call: ToolCall): string | undefined {
  if (!call.target) {
    return undefined;
  }
  if (call.name.toLowerCase() === 'write_stdin') {
    return sanitizeTerminalText(call.target);
  }
  const head = extractCommandHead(call.target);
  return head ? sanitizeTerminalText(head) : undefined;
}

export function toolDisplayDetail(call: ToolCall, mode: ToolDetailsMode): string | undefined {
  if (mode === 'off') return undefined;
  if (mode === 'full') return call.summary ?? call.target;
  return isExecutionTool(call.name) ? executionDisplayHead(call) : call.target ?? call.summary;
}

function toolCallHasDetail(call: ToolCall): boolean {
  return Boolean(
    call.summary ??
    call.target ??
    call.workdir ??
    call.result ??
    call.duration
  );
}

/**
 * Whether a call's workdir is the session's own cwd, after trailing-slash
 * and separator normalization (the collector stores the value verbatim).
 */
function isSessionCwd(
  workdir: string,
  sessionCwd: string | undefined
): boolean {
  if (!sessionCwd) {
    return false;
  }
  const normalize = (value: string): string => {
    const cleaned = value.replace(/\\/g, '/').replace(/\/+$/, '');
    return cleaned === '' ? '/' : cleaned;
  };
  return normalize(workdir) === normalize(sessionCwd);
}

function yieldedTarget({ result }: ToolCall): string | undefined {
  if (result?.kind !== 'yielded') return undefined;
  if (result.cellId) return text('cell ', '执行单元 ') + sanitizeTerminalText(result.cellId);
  if (result.sessionId) return text('session ', '会话 ') + sanitizeTerminalText(result.sessionId);
  return undefined;
}

function renderToolCallDetail(
  call: ToolCall | ToolCallGroup,
  maxWidth: number,
  nowMs: number,
  paused: boolean = false,
  sessionCwd?: string,
  grouped = false
): string {
  const status = call.status === 'running' ? 'running' : presentationStatus(call);
  const icon = status === 'running'
    ? paused
      ? icons.pause
      : getSpinnerFrame()
    : status === 'error'
      ? icons.cross
      : status === 'yielded'
        ? icons.refresh
        : icons.check;
  const statusColor = status === 'running' || status === 'yielded'
    ? theme.toolRunning
    : status === 'error'
      ? theme.error
      : theme.toolCompleted;

  // A group already has one live marker next to its running/paused count.
  const repeated = 'count' in call && call.count > 1;
  const safeName = sanitizeTerminalText(call.name) || text('tool', '工具');
  const name = repeated ? `${safeName} ${icons.multiply}${call.count}` : safeName;
  const prefix = grouped && status === 'running' ? name : `${icon} ${name}`;
  // The active marker/name is accented; the command itself uses the normal
  // foreground. Completed history recedes and failed calls keep their alert.
  const colorFn = (plain: string): string => status === 'running' && plain.startsWith(prefix)
    ? (paused ? theme.warning : statusColor)(prefix) + plain.slice(prefix.length)
    : statusColor(plain);
  const detailsMode = toolDetailsMode();
  // In `targets` mode execution tools show only a command head (`npm test`,
  // `sed && rg`); the full summary stays exclusive to `full` mode. The head
  // is re-derived here as defense in depth: even if a raw command ends up in
  // `target`, only program names and known subcommands reach the screen.
  const rawDetail = toolDisplayDetail(call, detailsMode);
  const detail = rawDetail ? sanitizeTerminalText(rawDetail) : undefined;
  // The workdir tag earns its slot only when it says something: codex sends
  // a workdir on every exec, and nearly every one is the session's own cwd,
  // so an unconditional `@prj` stood in the row's most detailed slot as a
  // no-op. Only a call that ran somewhere else keeps the tag.
  const workdir =
    detailsMode !== 'off' && call.workdir && !isSessionCwd(call.workdir, sessionCwd)
      ? `@${formatToolWorkdir(call.workdir)}`
      : undefined;
  const durationMs = call.status === 'running'
    ? Math.max(0, nowMs - call.timestamp.getTime())
    : repeated ? call.combinedDuration : call.result?.wallTimeMs ?? call.duration;
  const duration =
    durationMs !== undefined && Number.isFinite(durationMs)
      ? formatToolDuration(durationMs) + (repeated ? text(' total', ' 合计') : '')
      : undefined;
  const result = call.result?.kind === 'exited' && call.result.exitCode !== undefined
    ? `exit ${call.result.exitCode}`
    : yieldedTarget(call);

  // Up through 99m59s, right-padding the live clock keeps the next tool cell
  // aligned without opening a wide gap between the command and its duration.
  const timer = status === 'running' && Number.isFinite(maxWidth) ? duration?.padEnd(6) : duration;
  let suffixParts = [workdir, timer, result].filter(
    (part): part is string => Boolean(part)
  );
  const buildPlain = (summary: string | undefined): string => {
    const summaryPart = summary ? `: ${summary}` : '';
    const suffix = suffixParts.length > 0 ? ` ${suffixParts.join(' ')}` : '';
    return `${prefix}${summaryPart}${suffix}`;
  };

  if (!Number.isFinite(maxWidth)) {
    return colorFn(buildPlain(detail));
  }

  let plain = buildPlain(detail);
  if (duration && timer !== duration && visualLength(plain) > maxWidth) {
    suffixParts = suffixParts.map(part => part === timer ? duration : part);
    plain = buildPlain(detail);
  }
  if (visualLength(plain) <= maxWidth) {
    return colorFn(plain);
  }

  // Working directory is useful context but lower priority than status,
  // duration, and exit/session information.
  if (workdir) {
    suffixParts = suffixParts.filter((part) => part !== workdir);
    plain = buildPlain(detail);
    if (visualLength(plain) <= maxWidth) {
      return colorFn(plain);
    }
  }

  if (detail) {
    const fixedWidth = visualLength(buildPlain(undefined));
    const availableForDetail = Math.max(0, maxWidth - fixedWidth - 2);
    // Paths keep their tail (the file name); other details keep their head.
    const shortened = availableForDetail >= 4
      ? isPathDetailTool(call.name)
        ? truncateStart(detail, availableForDetail)
        : truncate(detail, availableForDetail)
      : undefined;
    plain = buildPlain(shortened);
  }

  if (status === 'error' && result && visualLength(plain) > maxWidth) {
    const short = `${prefix} ${result}`;
    plain = visualLength(short) <= maxWidth ? short : `${icon} ${result}`;
  }
  return truncateAnsi(colorFn(plain), maxWidth);
}

/** A single, turn-scoped call can share the phase row. Keep the two clocks
 * distinct and leave history, unscoped calls and errors on their own rows. */
export function renderTurnWithTool(
  activity: TurnActivity | undefined, tools: ToolActivity | undefined, width: number, now: number, cwd: string
): string | null {
  if (activity?.phase !== 'running-tool' || !tools?.turn?.calls || tools.runningCalls?.length !== 1 ||
      tools.recentCalls.length !== 1 || toolDetailsMode() === 'off' || !Number.isFinite(width)) return null;
  // Keep the command next to the phase. Reserve only the extra digit in
  // the elapsed clock; the lower-priority call count comes after the work.
  const state = renderTurnActivityLine(activity, width, now);
  if (!state) return null;
  const base = state + ' '.repeat(Math.max(0, 3 - formatAge(now - activity.since.getTime()).length));
  const count = turnCallCount(tools.turn, 'this');
  const room = width - visualLength(base) - 3;
  if (room < 24) return null;
  const available = room - visualLength(count) - 3;
  const detail = renderToolCallDetail(tools.runningCalls[0], available >= 24 ? available : room, now, false, cwd, true);
  return base + inlineSeparator() + detail + (visualLength(detail) <= available ? inlineSeparator() + colors.dim(count) : '');
}

/** Share a group only when the visible operation and outcome agree. */
function groupToolCalls(calls: ToolCall[]): ToolCallGroup[] {
  const groups: ToolCallGroup[] = [];
  const mode = toolDetailsMode();
  for (const call of calls) {
    const name = call.name.toLowerCase();
    if (call.status === 'running' ||
        ((name === 'update_plan' || name === 'wait') && presentationStatus(call) === 'completed')) continue;
    const last = groups[groups.length - 1];
    const detail = toolDisplayDetail(call, mode);
    const duration = call.result?.wallTimeMs ?? call.duration;
    if (last && last.name === call.name && last.workdir === call.workdir &&
        presentationStatus(last) === presentationStatus(call) &&
        last.result?.exitCode === call.result?.exitCode && last.result?.sessionId === call.result?.sessionId &&
        last.result?.cellId === call.result?.cellId && last.detail === detail) {
      last.count++;
      // Report a sum only when every invocation has a known duration.
      last.combinedDuration = last.combinedDuration !== undefined && duration !== undefined
        ? last.combinedDuration + duration : undefined;
    } else {
      groups.push({ ...call, detail, count: 1, combinedDuration: duration });
    }
  }

  return groups;
}

function renderToolGroup(group: ToolCallGroup): string {
  const status = presentationStatus(group);
  const icon = status === 'error'
    ? icons.cross
    : status === 'yielded'
      ? icons.refresh
      : icons.check;
  const colorFn = status === 'error'
    ? theme.error
    : status === 'yielded'
      ? theme.toolRunning
      : theme.toolCompleted;
  const count = group.count > 1 ? ` ${icons.multiply}${group.count}` : '';
  const head = isExecutionTool(group.name) ? executionDisplayHead(group) : undefined;
  const detail = head ? ` (${truncate(head, 24)})` : '';
  const target = yieldedTarget(group);
  const duration = group.count > 1 && group.combinedDuration !== undefined
    ? ` ${formatToolDuration(group.combinedDuration)}${text(' total', ' 合计')}` : '';
  return colorFn(`${icon} ${group.name}${count}`) + colors.dim(detail + (target ? ' ' + target : '') + duration);
}

function joinToolParts(
  parts: string[],
  totalPart: string | null,
  width: number
): string | null {
  if (parts.length === 0) {
    return null;
  }

  const separator = inlineSeparator();
  if (!Number.isFinite(width)) {
    return [...parts, ...(totalPart ? [totalPart] : [])].join(separator);
  }

  const selected: string[] = [];
  const separatorWidth = visualLength(separator);
  const totalWidth = totalPart ? visualLength(totalPart) : 0;
  const reservedForTotal = totalPart ? separatorWidth + totalWidth : 0;
  let usedWidth = 0;

  for (const part of parts) {
    const prefixWidth = selected.length > 0 ? separatorWidth : 0;
    const available = width - usedWidth - prefixWidth - reservedForTotal;
    if (available < 8) {
      break;
    }

    const fitted = visualLength(part) <= available
      ? part
      : truncateAnsi(part, available);
    selected.push(fitted);
    usedWidth += prefixWidth + visualLength(fitted);
    if (visualLength(part) > available) {
      break;
    }
  }

  if (selected.length === 0) {
    const available = Math.max(1, width - reservedForTotal);
    selected.push(truncateAnsi(parts[0], available));
  }
  if (totalPart) {
    selected.push(totalPart);
  }
  return truncateAnsi(selected.join(separator), width);
}

/**
 * Render the tools activity line
 * Format: ◐ exec_command: npm test @repo 1.4s | ✗ exec_command: rg … exit 1
 */
export function renderToolsLine(
  toolActivity: ToolActivity | undefined,
  width: number = Number.POSITIVE_INFINITY,
  nowMs: number = Date.now(),
  partialHistory: boolean = false,
  paused: boolean = false,
  sessionCwd?: string
): string | null {
  if (!toolActivity || (toolActivity.recentCalls.length === 0 && !toolActivity.runningCalls?.length)) {
    return null;
  }
  
  const parts: string[] = [];
  
  // Currently running tool (if any)
  const runningColor = paused ? theme.warning : theme.toolRunning;
  const running = toolActivity.runningCalls ?? toolActivity.recentCalls.filter(c => c.status === 'running');
  const current = running.length > 0 ? running[running.length - 1] : undefined;
  const reversedFinished = groupToolCalls(toolActivity.recentCalls).reverse();
  const detailedFinished =
    reversedFinished.find(
      (call) => call.status === 'error' && toolCallHasDetail(call)
    ) ??
    reversedFinished.find((call) => toolCallHasDetail(call));
  const hideDetails = toolDetailsMode() === 'off';
  if (hideDetails || running.length > 1) {
    // Reserve one cell on 2-9 tools so 9 -> 10 never shifts following tool cells,
    // while keeping a single space between `running` and `·`.
    const countPad = running.length > 1 && running.length < 10 && width >= 60 ? ' ' : '';
    const activity = text(`${plural(running.length, 'tool')} ${paused ? 'paused' : 'running'}`, `个工具${paused ? '已暂停' : '运行中'}`);
    const summary = running.length
      ? runningColor(`${paused ? icons.pause : getSpinnerFrame()} ${countPad}${running.length} ${activity}`)
      : '';
    const failure = reversedFinished.find((call) => call.status === 'error');
    if (hideDetails) return joinToolParts([
      ...(summary ? [summary] : []),
      ...(failure ? [renderToolCallDetail(failure, width, nowMs, false, sessionCwd)] : []),
    ], null, width);
    const detailCount = !Number.isFinite(width) || width >= 100 ? 2 : 1;
    const budget = Number.isFinite(width)
      ? Math.max(12, Math.floor((width - visualLength(summary) - 3) / (detailCount + (failure ? 1 : 0))) - 3)
      : width;
    const active = [...running].sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());
    return joinToolParts([
      summary,
      ...(failure ? [renderToolCallDetail(failure, budget, nowMs, false, sessionCwd)] : []),
      ...active.slice(0, detailCount).map((call) => renderToolCallDetail(call, budget, nowMs, paused, sessionCwd, true)),
    ], null, width);
  }
  // A failed call is more actionable than a running one, so its detail is
  // never dropped for width; successful details still yield to the running
  // tool on narrow panes.
  const showDetailedFinished = Boolean(
    detailedFinished &&
    (!current ||
      detailedFinished.status === 'error' ||
      !Number.isFinite(width) ||
      width >= 100)
  );
  const totalPart =
    toolActivity.totalCalls > toolActivity.recentCalls.length && (width >= 60 || detailedFinished?.status !== 'error')
      ? colors.dim(
          `(${partialHistory ? icons.atLeast : ''}${toolActivity.totalCalls} ${text('total', '次调用')})`
        )
      : null;

  if (current && showDetailedFinished && detailedFinished) {
    const separatorWidth = 3;
    const totalReserve = totalPart
      ? visualLength(totalPart) + separatorWidth
      : 0;
    const detailArea = Math.max(16, width - totalReserve - separatorWidth);
    const currentWidth = Math.floor(detailArea * 0.54);
    const finishedWidth = Number.isFinite(detailArea) ? detailArea - currentWidth : detailArea;
    parts.push(
      renderToolCallDetail(current, currentWidth, nowMs, paused, sessionCwd)
    );
    parts.push(
      renderToolCallDetail(
        detailedFinished,
        finishedWidth,
        nowMs,
        false,
        sessionCwd
      )
    );
  } else {
    if (current) {
      const totalReserve = totalPart ? visualLength(totalPart) + 3 : 0;
      const detailWidth = Number.isFinite(width)
        ? Math.max(20, Math.min(84, width - totalReserve))
        : Number.POSITIVE_INFINITY;
      parts.push(
        renderToolCallDetail(current, detailWidth, nowMs, paused, sessionCwd)
      );
    }
    if (showDetailedFinished && detailedFinished) {
      const totalReserve = totalPart ? visualLength(totalPart) + 3 : 0;
      const detailWidth = Number.isFinite(width)
        ? Math.max(1, Math.min(84, width - totalReserve))
        : Number.POSITIVE_INFINITY;
      parts.push(
        renderToolCallDetail(
          detailedFinished,
          detailWidth,
          nowMs,
          false,
          sessionCwd
        )
      );
    }
  }

  // Group the remaining completed calls so a detailed result does not also
  // appear in its aggregate count.
  const recentGroups = reversedFinished.filter(group => !showDetailedFinished || group !== detailedFinished).slice(0, 5);
  for (const group of recentGroups) {
    parts.push(renderToolGroup(group));
  }
  
  return joinToolParts(parts, parts.length > 0 ? totalPart : null, width);
}

/**
 * Render the todos/plan progress line
 * Format: ≡ 3/7 steps | ✓ Task 1 | ◐ Task 2
 */
export function renderTodosLine(
  planProgress: PlanProgress | undefined,
  width: number = Number.POSITIVE_INFINITY,
  showHistory = true
): string | null {
  if (!planProgress) {
    return null;
  }

  const parts: string[] = [];

  // Overall progress (if steps exist)
  if (planProgress.totalSteps > 0) {
    const { completedSteps, totalSteps } = planProgress;
    parts.push(theme.planProgress(`${icons.plan} ${completedSteps}/${totalSteps}`));
  }

  // Wide panes show more of each step instead of a fixed 30/20-char cut;
  // narrow panes fall back to the historical minimums.
  const currentStepCap = Number.isFinite(width)
    ? Math.max(30, Math.min(64, Math.floor(width * 0.4)))
    : 30;
  const completedStepCap = Number.isFinite(width)
    ? Math.max(20, Math.min(40, Math.floor(width * 0.2)))
    : 20;

  // Current step (if in progress)
  const inProgressSteps = planProgress.steps.filter(s => s.status === 'in_progress');
  if (inProgressSteps.length > 0) {
    const current = inProgressSteps[0];
    const stepText = truncate(sanitizeTerminalText(current.step), currentStepCap);
    parts.push(theme.planStepInProgress(stepText));
  }

  // Recent completed steps (last 2)
  const completedSteps = showHistory ? planProgress.steps.filter(s => s.status === 'completed').slice(-2) : [];
  for (const step of completedSteps) {
    const stepText = truncate(sanitizeTerminalText(step.step), completedStepCap);
    parts.push(theme.planStepCompleted(`${icons.check} ${stepText}`));
  }

  if (parts.length === 0) {
    return null;
  }

  return truncateAnsi(parts.join(inlineSeparator()), width);
}

/** Page by physical rows so long steps remain readable in a fixed-height pane. */
export function renderPlanPage(plan: PlanProgress | undefined, page: number, width: number, height: number, panel = false): string[] {
  const rows: string[] = [];
  let focusRow: number | undefined;
  for (const [index, step] of (plan?.steps ?? []).entries()) {
    const current = step.status === 'in_progress';
    if (current) focusRow ??= rows.length;
    const done = step.status === 'completed';
    const marker = current ? getSpinnerFrame() : done ? icons.check : icons.pending;
    const style = current ? colors.bold : done ? theme.planStepCompleted : theme.planStepPending;
    const prefix = `${marker} ${index + 1}. `;
    const indent = visualLength(prefix);
    if (width < indent + 2) {
      rows.push(...wrapOverlayText(prefix + step.step, width).map(style));
      continue;
    }
    const lines = wrapOverlayText(step.step, width - indent);
    for (const [line, content] of lines.entries()) {
      const label = line ? ' '.repeat(indent) : current ? theme.planProgress(prefix) : style(prefix);
      rows.push(label + style(content));
    }
  }
  const context = plan?.totalSteps
    ? text(`${plan.completedSteps}/${plan.totalSteps} done`, `已完成 ${plan.completedSteps}/${plan.totalSteps}`) : undefined;
  if (!rows.length) rows.push(text('No active plan', '暂无计划'));
  return renderPagedRows(text('Plan steps', '计划步骤'), 'P', rows, page, width, height, {
    panel, focusRow, context, shortTitle: text('Plan', '计划'),
  });
}

/**
 * Collect all activity lines (tools + todos)
 */
function formatTokenCount(value: number): string {
  if (value >= 1000000) {
    return `${(value / 1000000).toFixed(1)}M`;
  }
  if (value >= 1000) {
    return `${(value / 1000).toFixed(1)}K`;
  }
  return value.toString();
}

function formatSessionId(sessionId: string): string {
  if (sessionId.length <= 8) {
    return sessionId;
  }
  if (sessionId.length <= 12) {
    return sessionId.slice(0, 8);
  }
  return `${sessionId.slice(0, 8)}…${sessionId.slice(-4)}`;
}

export function renderTokenLine(
  data: HudData,
  width: number = Number.POSITIVE_INFINITY
): string | null {
  const usage = data.tokenUsage?.last_token_usage ?? data.tokenUsage?.total_token_usage;
  // Always show token line if we have any token or context data
  if (!usage && !data.contextUsage) {
    return null;
  }

  const parts: string[] = [];
  const atLeast = data.partialHistory ? icons.atLeast : '';
  // Optional cells are selected after context by value, compact count first.
  // When a larger cell cannot fit, shorter cells can still fill the space. Trimming whole cells beats letting the outer truncation
  // slice through a parenthesised group mid-token.
  let tokensPart: string | null = null;
  let breakdownPart: string | null = null;
  let totalPart: string | null = null;
  const ctx = data.contextUsage ?? buildContextUsage(data.tokenUsage, undefined, undefined);
  const compactPart = ctx?.compactCount && ctx.compactCount > 0
    ? colors.bold(`${icons.refresh}${atLeast}${ctx.compactCount}`)
    : null;
  const tokenSeparator = inlineSeparator();

  // The gauge scales with the pane: a fixed twelve cells alone pushed this row
  // past a 45-column pane, where it is the row that matters most.
  const barWidth = Number.isFinite(width)
    ? Math.max(4, Math.min(12, Math.floor(width / 8)))
    : 12;

  // Protect the numeric capacity and compact count before spending cells on
  // the bar or the equivalent token count. This also works on 24-40 columns.
  const contextCell = (percent: number, remainingTokens: number): string => {
    const percentDisplay = renderRemainingContext(percent);
    const label = colors.dim(text('Ctx: ', '上下文 '));
    const bar = remainingBar(percent, barWidth);
    const candidates = [
      `${label}${bar} ${percentDisplay} ${colors.dim(`(${formatTokenCount(remainingTokens)})`)}`,
      `${label}${bar} ${percentDisplay}`,
      `${label}${remainingBar(percent, 4)} ${percentDisplay}`,
      `${label}${percentDisplay}`,
      percentDisplay,
    ];
    const available = width - (compactPart ? visualLength(compactPart) + visualLength(tokenSeparator) : 0);
    return candidates.find((candidate) => visualLength(candidate) <= available) ?? candidates[candidates.length - 1];
  };

  if (ctx) {
    parts.unshift(contextCell(ctx.percent, Math.max(0, ctx.total - ctx.used)));
  }

  // A compact HUD keeps capacity; full details expose per-call and total spend.
  const showTokenDetails = (!data.focusMode && hudDetailsExpanded()) || parts.length === 0;
  if (usage && showTokenDetails) {
    const cachedInput = usage.cached_input_tokens ?? 0;
    const nonCachedInput = Math.max(0, (usage.input_tokens ?? 0) - cachedInput);

    // A user turn can contain many model requests. last_token_usage is only
    // the latest request, never the aggregate spend of that user turn.
    if (usage.total_tokens != null) {
      tokensPart = colors.dim(data.tokenUsage?.last_token_usage ? text('Last call: ', '上次调用 ') : text('Total: ', '合计 ')) +
        theme.tokenCount(formatTokenCount(usage.total_tokens));
      parts.push(tokensPart);
    }

    const breakdown: string[] = [];
    if (nonCachedInput > 0) {
      breakdown.push(text('in: ', '输入 ') + formatTokenCount(nonCachedInput));
    }
    if (cachedInput > 0) {
      breakdown.push(text('cache: ', '缓存 ') + formatTokenCount(cachedInput));
    }
    if (usage.output_tokens && usage.output_tokens > 0) {
      breakdown.push(text('out: ', '输出 ') + formatTokenCount(usage.output_tokens));
    }
    if (usage.reasoning_output_tokens && usage.reasoning_output_tokens > 0) {
      breakdown.push(text('reason: ', '推理 ') + formatTokenCount(usage.reasoning_output_tokens));
    }

    if (breakdown.length > 0) {
      breakdownPart = colors.dim(`(${breakdown.join(', ')})`);
      parts.push(breakdownPart);
    }
  }

  // Cumulative spend across the whole session. It is already parsed from every
  // token_count event but never reached the screen, so the row could show
  // "7d limit 84%" with no way to see what had been burned to get there.
  const sessionTotal = data.tokenUsage?.total_token_usage?.total_tokens;
  if (
    showTokenDetails && data.tokenUsage?.last_token_usage &&
    sessionTotal !== undefined &&
    sessionTotal > (usage?.total_tokens ?? 0)
  ) {
    totalPart =
      colors.dim(text('Total: ', '合计 ')) +
      theme.tokenCount(`${atLeast}${formatTokenCount(sessionTotal)}`);
    parts.push(totalPart);
  }

  if (compactPart) {
    parts.push(compactPart);
  }

  if (parts.length === 0) {
    return null;
  }

  const optional = [compactPart, totalPart, tokensPart, breakdownPart];
  const selected = parts.filter((part) => !optional.includes(part));
  // Fill by value, reconsidering every cell after a larger one fails to
  // fit. A compact count is short and must survive quota-row compression.
  for (const part of optional) {
    if (!part || (part === breakdownPart && (!hudDetailsExpanded() || !tokensPart || !selected.includes(tokensPart)))) continue;
    const candidate = [...selected, part].join(tokenSeparator);
    if (!Number.isFinite(width) || visualLength(candidate) <= width) selected.push(part);
  }
  const line = selected.length ? selected.join(tokenSeparator) : (tokensPart ?? '');
  // Below roughly 28 columns even the lone context cell overflows; clamp here
  // so this renderer honours its width contract like every other row.
  return truncateAnsi(line, width);
}

export function renderSessionDetailLine(
  data: HudData,
  width: number = Number.POSITIVE_INFINITY,
  options: { dimStaleCells?: boolean } = {}
): string | null {
  // The session id is the only value on this row the user can act on:
  // `codex resume|fork|archive|delete|unarchive` all take the UUID. Abbreviated
  // to `019ff4e2…2ecc` it could be read but neither typed nor copied, so the
  // full id is shown whenever the row has room and the short form is kept only
  // as the narrow-pane fallback.
  const full = buildSessionDetailParts(data, width, false, options);
  if (full !== null) {
    return full;
  }
  return buildSessionDetailParts(data, width, true, options);
}

function buildSessionDetailParts(
  data: HudData,
  width: number,
  abbreviateSessionId: boolean,
  options: { dimStaleCells?: boolean } = {}
): string | null {
  const optionalParts: string[] = [];

  // Always show session info if we have a session
  const session = data.session;
  // While a fresh `/new` prompt stands, Session/CLI/Provider describe the
  // previous session — measured live as `CLI: 0.149.1` under a pane running
  // v0.150.1 — so they recede with the other stale rows. The directory is
  // the pane's own and keeps its color (and its link).
  const staleCell = (part: string): string =>
    options.dimStaleCells === true ? colors.dim(stripAnsi(part)) : part;

  // Show working directory
  const cwd = sanitizeTerminalText(
    session?.cwd || data.project.cwd
  );
  if (cwd) {
    const directoryLabel = text('Dir: ', '目录 ');
    const home = process.env.HOME || '';
    let displayPath = cwd;
    if (home && cwd.startsWith(home)) {
      displayPath = '~' + cwd.slice(home.length);
    }
    if (Number.isFinite(width)) {
      const pathWidth = Math.max(1, width - visualLength(directoryLabel));
      displayPath = truncateStart(displayPath, pathWidth);
    }
    const directoryPart =
      colors.dim(directoryLabel) + osc8Link(theme.value(displayPath), fileUrl(cwd));
    if (
      Number.isFinite(width) &&
      visualLength(directoryPart) >= width
    ) {
      return truncateAnsi(directoryPart, width);
    }
    optionalParts.push(directoryPart);
  }

  // Show session ID if available
  let sessionPart: string | undefined;
  if (session?.id) {
    const id = sanitizeTerminalText(session.id);
    sessionPart = staleCell(
      colors.dim(text('Session: ', '会话 ')) +
        colors.dim(abbreviateSessionId ? formatSessionId(id) : id)
    );
    optionalParts.push(sessionPart);
  }


  // Show CLI version if available
  if (session?.cliVersion) {
    optionalParts.push(staleCell(
      colors.dim('CLI: ') +
      theme.value(sanitizeTerminalText(session.cliVersion))
    ));
  }

  // Show model provider if available
  if (session?.modelProvider) {
    optionalParts.push(staleCell(
      colors.dim(text('Provider: ', '服务商 ')) +
      theme.value(sanitizeTerminalText(session.modelProvider))
    ));
  }

  if (optionalParts.length === 0) {
    return null;
  }

  const separator = inlineSeparator();
  if (!Number.isFinite(width)) {
    return optionalParts.join(separator);
  }

  const selected: string[] = [];
  for (const part of optionalParts) {
    const candidate = [...selected, part].join(separator);
    if (visualLength(candidate) > width) {
      break;
    }
    selected.push(part);
  }
  if (
    !abbreviateSessionId &&
    sessionPart !== undefined &&
    !selected.includes(sessionPart)
  ) {
    // The full id did not fit. Rather than spend the row on the static cells
    // that outlived it, let the caller retry with the abbreviated form.
    return null;
  }
  return truncateAnsi(
    (selected.length > 0 ? selected : [optionalParts[0] ?? '']).join(separator),
    width
  );
}

export function setToolDetailsMode(mode: ToolDetailsMode): void { toolDetailsModeOverride = mode; }
