import {
  theme, colors, inlineSeparator, icons, getSpinnerFrame, sanitizeTerminalText, truncate, truncateStart,
  truncateAnsi, visualLength,
} from '../colors.js';
import { type ToolCall } from '../../types.js';
import { isExecutionTool } from '../../utils/tool-names.js';
import { extractCommandHead } from '../../utils/command-head.js';
import { text } from '../locale.js';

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

export function toolCallHasDetail(call: ToolCall): boolean {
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

export function renderToolCallDetail(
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

/** Share a group only when the visible operation and outcome agree. */
export function groupToolCalls(calls: ToolCall[]): ToolCallGroup[] {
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

export function renderToolGroup(group: ToolCallGroup): string {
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

export function joinToolParts(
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

export function setToolDetailsMode(mode: ToolDetailsMode): void { toolDetailsModeOverride = mode; }
