import { parsePlanSteps, planRequest, type PlanEvent } from './plan-updates.js';
import { questionEvent, type QuestionEvent } from './async-questions.js';
import * as fs from 'fs';
import {
  isReplayedEnd, isReplayedStart, isTurnStart, normalizeRolloutRecord, responseTurnId, turnTimestampMs,
  type TurnClock,
} from '../protocol/rollout-record.js';
import {
  type RolloutLine, type ResponseItemPayload, type EventMsgPayload, type SessionMetaPayload,
  type TurnContextPayload, type ToolCall, type RateLimitSnapshot, type TokenUsageInfo,
} from '../types.js';
import { MAX_JSONL_RECORD_BYTES, readCompleteJsonl } from '../utils/jsonl-tail.js';
import { openRegularFile } from '../utils/regular-file.js';
import {
  isRecord, analyzeToolCall, isToolCallPayload, isToolCallOutputPayload, parseToolCompletion,
} from '../protocol/tool-call.js';
import { retainRateLimitWindows } from './rate-limit-windows.js';
import {
  MAX_TOOL_CALL_ID_LENGTH, ToolTimeline, type ToolLedger, rememberFailure, sessionTitleFromMessage, parseTurnError, getMcpToolName,
  getMcpToolStatus, getMcpDurationMs, tokenUsageUpdate, mergeTokenUsage, type CommandEvidence,
  commandEvidence, recordCommandExecution, canObserveCommand, resolveActiveCall, closeToolCall,
} from './rollout-events.js';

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
export const historyQuestion = Symbol('question');
export const historyPlan = Symbol('plan');
export const historyCommand = Symbol('command');
export const historyTools = Symbol('tools');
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

interface HistoricalCall {
  id: string;
  request: RolloutLine;
  first?: CommandEvidence;
  failure?: CommandEvidence;
  stateOnly?: boolean;
}

interface HistoricalReadings extends ToolLedger {
  titleFound?: boolean;
  planCalls: Map<string, Buffer>;
  planCells: Set<string>;
  lastTurn?: TurnClock;
  maxRecentCalls: number;
  openTurn?: { id?: string; calls: Map<string, HistoricalCall>; recent: { id: string }[] };
  usage?: { info: TokenUsageInfo | null; timestamp: string };
  quota?: { limits: RateLimitSnapshot | null; timestamp: string };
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
  const receipt = !request && mcp ? readings.receipts?.get(id) : undefined;
  const end = turnTimestampMs(event?.completed_at) ?? Date.parse(record.timestamp);
  const duration = mcp && getMcpDurationMs(mcp);
  const start = request ? Date.parse(request.request.timestamp) : receipt?.timestamp.getTime() ?? end - (duration ?? 0);
  if (!terminal && !receipt && id.length <= MAX_TOOL_CALL_ID_LENGTH) {
    readings.receipts?.set(id, { timestamp: new Date(start) });
  }
  if (readings.timeline && !receipt) {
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
        readings.receipts = new Map();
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
      readings.receipts = undefined;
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
      source: meta.source, thread_source: meta.thread_source,
      forked_from_id: meta.forked_from_id, parent_thread_id: meta.parent_thread_id,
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
    const update = readings.usage && tokenUsageUpdate(payload, readings.lastTurn?.turnId);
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
  const title = !readings.titleFound && sessionTitleFromMessage(payload);
  if (title) {
    readings.titleFound = true;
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

/**
 * Stream the skipped byte range as bytes and JSON.parse only low-frequency
 * state records. Inspect short envelopes without materializing the remaining
 * transcript and tool output as JavaScript strings.
 */
async function readSkippedHistoryState(
  rolloutPath: string,
  fromOffset: number,
  toOffset: number,
  readings: HistoricalReadings,
  records: BatchRecord[]
): Promise<number> {
  if (toOffset <= fromOffset) return 0;
  let malformedLines = 0;
  let scannedBytes = 0;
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
      if (record) records.push(record);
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

  return malformedLines;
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
export async function readRolloutBatch(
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
  let tailHasQuota = false;
  for (const record of tail.records) {
    const event = record.payload as EventMsgPayload;
    if (record.type !== 'event_msg' || (event.type !== 'token_count' && event.type !== 'rate_limit')) continue;
    if (event.rate_limits) {
      // The spend control survives all window updates until an explicit
      // release. Two percentages alone do not supersede that part of history.
      tailHasQuota ||= event.rate_limits.primary?.used_percent != null &&
        event.rate_limits.secondary?.used_percent != null && event.rate_limits.spend_control_reached != null;
    }
    if (event.type === 'token_count') {
      hasTokenCount = true;
      // We have not recovered the preceding turn ID yet. A tagged reading
      // might belong to a replay, so only an untagged one can skip recovery.
      tailHasUsage ||= !event.turn_id && Boolean(event.info?.last_token_usage &&
        event.info.total_token_usage && event.info.model_context_window != null);
    }
    if (tailHasUsage && tailHasQuota) break;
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
    quota: tailHasQuota ? undefined : { limits: null, timestamp: '' },
  };
  // One ordered recovery buffer. A long history must not be copied again
  // to prepend the header or append the live tail.
  const records: BatchRecord[] = [];
  for (const record of head.records) {
    const recovered = recoverHistoryStateRecord(record, records, readings);
    if (recovered) records.push(recovered);
  }
  // Both the head and the skipped-state scan recover the first prompt; a
  // large injected preamble must not turn a follow-up into the title.
  const malformed = await readSkippedHistoryState(
    rolloutPath,
    head.nextOffset,
    tail.recordsStartOffset,
    readings,
    records
  );
  if (readings.openTurn) {
    for (const { request, id, first, failure, stateOnly } of readings.openTurn.calls.values()) {
      if (stateOnly) {
        if (readings.timeline) readings.timeline.partial = true;
        continue;
      }
      records.push(request);
      if (first) records.push({ [historyCommand]: first, id });
      if (failure) records.push({ [historyCommand]: failure, id });
    }
  }
  records.push({ [historyTools]: {
    turn: readings.turn, timeline: readings.timeline, failures: readings.failures, receipts: readings.receipts,
  } });
  if (readings.usage?.info) {
    records.push({ timestamp: readings.usage.timestamp, type: 'event_msg',
      payload: { type: 'token_count', info: readings.usage.info } });
  }
  if (readings.quota?.limits) {
    records.push({ timestamp: readings.quota.timestamp, type: 'event_msg',
      payload: { type: 'rate_limit', rate_limits: readings.quota.limits } });
  }

  const historyRecords = records.length;
  for (const record of tail.records) records.push(record);
  return {
    historyRecords, records,
    nextOffset: tail.nextOffset,
    pendingBytes: tail.pendingBytes,
    hasMore: tail.hasMore,
    // The file did not shrink; this span was bounded deliberately.
    truncated: false,
    malformedLines:
      head.malformedLines + malformed + tail.malformedLines,
    partialHistory: true,
  };
}
