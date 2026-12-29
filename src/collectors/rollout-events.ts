import { PendingPlans } from './plan-updates.js';
import { PendingQuestions } from './async-questions.js';
import { isDeepStrictEqual } from 'node:util';
import {
  isReplayedStart, isTurnStart, messageTexts, responseTurnId, turnTimestampMs,
} from '../protocol/rollout-record.js';
import {
  type RolloutLine, type ResponseItemPayload, type EventMsgPayload, type PermissionProfilePayload,
  type ToolCall, type ToolActivity, type TokenUsageInfo, type TurnActivity,
} from '../types.js';
import { extractCommandHead } from '../utils/command-head.js';
import { isExecutionTool, runsShellCommand } from '../utils/tool-names.js';
import { sanitizeDisplayText } from '../utils/display-text.js';
import { sanitizeTurnError } from '../utils/privacy.js';
import {
  MAX_TOOL_SUMMARY_LENGTH, MAX_TOOL_TARGET_LENGTH, MAX_WORKDIR_LENGTH, isRecord, stringValue,
  isToolCallPayload, isToolCallOutputPayload, parseToolCompletion,
} from '../protocol/tool-call.js';

type FailureSummary = NonNullable<ToolActivity['recentFailures']>[number];
type TurnTiming = NonNullable<NonNullable<ToolActivity['turn']>['timing']>;

/** Only disjoint spans for this turn survive. Calls can complete in any
 * order; an end-only MCP receipt may also describe an earlier interval. */
export class ToolTimeline {
  private spans: [number, number][];
  endedAtMs?: number;
  partial = false;

  constructor(readonly startedAtMs: number, previous?: ToolTimeline) {
    this.spans = previous?.spans.slice() ?? [];
    this.endedAtMs = previous?.endedAtMs;
    this.partial = previous?.partial ?? false;
  }

  add(start: number, end: number): void {
    if (start < this.startedAtMs || end < start) this.partial = true;
    start = Math.max(start, this.startedAtMs);
    if (start >= end) return;
    let right = this.spans.length;
    while (right && this.spans[right - 1][0] > end) right--;
    let left = right;
    while (left && this.spans[left - 1][1] >= start) {
      const [from, to] = this.spans[--left];
      start = Math.min(start, from);
      end = Math.max(end, to);
    }
    this.spans.splice(left, right - left, [start, end]);
  }

  snapshot(running: Iterable<ToolCall>): TurnTiming {
    let live = Infinity;
    if (this.endedAtMs === undefined) {
      for (const call of running) live = Math.min(live, Math.max(this.startedAtMs, call.timestamp.getTime()));
    }
    const end = this.endedAtMs ?? live;
    let toolMs = 0;
    for (const [from, to] of this.spans) {
      if (from >= end) break;
      toolMs += Math.min(end, to) - from;
    }
    // A whole-second terminal clock may round down into the last measured
    // interval. Keep it bounded by elapsed time and flag the loss of precision.
    const clipped = this.endedAtMs !== undefined && (this.spans.at(-1)?.[1] ?? this.startedAtMs) > end;
    return { startedAtMs: this.startedAtMs, endedAtMs: this.endedAtMs, toolMs, partial: this.partial || clipped,
      ...(Number.isFinite(live) ? { toolStartedAtMs: live } : {}) };
  }
}

export interface ToolLedger {
  turn?: ToolActivity['turn'];
  timeline?: ToolTimeline;
  failures: { id: string; startedAtMs?: number; value: FailureSummary }[];
  /** Only the open turn needs to match a generic output to a delayed MCP
   * verdict. A timestamp without a name represents an interval recovered
   * from skipped history, not yet included in the displayed call totals. */
  receipts?: Map<string, { timestamp: Date; name?: string; failed?: boolean }>;
}

export function rememberFailure(state: ToolLedger, turnId: string | undefined, call: ToolCall, endedAtMs: number): void {
  if (state.turn) state.turn.lastFailure = { ...call, endedAtMs };
  const startedAtMs = state.timeline?.startedAtMs;
  // A generic output and an MCP verdict can refer to one physical call.
  const safeTurnId = turnId && sanitizeDisplayText(turnId, 80);
  const previous = state.failures.findIndex(item => item.id === call.id &&
    item.startedAtMs === startedAtMs && item.value.turnId === safeTurnId);
  if (previous >= 0) state.failures.splice(previous, 1);
  state.failures.unshift({ id: call.id, startedAtMs, value: {
    endedAtMs, turnId: safeTurnId,
    name: sanitizeDisplayText(call.name, 160) ?? 'unknown',
    // Only shell targets are command heads. Other targets can be paths,
    // search queries, patches or user text and must not enter the history.
    summary: runsShellCommand(call.name) ? call.target : undefined,
    exitCode: call.result?.exitCode,
  } });
  if (state.failures.length > 5) state.failures.pop();
}

/** CommandExecution events and their enclosing output may arrive in different reads. */
export interface ExecutionState extends ToolLedger {
  observed?: { servers: Set<string>; skills: Set<string>; ttftMs?: number; hasPlan?: boolean };
  questions: PendingQuestions;
  plans: PendingPlans;
  /** Presence marks a command seen in this call. Keep its first nonzero exit. */
  commandFailures: Map<string, number | undefined>;
  namedSandbox?: { mode: string; profile: PermissionProfilePayload };
}

export function emptyExecutionState(observe = false): ExecutionState {
  return {
    failures: [], commandFailures: new Map(), questions: new PendingQuestions(), plans: new PendingPlans(),
    observed: observe ? { servers: new Set(), skills: new Set() } : undefined,
  };
}

/** A mere mention of SKILL.md in a script or its output isn't a load. */
export function observeSkillRead(skills: Set<string>, command?: string): void {
  if (!command || command.length > 4096) return;
  const name = /^cat\s+(?:--\s+)?(["']?)[\w~./-]*\/([\w.:-]{1,80})\/SKILL\.md\1$/.exec(command.trim())?.[2];
  if (name) skills.add(name);
}

const MAX_TOOL_NAME_COMPONENT_LENGTH = 80;
export const MAX_TOOL_CALL_ID_LENGTH = 512;

/** Keep room for the task after a long path; renderers compact and clip it. */
const MAX_SESSION_TITLE_LENGTH = 240;
/**
 * User-role messages Codex injects around the real prompt: the AGENTS.md
 * wrapper (`# AGENTS.md instructions` / `<INSTRUCTIONS>`), `<environment_context>`,
 * `<user_instructions>`, and skill bodies (`<skill>`), all measured on live
 * rollouts. A prompt starting with a tag is rare enough to accept the miss.
 */
const INJECTED_USER_MESSAGE_PATTERN = /^\s*(?:#\s*AGENTS\.md\b|<[a-z_]+[\s>/])/i;

/**
 * Retain the first substantive prompt. A standalone greeting can occur
 * before the user supplies the task.
 */
export function sessionTitleFromMessage(
  payload: ResponseItemPayload
): string | undefined {
  if (payload.type !== 'message' || payload.role !== 'user') {
    return undefined;
  }
  const text = messageTexts(payload).join(' ').trim();
  if (!text || INJECTED_USER_MESSAGE_PATTERN.test(text) ||
      /^(?:你好(?:呀|啊|吗)?|您好|嗨|哈[啰喽]|hi|hello|hey)[\s!！。.,，~～?？]*$/iu.test(text)) {
    return undefined;
  }
  return sanitizeDisplayText(text, MAX_SESSION_TITLE_LENGTH);
}

/** Codex repeats the detailed profile in settings after naming the sandbox in turn_context. */
export function readSandboxMode(
  state: ExecutionState,
  mode: string | undefined,
  profile: PermissionProfilePayload | undefined
): string | undefined {
  if (mode) {
    state.namedSandbox = profile?.type === 'managed' && isRecord(profile.file_system) &&
      typeof profile.network === 'string' && (mode === 'read-only' || mode === 'workspace-write')
      ? { mode, profile } : undefined;
    return mode;
  }
  const type = stringValue(profile?.type);
  if (!type) return undefined;
  if (state.namedSandbox && isDeepStrictEqual(profile, state.namedSandbox.profile)) return state.namedSandbox.mode;
  state.namedSandbox = undefined;
  return type === 'disabled' ? 'danger-full-access' : type;
}

/**
 * `CommandExecution.cwd` is a `file://` URL; every other path the HUD handles
 * is a plain filesystem path, so it is normalized on the way in.
 */
function decodeFileUrlPath(value: string): string | undefined {
  try {
    return decodeURIComponent(value.slice('file://'.length)) || undefined;
  } catch {
    return undefined;
  }
}


export function incrementCounter(
  counters: Record<string, number>,
  key: string
): void {
  counters[key] = (counters[key] ?? 0) + 1;
}

export function mergeCounters(
  target: Record<string, number>,
  previous: Record<string, number>
): void {
  for (const [key, count] of Object.entries(previous)) {
    target[key] = (target[key] ?? 0) + count;
  }
}

export function transitionTurn(
  previous: TurnActivity | null,
  phase: TurnActivity['phase'],
  timestamp: Date,
  options: {
    turnId?: string;
    starting?: boolean;
    durationMs?: number;
    timeToFirstTokenMs?: number;
    error?: TurnActivity['lastTurnError'];
  } = {}
): TurnActivity {
  const sameTurn = options.starting
    ? !!options.turnId && previous?.turnId === options.turnId && acceptsProgress(previous, options.turnId)
    : !options.turnId || !previous?.turnId || options.turnId === previous.turnId;
  const samePhase = previous?.phase === phase && sameTurn;
  const prior = sameTurn ? previous : null;
  const startedAtMs = prior?.turnStartedAtMs ?? (options.starting ? timestamp.getTime() : undefined);
  const ended = phase === 'idle' || phase === 'failed';
  const lastTurnError =
    phase === 'failed'
      ? options.error
      : phase === 'idle'
        ? undefined
        : prior?.lastTurnError;

  return {
    phase,
    turnId: options.starting ? options.turnId : options.turnId ?? prior?.turnId,
    turnStartedAtMs: startedAtMs,
    since: samePhase ? previous.since : timestamp,
    lastActivityAt: timestamp,
    lastTurnDurationMs:
      options.durationMs ?? (ended && startedAtMs !== undefined
        ? Math.max(0, timestamp.getTime() - startedAtMs) : prior?.lastTurnDurationMs),
    lastTimeToFirstTokenMs:
      options.timeToFirstTokenMs ?? prior?.lastTimeToFirstTokenMs,
    ...(lastTurnError ? { lastTurnError } : {}),
  };
}

/**
 * Codex's verdict on a turn that ended badly: `task_complete.error` carries
 * a stable `codex_error_info` code (`usage_limit_exceeded`,
 * `server_overloaded`, `other`) and the message the TUI showed. Measured on
 * this machine: 10 of 1484 turns, every one of them a moment the user most
 * needs to be told about, and every one previously rendered as a completion.
 */
export function parseTurnError(raw: unknown): TurnActivity['lastTurnError'] {
  // The verdict is independent of the error's display format. A provider
  // adding a new error shape must never generate a completion notification.
  if (raw == null) return undefined;
  if (!isRecord(raw)) return { code: 'unknown' };
  return sanitizeTurnError(raw.codex_error_info, raw.message);
}

export function matchesActiveTurn(
  previous: TurnActivity | null,
  eventTurnId: string | undefined,
  allowMissingEventId: boolean
): boolean {
  if (!previous?.turnId) {
    return true;
  }
  if (!eventTurnId) {
    return allowMissingEventId;
  }
  return eventTurnId === previous.turnId;
}

/** Untagged messages are still emitted by older clients without turn starts. */
export function acceptsProgress(turn: TurnActivity | null, turnId: string | undefined): boolean {
  if (!turnId || !turn?.turnId) return true;
  return turnId === turn.turnId && turn.phase !== 'idle' && turn.phase !== 'failed' && turn.phase !== 'aborted';
}

/** Ignore delayed progress before changing clocks, tools, or the visible turn. */
export function isStaleProgress(record: RolloutLine, turn: TurnActivity | null): boolean {
  if (record.type === 'response_item') {
    const item = record.payload as ResponseItemPayload;
    return (isToolCallPayload(item) || isToolCallOutputPayload(item) ||
      (item.type === 'message' && item.role === 'assistant')) &&
      !acceptsProgress(turn, responseTurnId(item));
  }
  if (record.type !== 'event_msg') return false;
  const event = record.payload as EventMsgPayload;
  switch (event.type) {
    case 'task_complete':
      return !matchesActiveTurn(turn, event.turn_id, false);
    case 'turn_aborted':
      // A delayed untagged cancellation has no authority over a final
      // verdict. Legacy logs may also omit the opening turn ID.
      return !matchesActiveTurn(turn, event.turn_id, true) || (!event.turn_id &&
        (turn?.phase === 'idle' || turn?.phase === 'failed' || turn?.phase === 'aborted'));
    case 'plan_update':
    case 'item_completed':
    case 'agent_reasoning':
    case 'agent_message':
    case 'mcp_tool_call_begin':
    case 'mcp_tool_call_end':
      return !acceptsProgress(turn, event.turn_id);
    default:
      if (!isTurnStart(event.type) || !turn) return false;
      return isReplayedStart(event.turn_id, turnTimestampMs(event.started_at) ?? Date.parse(record.timestamp), {
        turnId: turn.turnId,
        startedAtMs: turn.turnStartedAtMs,
        endedAtMs: acceptsProgress(turn, turn.turnId) ? undefined : turn.lastActivityAt.getTime(),
      });
  }
}

export function getMcpToolName(payload: EventMsgPayload): string | undefined {
  const rawServer = stringValue(payload.invocation?.server);
  const rawTool = stringValue(payload.invocation?.tool);
  if (!rawServer || !rawTool) {
    return undefined;
  }

  const server = sanitizeDisplayText(rawServer, MAX_TOOL_NAME_COMPONENT_LENGTH);
  const tool = sanitizeDisplayText(rawTool, MAX_TOOL_NAME_COMPONENT_LENGTH);
  return server && tool ? `${server}/${tool}` : undefined;
}

export function getMcpCallId(payload: EventMsgPayload): string | undefined {
  const callId = stringValue(payload.call_id);
  return callId && callId.length <= MAX_TOOL_CALL_ID_LENGTH
    ? callId
    : undefined;
}

export function getMcpToolStatus(payload: EventMsgPayload): 'completed' | 'error' {
  const result = payload.result;
  if (!isRecord(result)) {
    return 'completed';
  }

  return (
    Object.hasOwn(result, 'Err') ||
    Object.hasOwn(result, 'error') ||
    result.isError === true || result.is_error === true ||
    (isRecord(result.Ok) && (result.Ok.isError === true || result.Ok.is_error === true))
  )
    ? 'error'
    : 'completed';
}

export function getMcpDurationMs(payload: EventMsgPayload): number | undefined {
  const seconds = payload.duration?.secs;
  const nanos = payload.duration?.nanos;
  if (seconds === undefined && nanos === undefined) {
    return undefined;
  }
  if (
    (seconds !== undefined &&
      (!Number.isSafeInteger(seconds) || seconds < 0)) ||
    (nanos !== undefined &&
      (!Number.isInteger(nanos) || nanos < 0 || nanos >= 1_000_000_000))
  ) {
    return undefined;
  }

  const durationMs = (seconds ?? 0) * 1000 + (nanos ?? 0) / 1_000_000;
  return Number.isFinite(durationMs) ? durationMs : undefined;
}

export function tokenUsageUpdate(payload: EventMsgPayload, turnId: string | undefined): TokenUsageInfo | undefined {
  if (payload.type === 'token_count') {
    // A late reading can still carry fresh account quota. Ignore only the
    // mismatched context counters, not the entire event or final turn totals.
    if (turnId && payload.turn_id && payload.turn_id !== turnId) return;
    return payload.info ?? undefined;
  }
  if (isTurnStart(payload.type) && payload.model_context_window) {
    return { model_context_window: payload.model_context_window };
  }
}

/** Context capacity and the last/total usage counters can be reported independently. */
export function mergeTokenUsage(previous: TokenUsageInfo | null, update: TokenUsageInfo | null | undefined): TokenUsageInfo | null {
  if (!update) return previous;
  const merged = { ...previous };
  if (update.last_token_usage != null) merged.last_token_usage = update.last_token_usage;
  if (update.total_token_usage != null) merged.total_token_usage = update.total_token_usage;
  if (update.model_context_window != null) merged.model_context_window = update.model_context_window;
  return merged;
}

export interface CommandEvidence {
  exitCode?: number;
  command?: string;
  cwd?: string;
}

export function commandEvidence(item: Record<string, unknown>): CommandEvidence {
  const parsedCommands = Array.isArray(item.parsed_cmd) ? item.parsed_cmd : [];
  const [program, flags, script] = Array.isArray(item.command) ? item.command : [];
  // Only a shell's -c argument contains executable source. An arbitrary
  // trailing argument could be a path, a URL or a credential.
  const shellScript = typeof program === 'string' && /(?:^|\/)(?:bash|sh|dash|zsh|fish|ksh)$/.test(program) &&
    typeof flags === 'string' && /^-[A-Za-z]*c[A-Za-z]*$/.test(flags) ? stringValue(script) : undefined;
  return {
    exitCode: typeof item.exit_code === 'number' && Number.isSafeInteger(item.exit_code) ? item.exit_code : undefined,
    command: shellScript ?? stringValue(parsedCommands.find(isRecord)?.cmd) ?? stringValue(item.command),
    cwd: stringValue(item.cwd),
  };
}

export function recordCommandExecution(commandFailures: ExecutionState['commandFailures'], item: CommandEvidence, call: ToolCall): void {
  const exitCode = item.exitCode;
  if (commandFailures.get(call.id) !== undefined) return;
  const sawCommand = commandFailures.has(call.id);
  const firstFailure = exitCode !== undefined && exitCode !== 0;
  commandFailures.set(call.id, firstFailure ? exitCode : undefined);
  // A wait may observe the failure of a command without itself running it.
  if (!runsShellCommand(call.name)) {
    return;
  }

  const rawCommand = item.command;
  // A script may run several commands. Its first failure is more useful
  // than the first successful command or the wrapper's invocation count.
  if (firstFailure && sawCommand) {
    // Do not attribute the new exit code to a preceding successful command
    // if this command has no reliable text or working directory.
    call.target = call.summary = call.workdir = undefined;
  }
  if (rawCommand && (firstFailure || !call.summary)) {
    call.summary = sanitizeDisplayText(rawCommand, MAX_TOOL_SUMMARY_LENGTH);
  }
  if (rawCommand && (firstFailure || !call.target)) {
    const head = extractCommandHead(rawCommand);
    call.target = head ? sanitizeDisplayText(head, MAX_TOOL_TARGET_LENGTH) : undefined;
  }
  if (firstFailure || !call.workdir) {
    // `cwd` arrives as a file URL.
    const cwd = item.cwd;
    const decoded = cwd?.startsWith('file://')
      ? decodeFileUrlPath(cwd)
      : cwd;
    if (decoded) {
      call.workdir = sanitizeDisplayText(decoded, MAX_WORKDIR_LENGTH);
    }
  }
}

export function canObserveCommand(name: string): boolean {
  return isExecutionTool(name) || name.toLowerCase() === 'wait';
}

export function resolveActiveCall<T>(
  calls: ReadonlyMap<string, T>, recent: readonly { id: string }[],
  callId: unknown, itemId: unknown, matches: (call: T) => boolean
): T | undefined {
  // An explicit call_id never belongs to a sibling. The unified item's own
  // id, in contrast, is often an unrelated exec-UUID.
  if (callId != null || (typeof itemId === 'string' && calls.has(itemId))) {
    const id = callId ?? itemId;
    const call = typeof id === 'string' ? calls.get(id) : undefined;
    return call && matches(call) ? call : undefined;
  }
  if (itemId && recent.some(call => call.id === itemId)) return;
  let match: T | undefined;
  for (const call of calls.values()) {
    if (!matches(call)) continue;
    if (match) return;
    match = call;
  }
  return match;
}

export function closeToolCall(call: ToolCall, endedAtMs: number, completion: ReturnType<typeof parseToolCompletion>,
    exitCode: number | undefined): void {
  call.status = completion.failed || exitCode !== undefined ? 'error' : 'completed';
  call.duration = Math.max(0, endedAtMs - call.timestamp.getTime());
  call.result = exitCode === undefined ? completion.result : { ...completion.result, kind: 'exited', exitCode };
}
