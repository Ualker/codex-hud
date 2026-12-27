import { PendingPlans, createPlanProgress, parsePlanSteps, planRequest, type PlanEvent } from './plan-updates.js';
import { PendingQuestions, questionEvent, type QuestionEvent } from './async-questions.js';
import { reconcilePendingQuestions } from './fleet-question-closures.js';
/**
 * Rollout file parser for extracting tool activity and plan updates
 * Parses ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl files
 */

import * as fs from 'fs';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  KNOWN_TOP_LEVEL_TYPES, KNOWN_RESPONSE_TYPES, KNOWN_EVENT_TYPES,
  isReplayedEnd, isReplayedStart, isTurnStart, messageTexts, normalizeRolloutRecord, parseRfc3339Ms, responseTurnId,
  turnTimestampMs, type TurnClock,
} from '../protocol/rollout-record.js';
import { readApprovalPolicy } from '../protocol/approval-policy.js';
import { readFileVersion, fileWasReplaced, sameFileVersion, type FileVersion } from '../utils/file-version.js';
import type {
  RolloutLine,
  ResponseItemPayload,
  EventMsgPayload,
  SessionMetaPayload,
  TurnContextPayload,
  PermissionProfilePayload,
  ToolCall,
  ToolActivity,
  PlanProgress,
  ProtocolHealth,
  RateLimitSnapshot,
  SessionInfo,
  TokenUsageInfo,
  TurnActivity,
} from '../types.js';
import { MAX_JSONL_RECORD_BYTES, readCompleteJsonl } from '../utils/jsonl-tail.js';
import { openRegularFile } from '../utils/regular-file.js';
import { extractCommandHead } from '../utils/command-head.js';
import { isExecutionTool, runsShellCommand } from '../utils/tool-names.js';
import { sanitizeDisplayText } from '../utils/display-text.js';
import { sanitizeTurnError } from '../utils/privacy.js';
import {
  MAX_TOOL_SUMMARY_LENGTH, MAX_TOOL_TARGET_LENGTH, MAX_WORKDIR_LENGTH,
  type ToolDisplayDetails, isRecord, stringValue,
  analyzeToolCall, isToolCallPayload, isToolCallOutputPayload, parseToolCompletion,
} from '../protocol/tool-call.js';
export { normalizeCustomToolName } from '../protocol/tool-call.js';
import { retainRateLimitWindows } from './rate-limit-windows.js';

/**
 * Result of parsing a rollout file
 */
export interface RolloutParseResult {
  /** Optional native footer counters. Only observed activity, never installed inventory. */
  observed?: { mcps?: number; skills?: number; ttftMs?: number; hasPlan?: boolean };
  pendingQuestionCount: number;
  session: SessionInfo | null;
  toolActivity: ToolActivity;
  planProgress: PlanProgress | null;
  tokenUsage: TokenUsageInfo | null;
  rateLimits: RateLimitSnapshot | null;
  /**
   * When this session last observed the account's rate limits. Rate limits are
   * account state, so a snapshot from another session can be newer than this
   * one; comparing the two requires knowing when each was written.
   */
  rateLimitsAt: Date | null;
  turnActivity: TurnActivity | null;
  protocolHealth: ProtocolHealth;
  // Compact tracking. Codex writes each compaction BOTH as a top-level
  // `compacted` record and a `context_compacted` event (verified 1:1 across
  // 38 real rollouts), so the displayed count is the max of the two totals —
  // never their sum — which also stays correct for versions that write only
  // one of the record kinds.
  compactCount: number;
  compactTopLevelCount: number;
  compactEventCount: number;
  lastCompactTime: Date | null;
  // Activity timestamps
  lastToolActivityTime: Date | null;
  lastAssistantMessageTime: Date | null;
  lastEventTime: Date | null;
  /**
   * The first pass skipped the middle of a large rollout, so cumulative
   * counters (tool totals, compactions) are lower bounds. Sticky: once set it
   * survives every later incremental parse.
   */
  partialHistory: boolean;
  /** Bytes after the committed cursor; large backlogs are replayed in bounded passes. */
  pendingBytes?: number;
  hasMore?: boolean;
  /**
   * No runtime-state record can have been missed: the bounded first read
   * scans the skipped middle for state markers, so with zero malformed lines
   * and no forced truncation, "not found" means "not in the file". Lets a
   * bounded session stop hedging runtime facts (Fast/sandbox/model) that a
   * later turn may never arrive to confirm. False once any line failed to
   * parse — that line could have been the state record.
   */
  runtimeStateComplete: boolean;
}

export interface RolloutParseOutput {
  result: RolloutParseResult;
  newOffset: number;
  runningCalls: Map<string, ToolCall>;
  wasTruncated: boolean;
  executionState: ExecutionState;
}

type FailureSummary = NonNullable<ToolActivity['recentFailures']>[number];
type TurnTiming = NonNullable<NonNullable<ToolActivity['turn']>['timing']>;

/** Only disjoint spans for this turn survive. Calls can complete in any
 * order; an end-only MCP receipt may also describe an earlier interval. */
class ToolTimeline {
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

interface ToolLedger {
  turn?: ToolActivity['turn'];
  timeline?: ToolTimeline;
  failures: { id: string; startedAtMs?: number; value: FailureSummary }[];
}

function rememberFailure(state: ToolLedger, turnId: string | undefined, call: ToolCall, endedAtMs: number): void {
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
interface ExecutionState extends ToolLedger {
  observed?: { servers: Set<string>; skills: Set<string>; ttftMs?: number; hasPlan?: boolean };
  questions: PendingQuestions;
  plans: PendingPlans;
  /** Presence marks a command seen in this call. Keep its first nonzero exit. */
  commandFailures: Map<string, number | undefined>;
  namedSandbox?: { mode: string; profile: PermissionProfilePayload };
}

function emptyExecutionState(observe = false): ExecutionState {
  return {
    failures: [], commandFailures: new Map(), questions: new PendingQuestions(), plans: new PendingPlans(),
    observed: observe ? { servers: new Set(), skills: new Set() } : undefined,
  };
}

/** A mere mention of SKILL.md in a script or its output isn't a load. */
function observeSkillRead(skills: Set<string>, command?: string): void {
  if (!command || command.length > 4096) return;
  const name = /^cat\s+(?:--\s+)?(["']?)[\w~./-]*\/([\w.:-]{1,80})\/SKILL\.md\1$/.exec(command.trim())?.[2];
  if (name) skills.add(name);
}

export function computeNextOffset(
  startOffset: number,
  bytesRead: number,
  latestSize: number
): number {
  return Math.min(latestSize, startOffset + bytesRead);
}

const MAX_TOOL_NAME_COMPONENT_LENGTH = 80;
const MAX_TOOL_CALL_ID_LENGTH = 512;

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
function sessionTitleFromMessage(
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
function readSandboxMode(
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


function incrementCounter(
  counters: Record<string, number>,
  key: string
): void {
  counters[key] = (counters[key] ?? 0) + 1;
}

function mergeCounters(
  target: Record<string, number>,
  previous: Record<string, number>
): void {
  for (const [key, count] of Object.entries(previous)) {
    target[key] = (target[key] ?? 0) + count;
  }
}

function transitionTurn(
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
function parseTurnError(raw: unknown): TurnActivity['lastTurnError'] {
  // The verdict is independent of the error's display format. A provider
  // adding a new error shape must never generate a completion notification.
  if (raw == null) return undefined;
  if (!isRecord(raw)) return { code: 'unknown' };
  return sanitizeTurnError(raw.codex_error_info, raw.message);
}

function matchesActiveTurn(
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
function acceptsProgress(turn: TurnActivity | null, turnId: string | undefined): boolean {
  if (!turnId || !turn?.turnId) return true;
  return turnId === turn.turnId && turn.phase !== 'idle' && turn.phase !== 'failed' && turn.phase !== 'aborted';
}

/** Ignore delayed progress before changing clocks, tools, or the visible turn. */
function isStaleProgress(record: RolloutLine, turn: TurnActivity | null): boolean {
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
      return !matchesActiveTurn(turn, event.turn_id, true);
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

function getMcpToolName(payload: EventMsgPayload): string | undefined {
  const rawServer = stringValue(payload.invocation?.server);
  const rawTool = stringValue(payload.invocation?.tool);
  if (!rawServer || !rawTool) {
    return undefined;
  }

  const server = sanitizeDisplayText(rawServer, MAX_TOOL_NAME_COMPONENT_LENGTH);
  const tool = sanitizeDisplayText(rawTool, MAX_TOOL_NAME_COMPONENT_LENGTH);
  return server && tool ? `${server}/${tool}` : undefined;
}

function getMcpCallId(payload: EventMsgPayload): string | undefined {
  const callId = stringValue(payload.call_id);
  return callId && callId.length <= MAX_TOOL_CALL_ID_LENGTH
    ? callId
    : undefined;
}

function getMcpToolStatus(payload: EventMsgPayload): 'completed' | 'error' {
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

function getMcpDurationMs(payload: EventMsgPayload): number | undefined {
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

/**
 * Enough to cover the first line (`session_meta`) with room to spare.
 */
const INITIAL_HEAD_BYTES = 64 * 1024;
/**
 * How much of a large rollout's end is fully replayed on the first pass.
 * A long-running tool can start before this window and still need approval.
 */
const INITIAL_TAIL_BYTES = 2 * 1024 * 1024;
// Match quoted values so valid spaces or tabs around a JSON colon do not
// change the reconstructed state. The parsed envelope decides the actual kind.
const HISTORY_STATE_MARKERS = [
  '"session_meta"', '"turn_context"', '"compacted"', '"plan_update"',
  '"context_compacted"', '"thread_settings_applied"', '"configuration_update"',
  '"user"', '"user_message"', '"update_plan"', 'tools.update_plan',
  'request_user_input_async', 'send_user_message_question_reply', '"accepted',
  '"turn_started"', '"task_started"', '"turn_aborted"', '"task_complete"',
].map((marker) => Buffer.from(marker));
const HISTORY_WITH_TOKENS = [...HISTORY_STATE_MARKERS, Buffer.from('"token_count"'), Buffer.from('"rate_limit"')];
const HISTORY_WAIT = Buffer.from('"wait"');
const HISTORY_COMMAND = Buffer.from('"CommandExecution"');
const HISTORY_MCP_END = Buffer.from('"mcp_tool_call_end"');
const HISTORY_REQUESTS = ['"function_call"', '"custom_tool_call"', '"tool_search_call"', '"mcp_tool_call_begin"']
  .map(marker => Buffer.from(marker));
const HISTORY_OUTPUTS = ['"function_call_output"', '"custom_tool_call_output"', '"tool_search_output"', '"mcp_tool_call_end"']
  .map(marker => Buffer.from(marker));
const PLAN_ID_PROBE_BYTES = 32;

// Historical tool calls can update questions or plans without creating orphaned running tools.
const historyQuestion = Symbol('question');
const historyPlan = Symbol('plan');
const historyCommand = Symbol('command');
const historyTools = Symbol('tools');
type BatchRecord = RolloutLine | { [historyQuestion]: QuestionEvent }
  | { [historyCommand]: CommandEvidence; id: string }
  | { [historyTools]: ToolLedger }
  | { [historyPlan]: PlanEvent; turnId?: string; timestamp: string };

interface RolloutBatch {
  pendingBytes?: number;
  hasMore?: boolean;
  records: BatchRecord[];
  /** Recovered state before the fully replayed tail. Tool counts are partial. */
  historyRecords?: number;
  nextOffset: number;
  truncated: boolean;
  malformedLines: number;
  partialHistory: boolean;
}

function tokenUsageUpdate(payload: EventMsgPayload): TokenUsageInfo | undefined {
  if (payload.type === 'token_count') return payload.info ?? undefined;
  if (isTurnStart(payload.type) && payload.model_context_window) {
    return { model_context_window: payload.model_context_window };
  }
}

/** Context capacity and the last/total usage counters can be reported independently. */
function mergeTokenUsage(previous: TokenUsageInfo | null, update: TokenUsageInfo | null | undefined): TokenUsageInfo | null {
  if (!update) return previous;
  const merged = { ...previous };
  if (update.last_token_usage != null) merged.last_token_usage = update.last_token_usage;
  if (update.total_token_usage != null) merged.total_token_usage = update.total_token_usage;
  if (update.model_context_window != null) merged.model_context_window = update.model_context_window;
  return merged;
}

interface CommandEvidence {
  exitCode?: number;
  command?: string;
  cwd?: string;
}

function commandEvidence(item: Record<string, unknown>): CommandEvidence {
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

function recordCommandExecution(commandFailures: ExecutionState['commandFailures'], item: CommandEvidence, call: ToolCall): void {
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

function canObserveCommand(name: string): boolean {
  return isExecutionTool(name) || name.toLowerCase() === 'wait';
}

function resolveActiveCall<T>(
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

interface HistoricalCall {
  id: string;
  request: RolloutLine;
  first?: CommandEvidence;
  failure?: CommandEvidence;
  stateOnly?: boolean;
}

interface HistoricalReadings extends ToolLedger {
  planCalls: Map<string, Buffer>;
  planCells: Set<string>;
  lastTurn?: TurnClock;
  maxRecentCalls: number;
  openTurn?: { id?: string; calls: Map<string, HistoricalCall>; recent: { id: string }[] };
  usage?: { info: TokenUsageInfo | null; timestamp: string };
  quota?: { limits: RateLimitSnapshot | null; timestamp: string };
}

function closeToolCall(call: ToolCall, endedAtMs: number, completion: ReturnType<typeof parseToolCompletion>,
    exitCode: number | undefined): void {
  call.status = completion.failed || exitCode !== undefined ? 'error' : 'completed';
  call.duration = Math.max(0, endedAtMs - call.timestamp.getTime());
  call.result = exitCode === undefined ? completion.result : { ...completion.result, kind: 'exited', exitCode };
}

/** Keep bounded failure summaries and time intervals, not completed calls
 * or output bodies. Only failures need their request arguments decoded. */
function closeHistoricalCall(readings: HistoricalReadings, id: string, record: RolloutLine): void {
  const turn = readings.openTurn!;
  const request = turn.calls.get(id);
  turn.calls.delete(id);
  const item = record.type === 'response_item' ? record.payload as ResponseItemPayload : undefined;
  const event = record.type === 'event_msg' ? record.payload as EventMsgPayload : undefined;
  const mcp = event?.type === 'mcp_tool_call_end' ? event : undefined;
  const terminal = !!event && !mcp;
  if (!request && !mcp) return;
  const enriched = mcp && !request && turn.recent.some(call => call.id === id);
  const end = turnTimestampMs(event?.completed_at) ?? Date.parse(record.timestamp);
  const duration = mcp && getMcpDurationMs(mcp);
  const start = request ? Date.parse(request.request.timestamp) : end - (duration ?? 0);
  if (readings.timeline && !enriched) {
    if (terminal || (!request && duration === undefined)) readings.timeline.partial = true;
    else readings.timeline.add(start, end);
  }
  const raw = request?.request.type === 'response_item'
    ? request.request.payload as ResponseItemPayload : undefined;
  const name = mcp ? getMcpToolName(mcp)
    : raw?.name ?? (request && getMcpToolName(request.request.payload as EventMsgPayload)) ?? 'unknown';
  if (!name) return;
  const completion = item ? parseToolCompletion(name, item.output, item.status)
    : { failed: !!mcp && getMcpToolStatus(mcp) === 'error' };
  if (!completion.failed && !request?.failure && !request?.first?.exitCode) return;
  const tool = raw && !mcp ? analyzeToolCall(raw) : undefined;
  const call: ToolCall = {
    id, name: tool?.name ?? name, timestamp: new Date(start), status: 'running',
    target: tool?.details.target, summary: tool?.details.summary, workdir: tool?.details.workdir,
  };
  const commands = new Map<string, number | undefined>();
  if (canObserveCommand(call.name)) {
    if (request?.first) recordCommandExecution(commands, request.first, call);
    if (request?.failure) recordCommandExecution(commands, request.failure, call);
  }
  const result = item && call.name !== name ? parseToolCompletion(call.name, item.output, item.status) : completion;
  closeToolCall(call, end, result, commands.get(id));
  if (call.status === 'error') rememberFailure(readings, turn.id, call, end);
}

function trackHistoricalCall(record: RolloutLine, readings: HistoricalReadings, stateOnly = false): void {
  const turn = readings.openTurn;
  if (record.type === 'event_msg') {
    const event = record.payload as EventMsgPayload;
    if (isTurnStart(event.type)) {
      const id = event.turn_id;
      if (!turn || !id || id !== turn.id) {
        readings.openTurn = { id, calls: new Map(), recent: [] };
        readings.turn = { calls: 0, partial: true };
        readings.timeline = new ToolTimeline(turnTimestampMs(event.started_at) ?? Date.parse(record.timestamp));
      }
      return;
    }
    if (!turn || (event.turn_id && turn.id && event.turn_id !== turn.id)) return;
    if (event.type === 'item_completed' && turn.calls.size) {
      const item = (event as { item?: unknown }).item;
      if (!isRecord(item) || item.type !== 'CommandExecution') return;
      const call = resolveActiveCall(turn.calls, turn.recent, item.call_id ?? event.call_id, item.id, candidate => {
        if (candidate.request.type !== 'response_item') return false;
        // Single candidates are checked again at replay. Only parallel
        // requests need an early decode to disambiguate their tool names.
        return turn.calls.size === 1 || canObserveCommand(analyzeToolCall(candidate.request.payload as ResponseItemPayload).name);
      });
      if (!call || call.first?.exitCode || call.failure) return;
      const evidence = commandEvidence(item);
      if (!call.first) call.first = evidence;
      else if (evidence.exitCode) call.failure = evidence;
      else {
        call.first.command ??= evidence.command;
        call.first.cwd ??= evidence.cwd;
      }
    } else if (event.type === 'turn_aborted' || (event.type === 'task_complete' && (event.turn_id || !turn.id))) {
      for (const id of turn.calls.keys()) closeHistoricalCall(readings, id, record);
      if (readings.timeline) readings.timeline.endedAtMs = turnTimestampMs(event.completed_at) ?? Date.parse(record.timestamp);
      readings.openTurn = undefined;
    } else if (event.type === 'mcp_tool_call_end' && event.call_id && getMcpToolName(event)) {
      closeHistoricalCall(readings, event.call_id, record);
    } else if (event.type === 'mcp_tool_call_begin' && event.call_id && getMcpToolName(event) && !turn.calls.has(event.call_id)) {
      turn.calls.set(event.call_id, { id: event.call_id, request: record });
    }
    return;
  }
  if (!turn || record.type !== 'response_item') return;
  const item = record.payload as ResponseItemPayload;
  const turnId = responseTurnId(item);
  if (turnId && turn.id && turnId !== turn.id) return;
  const id = item.call_id ?? item.id;
  if (!id) return;
  if (isToolCallOutputPayload(item)) closeHistoricalCall(readings, id, record);
  else if (isToolCallPayload(item) && !turn.calls.has(id)) {
    turn.calls.set(id, { id, request: record, stateOnly });
    turn.recent.push({ id });
    if (turn.recent.length > readings.maxRecentCalls) turn.recent.shift();
  }
}

/** Never retain instructions or other transcript text from historical settings. */
function historicalSettings(settings: TurnContextPayload): TurnContextPayload {
  const nested = settings.collaboration_mode?.settings;
  return {
    model: settings.model,
    reasoning_effort: settings.reasoning_effort,
    approval_policy: settings.approval_policy,
    sandbox_policy: settings.sandbox_policy && { type: settings.sandbox_policy.type },
    permission_profile: settings.permission_profile,
    collaboration_mode: nested && { settings: { model: nested.model, reasoning_effort: nested.reasoning_effort } },
  };
}

/**
 * Convert a skipped-history record into state that is safe to replay.
 *
 * Retain plan and question state separately from ordinary in-flight calls.
 * The main reducer still owns the decision to publish each plan update.
 */
function recoverHistoryStateRecord(record: RolloutLine, history: BatchRecord[], readings: HistoricalReadings): RolloutLine | undefined {
  if (!normalizeRolloutRecord(record)) throw new Error('Invalid rollout record shape.');
  if (record.type === 'session_meta') {
    // Large instruction blocks and tool definitions have no bearing on identity.
    const meta = record.payload as SessionMetaPayload;
    return { ...record, payload: {
      id: meta.id, timestamp: meta.timestamp, cwd: meta.cwd,
      originator: meta.originator, cli_version: meta.cli_version, model_provider: meta.model_provider,
      source: meta.source, forked_from_id: meta.forked_from_id, parent_thread_id: meta.parent_thread_id,
      agent_path: meta.agent_path, git: meta.git,
    } };
  }
  if (record.type === 'compacted') return { ...record, payload: {} };
  if (record.type === 'turn_context') {
    const context = record.payload as TurnContextPayload;
    return { ...record, payload: { ...historicalSettings(context), cwd: context.cwd, effort: context.effort } };
  }

  if (record.type === 'event_msg') {
    const payload = record.payload as EventMsgPayload;
    if (isTurnStart(payload.type)) {
      const startedAtMs = turnTimestampMs(payload.started_at) ?? Date.parse(record.timestamp);
      if (isReplayedStart(payload.turn_id, startedAtMs, readings.lastTurn)) return;
      if (!readings.lastTurn || readings.lastTurn.turnId !== payload.turn_id || readings.lastTurn.endedAtMs != null) {
        readings.lastTurn = { turnId: payload.turn_id, startedAtMs };
      }
    } else if (readings.lastTurn && (payload.type === 'task_complete' || payload.type === 'turn_aborted') &&
      (payload.turn_id === readings.lastTurn.turnId || (payload.type === 'turn_aborted' && !payload.turn_id))) {
      if (isReplayedEnd(readings.lastTurn.startedAtMs, payload.completed_at, Date.parse(record.timestamp))) return;
      readings.lastTurn.endedAtMs = turnTimestampMs(payload.completed_at) ?? Date.parse(record.timestamp);
    }
    trackHistoricalCall(record, readings);
    const update = readings.usage && tokenUsageUpdate(payload);
    if (readings.usage && update) {
      readings.usage.info = mergeTokenUsage(readings.usage.info, update);
      readings.usage.timestamp = record.timestamp;
    }
    if (readings.quota && (payload.type === 'token_count' || payload.type === 'rate_limit') && payload.rate_limits) {
      readings.quota.limits = retainRateLimitWindows(
        readings.quota.limits, payload.rate_limits, Date.parse(record.timestamp), Date.parse(readings.quota.timestamp)
      );
      readings.quota.timestamp = record.timestamp;
    }
    if (isTurnStart(payload.type)) {
      return { ...record, payload: {
        type: payload.type,
        turn_id: payload.turn_id,
        started_at: payload.started_at,
        model_context_window: payload.model_context_window,
      } };
    }
    switch (payload.type) {
      case 'context_compacted':
        return { ...record, payload: { type: payload.type } };
      case 'plan_update':
        return { ...record, payload: { type: payload.type, turn_id: payload.turn_id, plan: parsePlanSteps(payload) } };
      case 'thread_settings_applied': {
        const settings = payload.thread_settings;
        return { ...record, payload: { type: payload.type, thread_settings: settings && {
          ...historicalSettings(settings), sandbox_mode: settings.sandbox_mode, service_tier: settings.service_tier,
        } } };
      }
      case 'task_complete': {
        // Keep the verdict and timing, without retaining the final answer in memory.
        const error = parseTurnError(payload.error);
        return { ...record, payload: {
          type: payload.type,
          turn_id: payload.turn_id,
          completed_at: payload.completed_at,
          duration_ms: payload.duration_ms,
          time_to_first_token_ms: payload.time_to_first_token_ms,
          error: error && { codex_error_info: error.code, message: error.message },
        } };
      }
      case 'turn_aborted':
        return { ...record, payload: { type: payload.type, turn_id: payload.turn_id, completed_at: payload.completed_at } };
      case 'user_message': {
        const question = questionEvent(record);
        if (question) history.push({ [historyQuestion]: question });
        return;
      }
    }
    return;
  }

  if (record.type !== 'response_item') {
    return undefined;
  }
  const question = questionEvent(record);
  if (question) {
    history.push({ [historyQuestion]: question });
    // A quoted answer may also be the first substantive prompt in a resumed session.
    if (question.kind !== 'quotedReply' && question.kind !== 'receipt') {
      if (question.kind === 'request') trackHistoricalCall(record, readings, true);
      return;
    }
  }
  const payload = record.payload as ResponseItemPayload;
  if (payload.type === 'configuration_update') {
    return {
      timestamp: record.timestamp,
      type: 'response_item',
      payload: { type: 'configuration_update', reasoning: { effort: payload.reasoning?.effort } },
    };
  }
  const title = sessionTitleFromMessage(payload);
  if (title) {
    // Keep only the bounded display value, never an entire prompt. The
    // first real prompt can follow more than 64 KiB of injected context.
    return {
      timestamp: record.timestamp,
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: title }] },
    };
  }
  const call = payload.call_id ?? payload.id;
  if (!call) return;
  let event: PlanEvent | undefined;
  if (isToolCallPayload(payload)) {
    // Avoid interpreting every script in a long history. Only surviving
    // requests need display details, unless they can confirm a plan.
    const name = payload.name?.toLowerCase();
    if (name === 'update_plan' || name === 'wait' ||
        (name === 'exec' && typeof payload.input === 'string' && /update_plan|\bwait\b/i.test(payload.input))) {
      const tool = analyzeToolCall(payload);
      event = planRequest(call, tool.name, tool.parsedArguments);
    }
    if (!event || (event.kind === 'poll' && !readings.planCells.delete(event.cell))) {
      trackHistoricalCall(record, readings);
      return;
    }
    // A missing acknowledgement must not force us to decode every subsequent
    // tool output. Probe just a prefix that fits across stream boundaries.
    const probe = /^[a-zA-Z0-9_.:-]+$/.test(call) ? JSON.stringify(call).slice(0, PLAN_ID_PROBE_BYTES) : '"call_id"';
    readings.planCalls.set(call, Buffer.from(probe));
    trackHistoricalCall(record, readings, true);
  } else if (isToolCallOutputPayload(payload)) {
    trackHistoricalCall(record, readings);
    if (!readings.planCalls.delete(call)) return;
    event = { kind: 'output', call, ...parseToolCompletion('update_plan', payload.output, payload.status) };
    if (!event.failed && event.result?.cellId) readings.planCells.add(event.result.cellId);
  }
  if (event) {
    history.push({ [historyPlan]: event, timestamp: record.timestamp, turnId: responseTurnId(payload) });
  }
}

interface HistoryStateScan {
  records: BatchRecord[];
  malformedLines: number;
}

/**
 * Stream the skipped byte range as bytes and JSON.parse only low-frequency
 * state records. Inspect short envelopes without materializing the remaining
 * transcript and tool output as JavaScript strings.
 */
async function readSkippedHistoryState(
  rolloutPath: string,
  fromOffset: number,
  toOffset: number,
  readings: HistoricalReadings
): Promise<HistoryStateScan> {
  if (toOffset <= fromOffset) {
    return { records: [], malformedLines: 0 };
  }

  const records: BatchRecord[] = [];
  let malformedLines = 0;
  let scannedBytes = 0;
  let recoveredTitle = false;
  const markers = readings.usage || readings.quota ? HISTORY_WITH_TOKENS : HISTORY_STATE_MARKERS;

  const probeBytes = 64 * 1024;
  // Decide from one contiguous prefix, even if a marker crosses read chunks.
  // Most lines fit in one chunk and need neither a copy nor a full decode.
  const needsRecord = (prefix: Buffer): boolean => {
    const header = prefix.toString('latin1', 0, 192);
    if (/^\{"timestamp":"[^"]+","type":"response_item","payload":\{"type":"reasoning",/.test(header)) return false;
    const turn = readings.openTurn;
    if (turn?.calls.size && (prefix.includes(HISTORY_COMMAND) || HISTORY_OUTPUTS.some(marker => prefix.includes(marker)))) return true;
    if (markers.some(marker => prefix.includes(marker))) return true;
    if (turn && (prefix.includes(HISTORY_MCP_END) || HISTORY_REQUESTS.some(marker => prefix.includes(marker)))) return true;
    if (readings.planCells.size && prefix.includes(HISTORY_WAIT)) return true;
    for (const probe of readings.planCalls.values()) {
      if (prefix.includes(probe)) return true;
    }
    return false;
  };

  // Preserve complete metadata lines. A cut inside an escaped string, a
  // status line, or user stdout must never manufacture an exit code.
  const headerEnd = (line: Buffer, start: number, end: number): number => {
    if (end - start <= 2048) return end;
    let cut = start;
    for (let i = start; i < start + 2048; i++) {
      if (line[i] !== 0x5c) continue;
      const escape = line[++i];
      if (escape === 0x6e || escape === 0x72) cut = i + 1;
      if (escape === 0x75) i += 4;
    }
    if (cut === start) {
      // A script failure can be a single long line with no newline.
      const status = /^\s*Script (?:failed\b|error:)/i.exec(line.toString('latin1', start, start + 128));
      if (status) cut += status[0].length;
    }
    return cut;
  };

  // A large output can precede call_id, turn_id and exit_code. Keep both
  // sides of the envelope, plus the small trusted process/script header.
  const readRecord = (line: Buffer): RolloutLine => {
    const calls = readings.openTurn?.calls;
    if (calls?.size && line.length > 4096) {
      const head = line.toString('latin1', 0, 4096);
      const output = /[,{]\s*"output"\s*:\s*/.exec(head);
      if (output && /"(?:function_call_output|custom_tool_call_output)"/.test(head)) {
        let value = output.index + output[0].length;
        // Structured process receipts and arrays of text blocks put their
        // status and body in separate fields. Keep the entire status.
        if (head[value] === '{' || head[value] === '[') {
          const content = /[,{]\s*"(?:content|text)"\s*:\s*"/.exec(head.slice(value));
          if (content) value += content.index + content[0].length - 1;
        }
        if (head[value] !== '"') return JSON.parse(line.toString('utf8'));
        const start = value + 1;
        for (let end = line.indexOf('"', start); end >= 0; end = line.indexOf('"', end + 1)) {
          let slash = end;
          while (slash > start && line[slash - 1] === 0x5c) slash--;
          if ((end - slash) % 2) continue; // escaped quote
          const cut = headerEnd(line, start, end);
          const record = JSON.parse(line.toString('utf8', 0, cut) + line.toString('utf8', end));
          const item = record.payload;
          if (record.type === 'response_item' && item && isToolCallOutputPayload(item) &&
              !calls.get(item.call_id)?.stateOnly && !readings.planCalls.has(item.call_id)) return record;
          break;
        }
      }
    }
    return JSON.parse(line.toString('utf8'));
  };

  const recover = (line: Buffer): void => {
    try {
      const record = recoverHistoryStateRecord(readRecord(line), records, readings);
      if (!record) return;
      const title = record.type === 'response_item' &&
        sessionTitleFromMessage(record.payload as ResponseItemPayload) !== undefined;
      if (!title || !recoveredTitle) records.push(record);
      recoveredTitle ||= title;
    } catch {
      malformedLines++;
    }
  };

  let fragments: Buffer[] = [];
  let bytes = 0;
  let keep: boolean | undefined;
  const consume = (fragment: Buffer, complete: boolean): void => {
    // The common case needs neither a new fragments array nor another Buffer view.
    if (complete && keep === undefined && bytes === 0 && fragment.length <= probeBytes) {
      if (needsRecord(fragment)) recover(fragment);
      return;
    }
    if (keep !== false) {
      if (fragment.length) fragments.push(fragment);
      bytes += fragment.length;
      if (keep === undefined && (complete || bytes >= probeBytes)) {
        const size = Math.min(bytes, probeBytes);
        const prefix = fragments.length === 1 ? fragments[0].subarray(0, size) : Buffer.concat(fragments, size);
        keep = needsRecord(prefix);
      }
      if (keep && bytes > MAX_JSONL_RECORD_BYTES) {
        malformedLines++;
        keep = false;
      }
      if (keep && complete) recover(fragments.length === 1 ? fragments[0] : Buffer.concat(fragments, bytes));
    }
    if (keep === false || complete) fragments = [];
    if (complete) {
      bytes = 0;
      keep = undefined;
    }
  };

  const { handle } = await openRegularFile(rolloutPath);
  const input = handle.createReadStream({
    highWaterMark: 512 * 1024,
    start: fromOffset,
    end: toOffset - 1,
  });
  try {
    for await (const value of input) {
      const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
      scannedBytes += chunk.length;
      let fragmentStart = 0;
      for (;;) {
        const newline = chunk.indexOf(0x0a, fragmentStart);
        if (newline < 0) {
          consume(chunk.subarray(fragmentStart), false);
          break;
        }
        consume(chunk.subarray(fragmentStart, newline), true);
        fragmentStart = newline + 1;
        if (fragmentStart >= chunk.length) {
          break;
        }
      }
    }
    const expectedBytes = toOffset - fromOffset;
    if (scannedBytes !== expectedBytes) {
      throw new Error(
        `Unexpected end of rollout state scan at offset ${fromOffset + scannedBytes}.`
      );
    }
  } finally {
    input.destroy();
  }

  return { records, malformedLines };
}

/**
 * Read the span this pass needs.
 *
 * Reading a whole rollout cost 292ms of blocked event loop and a 124MB RSS
 * spike on a measured 11.2MB file — paid on every HUD start, rebind, `--reload`
 * and first entry into the overview, once per session. The first pass over a
 * large file therefore reads a bounded head and tail instead.
 *
 * Carry state, open calls, failure evidence and measured intervals across
 * the boundary without publishing every completed tool in the middle.
 */
async function readRolloutBatch(
  rolloutPath: string,
  fromOffset: number,
  maxRecentCalls: number
): Promise<RolloutBatch> {
  const readWholeSpan = async (offset: number): Promise<RolloutBatch> => ({
    ...(await readCompleteJsonl<RolloutLine>(rolloutPath, offset, {
      skipMalformed: true,
      validateRecord: (record) => normalizeRolloutRecord(record) !== null,
      maxBytes: MAX_JSONL_RECORD_BYTES,
      batchBytes: 4 * 1024 * 1024,
    })),
    partialHistory: false,
  });

  const { size } = await fs.promises.stat(rolloutPath);
  if (fromOffset !== 0 || size <= INITIAL_HEAD_BYTES + INITIAL_TAIL_BYTES) {
    return readWholeSpan(fromOffset);
  }

  const [head, tail] = await Promise.all([
    readCompleteJsonl<RolloutLine>(rolloutPath, 0, {
      skipMalformed: true,
      validateRecord: (record) => normalizeRolloutRecord(record) !== null,
      maxBytes: MAX_JSONL_RECORD_BYTES,
      toOffset: INITIAL_HEAD_BYTES,
    }),
    readCompleteJsonl<RolloutLine>(rolloutPath, size - INITIAL_TAIL_BYTES, {
      skipMalformed: true,
      validateRecord: (record) => normalizeRolloutRecord(record) !== null,
      maxBytes: MAX_JSONL_RECORD_BYTES,
      alignToLineStart: true,
    }),
  ]);
  if (head.truncated || tail.truncated) {
    return readWholeSpan(0);
  }

  // A tail this size normally spans many turns, but a single turn with an
  // enormous tool output can fill it alone and leave no token_count behind.
  // Context capacity is the HUD's most-read cell, so pay for the whole file
  // rather than render a bound session with no capacity information.
  let hasTokenCount = false;
  let tailHasUsage = false;
  let tailHasBothWindows = false;
  for (const record of tail.records) {
    const event = record.payload as EventMsgPayload;
    if (record.type !== 'event_msg' || (event.type !== 'token_count' && event.type !== 'rate_limit')) continue;
    if (event.rate_limits) {
      tailHasBothWindows ||= event.rate_limits.primary?.used_percent != null &&
        event.rate_limits.secondary?.used_percent != null;
    }
    if (event.type === 'token_count') {
      hasTokenCount = true;
      tailHasUsage ||= Boolean(event.info?.last_token_usage && event.info.total_token_usage && event.info.model_context_window != null);
    }
    if (tailHasUsage && tailHasBothWindows) break;
  }
  if (!hasTokenCount) {
    return readWholeSpan(0);
  }

  // Usage and quota can arrive on separate events. Recover only the readings
  // the tail cannot supply, including windows preceding a credit-only event.
  const readings: HistoricalReadings = {
    maxRecentCalls,
    failures: [],
    planCalls: new Map(),
    planCells: new Set(),
    usage: tailHasUsage ? undefined : { info: null, timestamp: '' },
    quota: tailHasBothWindows ? undefined : { limits: null, timestamp: '' },
  };
  const headState: BatchRecord[] = [];
  for (const record of head.records) {
    const recovered = recoverHistoryStateRecord(record, headState, readings);
    if (recovered) headState.push(recovered);
  }
  // Both the head and the skipped-state scan recover the first prompt; a
  // large injected preamble must not turn a follow-up into the title.
  const middleState = await readSkippedHistoryState(
    rolloutPath,
    head.nextOffset,
    tail.recordsStartOffset,
    readings
  );
  if (readings.openTurn) {
    for (const { request, id, first, failure, stateOnly } of readings.openTurn.calls.values()) {
      if (stateOnly) {
        if (readings.timeline) readings.timeline.partial = true;
        continue;
      }
      middleState.records.push(request);
      if (first) middleState.records.push({ [historyCommand]: first, id });
      if (failure) middleState.records.push({ [historyCommand]: failure, id });
    }
  }
  middleState.records.push({ [historyTools]: {
    turn: readings.turn, timeline: readings.timeline, failures: readings.failures,
  } });
  if (readings.usage?.info) {
    middleState.records.push({ timestamp: readings.usage.timestamp, type: 'event_msg',
      payload: { type: 'token_count', info: readings.usage.info } });
  }
  if (readings.quota?.limits) {
    middleState.records.push({ timestamp: readings.quota.timestamp, type: 'event_msg',
      payload: { type: 'rate_limit', rate_limits: readings.quota.limits } });
  }

  return {
    historyRecords: headState.length + middleState.records.length,
    records: [
      ...headState,
      ...middleState.records,
      ...tail.records,
    ],
    nextOffset: tail.nextOffset,
    pendingBytes: tail.pendingBytes,
    hasMore: tail.hasMore,
    // The file did not shrink; this span was bounded deliberately.
    truncated: false,
    malformedLines:
      head.malformedLines + middleState.malformedLines + tail.malformedLines,
    partialHistory: true,
  };
}

/**
 * Parse a single rollout file incrementally
 * Supports reading from a specific byte offset for incremental updates
 */
export async function parseRolloutFile(
  rolloutPath: string,
  fromOffset: number = 0,
  maxRecentCalls: number = 10,
  runningCalls: Map<string, ToolCall> = new Map(),
  previous: RolloutParseResult | null = null,
  executionState: ExecutionState = emptyExecutionState()
): Promise<RolloutParseOutput> {
  const toolActivity: ToolActivity = {
    recentCalls: [],
    totalCalls: 0,
    callsByType: {},
    lastUpdateTime: new Date(0),
  };

  const existingSession = previous?.session;
  let session: SessionInfo | null = existingSession ? { ...existingSession } : null;
  let sessionModel: string | undefined = existingSession?.model;
  let sessionReasoningEffort: string | undefined = existingSession?.reasoningEffort;
  let sessionApprovalPolicy = existingSession?.approvalPolicy;
  let sessionSandboxMode: string | undefined = existingSession?.sandboxMode;
  let sessionServiceTier: string | null | undefined = existingSession?.serviceTier;
  let planProgress: PlanProgress | null = null;
  let tokenUsage: TokenUsageInfo | null = null;
  let rateLimits: RateLimitSnapshot | null = null;
  let rateLimitsAt: Date | null = null;
  let turnActivity: TurnActivity | null = previous?.turnActivity ? { ...previous.turnActivity } : null;
  let compactTopLevelCount = 0;
  let compactEventCount = 0;
  let lastCompactTime: Date | null = null;
  let lastToolActivityTime: Date | null = null;
  let lastAssistantMessageTime: Date | null = null;
  let lastEventTime: Date | null = null;
  let partialHistory = false;
  let pendingBytes = 0;
  let hasMore = false;
  let batchWasTruncated = false;
  const protocolHealth: ProtocolHealth = {
    unknownTopLevelTypes: {},
    unknownResponseTypes: {},
    unknownEventTypes: {},
    malformedLines: 0,
  };

  const buildResult = (): RolloutParseResult => ({
    ...(executionState.observed && { observed: {
      mcps: executionState.observed.servers.size || undefined,
      skills: executionState.observed.skills.size || undefined,
      ttftMs: executionState.observed.ttftMs,
      hasPlan: executionState.observed.hasPlan,
    } }),
    pendingQuestionCount: reconcilePendingQuestions(executionState.questions, session),
    session,
    toolActivity: {
      ...toolActivity,
      turn: executionState.turn && {
        ...executionState.turn,
        timing: executionState.timeline?.snapshot(runningCalls.values()),
      },
      runningCalls: [...runningCalls.values()],
      recentFailures: executionState.failures.map(entry => ({ ...entry.value })),
    },
    planProgress,
    tokenUsage,
    rateLimits,
    rateLimitsAt,
    turnActivity,
    protocolHealth,
    compactCount: Math.max(compactTopLevelCount, compactEventCount),
    compactTopLevelCount,
    compactEventCount,
    lastCompactTime,
    lastToolActivityTime,
    lastAssistantMessageTime,
    lastEventTime,
    partialHistory,
    pendingBytes,
    hasMore,
    runtimeStateComplete:
      protocolHealth.malformedLines === 0 && !batchWasTruncated,
  });

  if (!fs.existsSync(rolloutPath)) {
    runningCalls.clear();
    executionState = emptyExecutionState(!!executionState.observed);
    return {
      result: buildResult(),
      newOffset: 0,
      runningCalls,
      wasTruncated: false,
      executionState,
    };
  }

  // Commit only bytes through the final newline. A JSON object that is still
  // being written remains unread until a later pass, instead of being skipped
  // permanently by advancing the cursor to EOF.
  const batch = await readRolloutBatch(rolloutPath, fromOffset, maxRecentCalls);
  partialHistory = batch.partialHistory;
  pendingBytes = batch.pendingBytes ?? 0;
  hasMore = batch.hasMore ?? false;
  batchWasTruncated = batch.truncated;
  protocolHealth.malformedLines += batch.malformedLines;
  if (batch.truncated) {
    runningCalls.clear();
    executionState = emptyExecutionState(!!executionState.observed);
    previous = null;
    session = null;
    sessionModel = undefined;
    sessionReasoningEffort = undefined;
    sessionApprovalPolicy = undefined;
    sessionSandboxMode = undefined;
    sessionServiceTier = undefined;
    turnActivity = null;
  } else if (previous) {
    // Stage the same ordered list and counters a cold replay would have at
    // this offset. MCP renames and parallel outputs update the original slot.
    const prior = previous.toolActivity;
    toolActivity.totalCalls = prior.totalCalls;
    toolActivity.callsByType = { ...prior.callsByType };
    toolActivity.recentCalls = prior.recentCalls.map(call => runningCalls.get(call.id) ?? { ...call });
    toolActivity.lastUpdateTime = prior.lastUpdateTime;
  }

  // Within a turn Codex emits a CommandExecution between the script call
  // and its output. This can be the only evidence of a nonzero exit when
  // the wrapper reports "Script completed". Track each script separately.
  const { commandFailures, observed } = executionState;
  if (executionState.turn && batch.malformedLines) executionState.turn.partial = true;
  if (executionState.timeline && batch.malformedLines) executionState.timeline.partial = true;

  const recordWebSearch = (item: Record<string, unknown>, call: ToolCall): void => {
    const action = isRecord(item.action) ? item.action : undefined;
    const actionQueries = Array.isArray(action?.queries)
      ? action.queries
      : [];
    const query =
      stringValue(item.query) ??
      stringValue(action?.query) ??
      actionQueries.find((candidate): candidate is string =>
        typeof candidate === 'string'
      );
    if (!query) {
      return;
    }

    call.summary = sanitizeDisplayText(query, MAX_TOOL_SUMMARY_LENGTH);
    call.target = sanitizeDisplayText(query, MAX_TOOL_TARGET_LENGTH);
  };

  const rememberCall = (call: ToolCall, event: 'new' | 'output' | 'update' | 'turn-end', at = call.timestamp): void => {
    const isNew = event === 'new';
    if (isNew) {
      toolActivity.totalCalls++;
      incrementCounter(toolActivity.callsByType, call.name);
      if (executionState.turn) executionState.turn.calls++;
    }
    if (event === 'output') executionState.timeline?.add(call.timestamp.getTime(), at.getTime());
    if (event === 'turn-end' && executionState.timeline) executionState.timeline.partial = true;
    // A failed/aborted turn closes outstanding calls, but alone cannot
    // prove that a particular command failed.
    if (call.status === 'error' &&
        (event !== 'turn-end' || call.result?.exitCode !== undefined)) {
      rememberFailure(executionState, turnActivity?.turnId, call, at.getTime());
    }
    const index = isNew ? -1 : toolActivity.recentCalls.findIndex(previous => previous.id === call.id);
    if (index >= 0) {
      toolActivity.recentCalls[index] = call;
    } else {
      toolActivity.recentCalls.push(call);
      if (toolActivity.recentCalls.length > maxRecentCalls) toolActivity.recentCalls.shift();
    }
  };

  const addToolCall = (
    toolName: string,
    callId: string,
    timestamp: Date,
    details: ToolDisplayDetails = {}
  ): ToolCall => {
    const toolCall: ToolCall = {
      id: callId,
      name: toolName,
      timestamp,
      status: 'running',
      target: details.target,
      summary: details.summary,
      workdir: details.workdir,
    };
    runningCalls.set(callId, toolCall);
    rememberCall(toolCall, 'new');
    return toolCall;
  };

  const applyPlan = (event: PlanEvent, timestamp: Date): void => {
    const steps = executionState.plans.apply(event);
    if (steps) {
      planProgress = createPlanProgress(steps, timestamp);
      if (observed) observed.hasPlan = true;
    }
  };

  const completeToolCall = (
    callId: string,
    timestamp: Date,
    payload: ResponseItemPayload
  ): void => {
    const runningCall = runningCalls.get(callId);
    const confirmsPlan = executionState.plans.hasCall(callId);
    const name = confirmsPlan ? 'update_plan' : runningCall?.name;
    if (!name) return;
    const completion = parseToolCompletion(name, payload.output, payload.status);
    // A command that exited non-zero inside the script is a failure even
    // though the script itself succeeded; the envelope cannot see it.
    const execExitCode = commandFailures.get(callId);
    commandFailures.delete(callId);
    const failed = completion.failed || execExitCode !== undefined;
    if (confirmsPlan) applyPlan({ kind: 'output', call: callId, failed, result: completion.result }, timestamp);
    if (!runningCall) return;
    closeToolCall(runningCall, timestamp.getTime(), completion, execExitCode);
    if (observed && executionState.turn && !failed && runsShellCommand(runningCall.name) &&
        completion.result?.exitCode === 0) observeSkillRead(observed.skills, runningCall.summary);
    runningCalls.delete(callId);

    rememberCall(runningCall, 'output', timestamp);
  };

  const finishRunningCalls = (timestamp: Date, status: 'completed' | 'error'): void => {
    if (executionState.timeline) executionState.timeline.endedAtMs = timestamp.getTime();
    executionState.plans.clear();
    for (const [callId, runningCall] of runningCalls) {
      const exitCode = commandFailures.get(callId);
      runningCall.status = exitCode === undefined ? status : 'error';
      // A terminal turn proves the call is no longer live, but cannot supply
      // an exit code when its output was missing or malformed.
      runningCall.result ??= exitCode === undefined ? { kind: 'unknown' } : { kind: 'exited', exitCode };
      commandFailures.delete(callId);
      runningCall.duration = Math.max(
        0,
        timestamp.getTime() - runningCall.timestamp.getTime()
      );
      runningCalls.delete(callId);

      rememberCall(runningCall, 'turn-end', timestamp);
    }
  };

  const applyQuestion = (event: QuestionEvent): void => {
    // Historical requests and receipts bypass the normal response-item branch.
    if ((event.kind === 'request' || event.kind === 'receipt') && !acceptsProgress(turnActivity, event.turn)) return;
    // Only closures already effective when the user replied can disambiguate identical titles.
    if (event.kind === 'quotedReply') reconcilePendingQuestions(executionState.questions, session, event.repliedAtMs);
    executionState.questions.apply(event);
  };
  for (const [recordIndex, raw] of batch.records.entries()) {
    if (historyQuestion in raw) { applyQuestion(raw[historyQuestion]); continue; }
    if (historyCommand in raw) {
      const call = runningCalls.get(raw.id);
      if (call && canObserveCommand(call.name)) recordCommandExecution(commandFailures, raw[historyCommand], call);
      continue;
    }
    if (historyTools in raw) {
      const recovered = raw[historyTools];
      const last = recovered.turn?.lastFailure;
      if (last && executionState.turn) {
        const { endedAtMs, ...call } = last;
        rememberCall(call, 'new', new Date(endedAtMs));
      }
      executionState.failures = recovered.failures;
      executionState.timeline = recovered.timeline;
      if (executionState.timeline && batch.malformedLines) executionState.timeline.partial = true;
      continue;
    }
    if (historyPlan in raw) {
      if (acceptsProgress(turnActivity, raw.turnId)) applyPlan(raw[historyPlan], new Date(raw.timestamp));
      continue;
    }
    const entry = normalizeRolloutRecord(raw);
    if (!entry) { protocolHealth.malformedLines++; continue; }
    const timestamp = new Date(entry.timestamp);
    if (!Number.isFinite(timestamp.getTime())) {
      continue;
    }

    const event = entry.type === 'event_msg' ? entry.payload as EventMsgPayload : undefined;
    if ((event?.type === 'task_complete' || event?.type === 'turn_aborted') &&
        matchesActiveTurn(turnActivity, event.turn_id, event.type === 'turn_aborted') &&
        isReplayedEnd(turnActivity?.turnStartedAtMs, event.completed_at, timestamp.getTime())) continue;
    if (event?.type === 'turn_aborted') {
      // A delayed abort still settles its own questions. An untagged one can
      // only refer to the currently active turn, never a completed turn.
      const activeId = turnActivity?.turnId;
      const abortedId = event.turn_id ?? (acceptsProgress(turnActivity, activeId) ? activeId : undefined);
      if (abortedId) executionState.questions.abort(abortedId);
    }
    if (isStaleProgress(entry, turnActivity)) continue;
    const question = questionEvent(entry, call => executionState.questions.has(call));
    if (question) applyQuestion(question);
    lastEventTime = timestamp;
    if (timestamp > toolActivity.lastUpdateTime) toolActivity.lastUpdateTime = timestamp;
    if (!KNOWN_TOP_LEVEL_TYPES.has(entry.type)) {
      incrementCounter(protocolHealth.unknownTopLevelTypes, entry.type);
      continue;
    }

    if (entry.type === 'session_meta' && !session) {
      const meta = entry.payload as SessionMetaPayload;
      session = {
        id: meta.id,
        rolloutPath,
        startTime: new Date(parseRfc3339Ms(meta.timestamp) ?? timestamp.getTime()),
        cwd: meta.cwd,
        cliVersion: meta.cli_version,
        model: sessionModel,
        reasoningEffort: sessionReasoningEffort,
        approvalPolicy: sessionApprovalPolicy,
        sandboxMode: sessionSandboxMode,
        serviceTier: sessionServiceTier,
        modelProvider: meta.model_provider,
        source: meta.source,
        forkedFromId: meta.forked_from_id,
        parentThreadId: meta.parent_thread_id,
        agentPath: meta.agent_path,
        git: meta.git
          ? {
              branch: meta.git.branch,
              commitHash: meta.git.commit_hash,
            }
          : undefined,
      };
      continue;
    }

    if (entry.type === 'turn_context') {
      const payload = entry.payload as TurnContextPayload;
      if (session && typeof payload.cwd === 'string' && path.isAbsolute(payload.cwd)) session.cwd = payload.cwd;
      const contextModel =
        payload.model ?? payload.collaboration_mode?.settings?.model;
      const reasoningEffort =
        payload.effort ??
        payload.reasoning_effort ??
        payload.collaboration_mode?.settings?.reasoning_effort;

      const approvalPolicy = readApprovalPolicy(payload.approval_policy);
      if (approvalPolicy !== undefined) {
        sessionApprovalPolicy = approvalPolicy;
        if (session) {
          session.approvalPolicy = approvalPolicy;
        }
      }
      const sandboxMode = readSandboxMode(executionState, payload.sandbox_policy?.type, payload.permission_profile);
      if (sandboxMode !== undefined) {
        sessionSandboxMode = sandboxMode;
        if (session) {
          session.sandboxMode = sandboxMode;
        }
      }
      if (contextModel) {
        sessionModel = contextModel;
        if (session) {
          session.model = contextModel;
        }
      }
      if (reasoningEffort) {
        sessionReasoningEffort = reasoningEffort;
        if (session) {
          session.reasoningEffort = reasoningEffort;
        }
      }
      continue;
    }

    if (entry.type === 'compacted') {
      compactTopLevelCount++;
      lastCompactTime = timestamp;
      continue;
    }
    if (entry.type === 'world_state') {
      continue;
    }

    if (entry.type === 'response_item') {
      const payload = entry.payload as ResponseItemPayload;
      if (!KNOWN_RESPONSE_TYPES.has(payload.type)) {
        incrementCounter(protocolHealth.unknownResponseTypes, payload.type);
        continue;
      }

      if (payload.type === 'configuration_update') {
        const effort = stringValue(payload.reasoning?.effort);
        // Codex 0.180 emits response effort "disabled" immediately after
        // selecting persistent. The HUD shows the selected thread mode.
        // A later turn_context or thread_settings_applied can still leave it.
        if (effort && !(sessionReasoningEffort === 'persistent' && effort === 'disabled')) {
          sessionReasoningEffort = effort;
          if (session) session.reasoningEffort = effort;
        }
        continue;
      }

      if (observed && executionState.turn && payload.type === 'message' && payload.role === 'user' &&
          acceptsProgress(turnActivity, responseTurnId(payload))) {
        for (const text of messageTexts(payload)) {
          const name = /^\s*<skill>\s*<name>([\w.:-]{1,80})<\/name>/.exec(text)?.[1];
          if (name) observed.skills.add(name);
        }
      }

      if (
        isToolCallPayload(payload) &&
        (payload.name || payload.type === 'tool_search_call')
      ) {
        lastToolActivityTime = timestamp;
        const { name: toolName, details, parsedArguments } =
          analyzeToolCall(payload);
        const callId =
          payload.call_id ?? payload.id ?? `call_${timestamp.getTime()}`;
        if (runningCalls.has(callId)) continue;
        addToolCall(toolName, callId, timestamp, details);
        if (observed && executionState.turn) {
          const server = /^mcp__([\w.-]+?)__[\w.-]+$/.exec(toolName)?.[1];
          if (server) observed.servers.add(server);
        }
        const itemTurnId = responseTurnId(payload);
        turnActivity = transitionTurn(
          turnActivity,
          'running-tool',
          timestamp,
          itemTurnId ? { turnId: itemTurnId } : undefined
        );

        const request = planRequest(callId, toolName, parsedArguments);
        if (request) applyPlan(request, timestamp);
      } else if (isToolCallOutputPayload(payload) && payload.call_id) {
        lastToolActivityTime = timestamp;
        completeToolCall(payload.call_id, timestamp, payload);
        const itemTurnId = responseTurnId(payload);
        if (
          turnActivity?.phase === 'running-tool' &&
          runningCalls.size === 0
        ) {
          turnActivity = transitionTurn(
            turnActivity,
            'thinking',
            timestamp,
            itemTurnId ? { turnId: itemTurnId } : undefined
          );
        }
      } else if (
        payload.type === 'message' &&
        payload.role === 'assistant'
      ) {
        lastAssistantMessageTime = timestamp;
        const itemTurnId = responseTurnId(payload);
        turnActivity = transitionTurn(
          turnActivity,
          'responding',
          timestamp,
          itemTurnId ? { turnId: itemTurnId } : undefined
        );
      } else if (session && !session.title) {
        const title = sessionTitleFromMessage(payload);
        if (title) {
          session.title = title;
        }
      }
      continue;
    }

    if (entry.type !== 'event_msg') {
      continue;
    }

    const payload = entry.payload as EventMsgPayload;
    if (!KNOWN_EVENT_TYPES.has(payload.type)) {
      incrementCounter(protocolHealth.unknownEventTypes, payload.type);
      continue;
    }

    tokenUsage = mergeTokenUsage(tokenUsage, tokenUsageUpdate(payload));
    if (payload.type === 'plan_update' && payload.plan) {
      const plan = parsePlanSteps({ plan: payload.plan });
      if (plan) {
        executionState.plans.clear();
        planProgress = createPlanProgress(plan, timestamp);
        if (observed) observed.hasPlan = true;
      }
    } else if (payload.type === 'item_completed') {
      // Unified items enrich the still-open call but never create another
      // call: counting them would duplicate the response_item stream.
      const item = (payload as { item?: unknown }).item;
      if (isRecord(item)) {
        const callId = item.call_id ?? payload.call_id;
        if (item.type === 'CommandExecution') {
          const call = resolveActiveCall(runningCalls, toolActivity.recentCalls, callId, item.id,
            candidate => canObserveCommand(candidate.name));
          if (call) {
            const evidence = commandEvidence(item);
            if (observed && executionState.turn && evidence.exitCode === 0) observeSkillRead(observed.skills, evidence.command);
            recordCommandExecution(commandFailures, evidence, call);
          }
        } else if (item.type === 'Extension' && item.kind === 'web.search') {
          const call = resolveActiveCall(runningCalls, toolActivity.recentCalls, callId, item.id,
            candidate => candidate.name.toLowerCase() === 'web__run');
          if (call) recordWebSearch(item, call);
        }
      }
    } else if ((payload.type === 'token_count' || payload.type === 'rate_limit') && payload.rate_limits) {
      rateLimits = retainRateLimitWindows(
        rateLimits ?? previous?.rateLimits,
        payload.rate_limits,
        timestamp.getTime(),
        (rateLimitsAt ?? previous?.rateLimitsAt)?.getTime()
      );
      rateLimitsAt = timestamp;
    } else if (payload.type === 'context_compacted') {
      compactEventCount++;
      lastCompactTime = timestamp;
    } else if (isTurnStart(payload.type)) {
      const startedAt = new Date(turnTimestampMs(payload.started_at) ?? timestamp.getTime());
      if (!payload.turn_id || payload.turn_id !== turnActivity?.turnId ||
          !acceptsProgress(turnActivity, payload.turn_id) || !executionState.turn) {
        executionState.plans.clear();
        if (observed) {
          observed.servers.clear();
          observed.skills.clear();
          observed.hasPlan = false;
        }
        executionState.turn = {
          calls: 0,
          partial: recordIndex < (batch.historyRecords ?? 0) || batch.malformedLines > 0,
        };
        executionState.timeline = new ToolTimeline(startedAt.getTime());
        executionState.timeline.partial = batch.malformedLines > 0;
      }
      if (runningCalls.size > 0) {
        if (payload.turn_id && payload.turn_id === turnActivity?.turnId) continue;
        // A restart can leave the preceding turn without a terminal event.
        // Keep its call totals, without inventing an outcome for orphaned tools.
        runningCalls.clear();
        commandFailures.clear();
        toolActivity.recentCalls = toolActivity.recentCalls.filter(call => call.status !== 'running');
      }
      turnActivity = transitionTurn(
        turnActivity,
        'thinking',
        startedAt,
        { turnId: payload.turn_id, starting: true }
      );
    } else if (payload.type === 'task_complete') {
      const completedAt = new Date(turnTimestampMs(payload.completed_at) ?? timestamp.getTime());
      // A task_complete carrying `error` is the provider ending the turn, not
      // the turn finishing: it must not read (or notify) as a completion.
      const turnError = parseTurnError(payload.error);
      turnActivity = transitionTurn(
        turnActivity,
        turnError ? 'failed' : 'idle',
        completedAt,
        {
          turnId: payload.turn_id,
          durationMs:
            typeof payload.duration_ms === 'number'
              ? payload.duration_ms
              : undefined,
          timeToFirstTokenMs:
            typeof payload.time_to_first_token_ms === 'number'
              ? payload.time_to_first_token_ms
              : undefined,
          error: turnError,
        }
      );
      if (observed) {
        // TurnActivity resets on the next task_started. Keep the most recent
        // completion measurement for the footer until that task finishes.
        const ms = turnActivity.lastTimeToFirstTokenMs;
        observed.ttftMs = ms != null && Number.isFinite(ms) && ms >= 0 ? ms : undefined;
      }
      finishRunningCalls(completedAt, turnError ? 'error' : 'completed');
    } else if (payload.type === 'turn_aborted') {
      const abortedAt = new Date(turnTimestampMs(payload.completed_at) ?? timestamp.getTime());
      turnActivity = transitionTurn(
        turnActivity,
        'aborted',
        abortedAt,
        { turnId: payload.turn_id }
      );
      // Tools do not survive an aborted turn: without this, interrupted
      // calls would spin as "running" forever and hold the current-tool slot.
      finishRunningCalls(abortedAt, 'error');
    } else if (payload.type === 'agent_reasoning' || payload.type === 'agent_message') {
      const responding = payload.type === 'agent_message';
      if (responding) lastAssistantMessageTime = timestamp;
      turnActivity = transitionTurn(
        turnActivity,
        responding ? 'responding' : 'thinking',
        timestamp,
        { turnId: payload.turn_id }
      );
    } else if (payload.type === 'thread_settings_applied') {
      const threadSettings = payload.thread_settings;
      const settingsModel =
        stringValue(threadSettings?.model) ??
        stringValue(threadSettings?.collaboration_mode?.settings?.model);
      const settingsEffort =
        stringValue(threadSettings?.reasoning_effort) ??
        stringValue(
          threadSettings?.collaboration_mode?.settings?.reasoning_effort
        );
      const settingsApprovalPolicy = readApprovalPolicy(threadSettings?.approval_policy);
      const settingsSandboxMode = readSandboxMode(executionState,
        stringValue(threadSettings?.sandbox_mode) ?? stringValue(threadSettings?.sandbox_policy?.type),
        threadSettings?.permission_profile);

      if (settingsModel) {
        sessionModel = settingsModel;
        if (session) {
          session.model = settingsModel;
        }
      }
      if (settingsEffort) {
        sessionReasoningEffort = settingsEffort;
        if (session) {
          session.reasoningEffort = settingsEffort;
        }
      }
      if (settingsApprovalPolicy) {
        sessionApprovalPolicy = settingsApprovalPolicy;
        if (session) {
          session.approvalPolicy = settingsApprovalPolicy;
        }
      }
      if (settingsSandboxMode) {
        sessionSandboxMode = settingsSandboxMode;
        if (session) {
          session.sandboxMode = settingsSandboxMode;
        }
      }
      const serviceTier = threadSettings?.service_tier;
      if (serviceTier !== undefined) {
        sessionServiceTier = serviceTier;
        if (session) {
          session.serviceTier = serviceTier;
        }
      }
    } else if (
      payload.type === 'mcp_tool_call_begin' ||
      payload.type === 'mcp_tool_call_end'
    ) {
      const mcpName = getMcpToolName(payload);
      const callId = getMcpCallId(payload);
      if (!mcpName || !callId) {
        continue;
      }

      if (observed && executionState.turn) observed.servers.add(mcpName.split('/')[0]);
      lastToolActivityTime = timestamp;
      // Some clients emit the correlated generic output before the MCP
      // result. Enrich its recent entry instead of counting a second call.
      const existingCall = runningCalls.get(callId) ?? toolActivity.recentCalls.find(call => call.id === callId);
      if (payload.type === 'mcp_tool_call_begin') {
        if (existingCall && existingCall.status !== 'running') continue;
        if (!existingCall) {
          addToolCall(mcpName, callId, timestamp);
        }
        turnActivity = transitionTurn(
          turnActivity,
          'running-tool',
          timestamp,
          payload.turn_id ? { turnId: payload.turn_id } : undefined
        );
        continue;
      }

      const status = getMcpToolStatus(payload);
      const duration = getMcpDurationMs(payload);
      if (existingCall) {
        const previousName = existingCall.name;
        const wasOpen = existingCall.status === 'running';
        existingCall.name = mcpName;
        if (previousName !== mcpName) {
          const previousCount =
            toolActivity.callsByType[previousName] ?? 0;
          if (previousCount <= 1) {
            delete toolActivity.callsByType[previousName];
          } else {
            toolActivity.callsByType[previousName] = previousCount - 1;
          }
          toolActivity.callsByType[mcpName] =
            (toolActivity.callsByType[mcpName] ?? 0) + 1;
        }
        if (existingCall.status !== 'error') existingCall.status = status;
        existingCall.duration = duration ?? existingCall.duration;
        runningCalls.delete(callId);
        commandFailures.delete(callId);
        rememberCall(existingCall, wasOpen ? 'output' : 'update', timestamp);
      } else {
        const toolCall: ToolCall = {
          id: callId,
          name: mcpName,
          timestamp,
          status,
          duration,
        };
        if (duration !== undefined) executionState.timeline?.add(timestamp.getTime() - duration, timestamp.getTime());
        else if (executionState.timeline) executionState.timeline.partial = true;
        rememberCall(toolCall, 'new');
      }
      if (
        turnActivity?.phase === 'running-tool' &&
        runningCalls.size === 0
      ) {
        turnActivity = transitionTurn(
          turnActivity,
          'thinking',
          timestamp,
          payload.turn_id ? { turnId: payload.turn_id } : undefined
        );
      }
    }
  }

  return {
    result: buildResult(),
    newOffset: batch.nextOffset,
    runningCalls,
    wasTruncated: batch.truncated,
    executionState,
  };
}

/** Discovery must re-check the binding before this file can be shown. */
export class RolloutIdentityError extends Error {
  constructor(message = 'Rollout session does not match its binding.') {
    super(message);
    this.name = 'RolloutIdentityError';
  }
}

/** Rollout parser with state tracking for incremental updates. */
export class RolloutParser {
  private generation = 0;
  private rolloutPath: string | null = null;
  private expectedId?: string;
  private lastOffset: number = 0;
  private cachedResult: RolloutParseResult | null = null;
  private backlogSince: number | undefined;
  private runningCalls: Map<string, ToolCall> = new Map();
  private executionState = emptyExecutionState();
  private fileVersion: FileVersion | null = null;
  private parseInFlight: Promise<RolloutParseResult | null> | null = null;

  constructor(private maxRecentCalls: number = 10, private readonly observeExtensions = false) {}

  /**
   * Set the rollout file to parse
   */
  setRolloutPath(path: string | null, expectedId?: string): void {
    if (this.rolloutPath === path && this.expectedId === expectedId) {
      return;
    }

    this.generation++;
    this.rolloutPath = path;
    this.expectedId = expectedId;
    this.resetCursor();
  }

  private resetCursor(): void {
    this.backlogSince = undefined;
    this.lastOffset = 0;
    this.cachedResult = null;
    this.runningCalls = new Map();
    this.executionState = emptyExecutionState(this.observeExtensions);
    this.fileVersion = null;
  }

  /**
   * Parse the rollout file, reading only new content since last parse
   */
  async parse(): Promise<RolloutParseResult | null> {
    if (!this.rolloutPath) {
      return null;
    }
    // Several callers can be waiting on the same first batch. Recheck the
    // lock after waking so only one can advance the next committed cursor.
    while (this.parseInFlight) {
      await this.parseInFlight.catch(() => undefined);
    }
    const task = this.parseOnce();
    this.parseInFlight = task;
    try {
      return await task;
    } finally {
      if (this.parseInFlight === task) {
        this.parseInFlight = null;
      }
    }
  }

  private async parseOnce(): Promise<RolloutParseResult | null> {
    if (!this.rolloutPath) {
      return null;
    }

    const generation = this.generation;
    const rolloutPath = this.rolloutPath;

    const version = readFileVersion(rolloutPath, this.fileVersion);
    if (generation !== this.generation) return this.cachedResult;
    if (this.fileVersion && fileWasReplaced(this.fileVersion, version)) {
      this.resetCursor();
    } else if (this.cachedResult && this.fileVersion &&
      sameFileVersion(this.fileVersion, version) && !this.cachedResult.hasMore) {
      // Fleet can close a question without appending anything to the rollout.
      if (this.cachedResult.pendingQuestionCount) {
        const count = reconcilePendingQuestions(this.executionState.questions, this.cachedResult.session);
        if (count !== this.cachedResult.pendingQuestionCount) {
          this.cachedResult = { ...this.cachedResult, pendingQuestionCount: count };
        }
      }
      return this.cachedResult;
    }

    if (generation !== this.generation) return this.cachedResult;
    const stagedCalls = new Map(Array.from(this.runningCalls, ([id,call]) => [id,{...call}]));
    const { result, newOffset, runningCalls, wasTruncated, executionState } = await parseRolloutFile(
      rolloutPath,
      this.lastOffset,
      this.maxRecentCalls,
      stagedCalls,
      this.cachedResult,
      { ...this.executionState, commandFailures: new Map(this.executionState.commandFailures),
        observed: this.executionState.observed && {
          ...this.executionState.observed,
          servers: new Set(this.executionState.observed.servers),
          skills: new Set(this.executionState.observed.skills),
        },
        turn: this.executionState.turn && { ...this.executionState.turn },
        timeline: this.executionState.timeline && new ToolTimeline(this.executionState.timeline.startedAtMs, this.executionState.timeline),
        failures: [...this.executionState.failures],
        plans: new PendingPlans(this.executionState.plans),
        questions: new PendingQuestions(this.executionState.questions) }
    );

    if (generation !== this.generation) return this.cachedResult;

    const afterRead = readFileVersion(rolloutPath, version);
    if (generation !== this.generation) return this.cachedResult;
    if (fileWasReplaced(version, afterRead)) {
      // A rotation during an asynchronous read must never publish mixed state.
      this.generation++;
      this.resetCursor();
      throw new RolloutIdentityError('Rollout changed identity while being read; retrying.');
    }
    if (this.expectedId !== undefined && result.session?.id !== this.expectedId) {
      this.generation++;
      this.resetCursor();
      throw new RolloutIdentityError();
    }
    this.fileVersion = version;

    this.lastOffset = newOffset;
    this.runningCalls = runningCalls;
    this.executionState = executionState;

    if (wasTruncated) {
      this.cachedResult = null;
    }

    if (this.cachedResult) {
      // Merge compact tracking: accumulate each record kind separately, then
      // derive the displayed count as their max (paired records would double
      // the count if summed).
      result.compactTopLevelCount += this.cachedResult.compactTopLevelCount;
      result.compactEventCount += this.cachedResult.compactEventCount;
      result.compactCount = Math.max(
        result.compactTopLevelCount,
        result.compactEventCount
      );
      if (!result.lastCompactTime && this.cachedResult.lastCompactTime) {
        result.lastCompactTime = this.cachedResult.lastCompactTime;
      }

      result.tokenUsage = mergeTokenUsage(this.cachedResult.tokenUsage, result.tokenUsage);

      // Plans, limits and lifecycle snapshots are state, not per-batch events.
      // Preserve the previous value until a later record explicitly supersedes it.
      result.planProgress ??= this.cachedResult.planProgress;
      if (!result.rateLimits && this.cachedResult.rateLimits) {
        // Carry the observation time with the snapshot; a limits value whose
        // timestamp came from a different record cannot be compared for
        // freshness against another session's.
        result.rateLimits = this.cachedResult.rateLimits;
        result.rateLimitsAt = this.cachedResult.rateLimitsAt;
      }
      result.turnActivity ??= this.cachedResult.turnActivity;

      // Sticky: a bounded first read keeps every later incremental result
      // honest about its lower-bound counters.
      result.partialHistory ||= this.cachedResult.partialHistory;
      // Completeness only survives if every earlier pass was also complete: a
      // malformed line seen an hour ago could have been the state record this
      // pass did not find.
      result.runtimeStateComplete &&= this.cachedResult.runtimeStateComplete;

      result.lastToolActivityTime ??=
        this.cachedResult.lastToolActivityTime;
      result.lastAssistantMessageTime ??=
        this.cachedResult.lastAssistantMessageTime;
      result.lastEventTime ??= this.cachedResult.lastEventTime;

      mergeCounters(
        result.protocolHealth.unknownTopLevelTypes,
        this.cachedResult.protocolHealth.unknownTopLevelTypes
      );
      mergeCounters(
        result.protocolHealth.unknownResponseTypes,
        this.cachedResult.protocolHealth.unknownResponseTypes
      );
      mergeCounters(
        result.protocolHealth.unknownEventTypes,
        this.cachedResult.protocolHealth.unknownEventTypes
      );
      result.protocolHealth.malformedLines +=
        this.cachedResult.protocolHealth.malformedLines;
    }

    this.backlogSince = result.pendingBytes
      ? (this.cachedResult?.pendingBytes && this.backlogSince !== undefined ? this.backlogSince : Date.now())
      : undefined;
    this.cachedResult = result;
    return result;
  }

  /**
   * Force a full re-parse from the beginning
   */
  async fullParse(): Promise<RolloutParseResult | null> {
    this.generation++;
    this.resetCursor();
    return this.parse();
  }

  /**
   * Get the current cached result without re-parsing
   */
  getDiagnostics() {
    const pendingBytes = this.cachedResult?.pendingBytes ?? 0;
    const backlogMs = pendingBytes && this.backlogSince !== undefined ? Math.max(0, Date.now() - this.backlogSince) : 0;
    return { path: this.rolloutPath, offset: this.lastOffset, pendingBytes, backlogMs, generation: this.generation };
  }

  getCached(): RolloutParseResult | null {
    return this.cachedResult;
  }
}
