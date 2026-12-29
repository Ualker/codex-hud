import type { AuxiliaryThread, ResponseItemPayload, RolloutLine } from '../types.js';
export type JsonRecord = Record<string, unknown>;

// Codex can persist both /fork and /side. A forked_from_id alone does
// not tell us whether this thread can own the foreground pane.
export function auxiliaryThread(threadSource: unknown, source?: unknown): AuxiliaryThread | undefined {
  if (threadSource === 'subagent' || (source && typeof source === 'object' && 'subagent' in source)) return 'subagent';
  if (threadSource === 'tui_side_chat') return threadSource;
}

export function isTurnStart(type: unknown): type is 'task_started' | 'turn_started' {
  return type === 'task_started' || type === 'turn_started';
}

/** Date.parse also accepts ambiguous strings and normalizes impossible leap days. */
export function parseRfc3339Ms(value: unknown): number | undefined {
  if (typeof value !== 'string') return;
  const match = /^(\d{4})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
  if (!match) return;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth[month - 1]) return;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

/** Codex uses both Unix seconds and date-time strings for lifecycle fields. */
export function turnTimestampMs(value: unknown): number | undefined {
  if (typeof value !== 'number') return parseRfc3339Ms(value);
  if (!Number.isSafeInteger(value)) return;
  const ms = value * 1000;
  return Number.isFinite(new Date(ms).getTime()) ? ms : undefined;
}

export interface TurnClock {
  turnId?: string;
  startedAtMs?: number;
  endedAtMs?: number;
}

/** A replay cannot displace a newer turn. A later start may legitimately reuse its ID. */
export function isReplayedStart(turnId: string | undefined, startedAtMs: number, previous?: TurnClock): boolean {
  if (!turnId || !previous) return false;
  if (previous.startedAtMs != null && startedAtMs < previous.startedAtMs) return true;
  return turnId === previous.turnId && (startedAtMs === previous.startedAtMs ||
    (previous.endedAtMs != null && startedAtMs < previous.endedAtMs));
}

/** A later start can legitimately reuse a turn ID. Once IDs match, the
 * terminal must still belong to this instance. Integer completed_at has
 * only second precision; use the envelope to disambiguate that second. */
export function isReplayedEnd(startedAtMs: number | undefined, completedAt: unknown, timestampMs: number): boolean {
  if (startedAtMs === undefined) return false;
  const end = turnTimestampMs(completedAt);
  if (end === undefined || (typeof completedAt === 'number' && end === Math.floor(startedAtMs / 1000) * 1000)) {
    return timestampMs < startedAtMs;
  }
  return end < startedAtMs;
}

export function asRecord(value: unknown): JsonRecord | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as JsonRecord : null;
}

export function responseTurnId(item: ResponseItemPayload | JsonRecord): string | undefined {
  const id = asRecord(item)?.turn_id ?? asRecord(item.internal_chat_message_metadata_passthrough)?.turn_id;
  return typeof id === 'string' ? id : undefined;
}

/** Shared by live agent replay and the worker's compact activity projection. */
export function agentActionKind(type: unknown, payload: JsonRecord | null) {
  if (type === 'event_msg') {
    switch (payload?.type) {
      case 'agent_reasoning': return 'thinking';
      case 'agent_message': return 'responding';
      case 'mcp_tool_call_begin': return 'tool-call';
      case 'mcp_tool_call_end': return 'tool-result';
    }
  } else if (type === 'response_item') {
    switch (payload?.type) {
      case 'reasoning': return 'thinking';
      case 'message': return payload.role === 'assistant' ? 'responding' : undefined;
      case 'function_call':
      case 'custom_tool_call':
      case 'tool_search_call': return 'tool-call';
      case 'function_call_output':
      case 'custom_tool_call_output':
      case 'tool_search_output': return 'tool-result';
    }
  }
}

/** Keep text blocks separate so a quoted answer cannot join unrelated attachments. */
export function messageTexts({ content }: ResponseItemPayload): string[] {
  if (typeof content === 'string') return [content];
  return (content ?? []).map(block => block.text ?? '');
}

function stringFields(record: JsonRecord, keys: string[]): boolean {
  return keys.every(key => record[key] == null || typeof record[key] === 'string');
}

function nonNegativeNumbers(record: JsonRecord, keys: string[]): boolean {
  return keys.every(key => record[key] == null ||
    (typeof record[key] === 'number' && Number.isFinite(record[key]) && record[key] >= 0));
}

/** Only validate fields the HUD consumes; keep unknown protocol additions. */
export function validRateLimits(value: unknown): boolean {
  const limits = asRecord(value);
  if (!limits || !stringFields(limits, ['limit_id', 'limit_name', 'plan_type', 'rate_limit_reached_type'])) return false;
  if (limits.spend_control_reached != null && typeof limits.spend_control_reached !== 'boolean') return false;
  for (const key of ['primary', 'secondary']) {
    if (limits[key] == null) continue;
    const window = asRecord(limits[key]);
    if (!window || !nonNegativeNumbers(window, ['used_percent', 'window_minutes', 'resets_at', 'windowObservedAtMs'])) return false;
  }
  return true;
}

function validTokenInfo(value: unknown): boolean {
  const info = asRecord(value);
  if (!info || !nonNegativeNumbers(info, ['model_context_window'])) return false;
  for (const key of ['last_token_usage', 'total_token_usage']) {
    if (info[key] == null) continue;
    const usage = asRecord(info[key]);
    if (!usage || !nonNegativeNumbers(usage, [
      'input_tokens', 'cached_input_tokens', 'output_tokens', 'reasoning_output_tokens', 'total_tokens',
    ])) return false;
  }
  return true;
}

function textBlocks(value: unknown): boolean {
  return Array.isArray(value) && value.every(block => {
    const record = asRecord(block);
    return record !== null && stringFields(record, ['type', 'text']);
  });
}

function validSettings(value: unknown): boolean {
  const settings = asRecord(value);
  if (!settings || !stringFields(settings, [
    'model', 'model_provider_id', 'reasoning_effort', 'effort',
    'sandbox_mode', 'service_tier',
  ])) return false;
  for (const key of ['sandbox_policy', 'permission_profile']) {
    if (settings[key] != null) {
      const policy = asRecord(settings[key]);
      if (!policy || !stringFields(policy, ['type'])) return false;
    }
  }
  if (settings.collaboration_mode != null) {
    const collaboration = asRecord(settings.collaboration_mode);
    if (!collaboration || (collaboration.settings != null && !validSettings(collaboration.settings))) return false;
  }
  return true;
}

/** Validate fields we consume; unknown kinds/fields survive for drift diagnostics. */
function validPayload(type: string, payload: JsonRecord): boolean {
  if (type === 'session_meta') {
    return typeof payload.id === 'string' && payload.id.length > 0 && typeof payload.cwd === 'string' &&
      stringFields(payload, ['timestamp', 'cli_version', 'model_provider', 'forked_from_id', 'parent_thread_id', 'agent_path']) &&
      (payload.git == null || (asRecord(payload.git) !== null &&
        stringFields(payload.git as JsonRecord, ['branch', 'commit_hash'])));
  }
  if (type === 'turn_context') return validSettings(payload);
  if (type === 'response_item') {
    if (!stringFields(payload, ['name', 'call_id', 'id', 'role', 'status', 'execution'])) return false;
    if (payload.type === 'custom_tool_call' && payload.input !== undefined && typeof payload.input !== 'string') return false;
    if (payload.type === 'configuration_update' && payload.reasoning != null) {
      const reasoning = asRecord(payload.reasoning);
      if (!reasoning || !stringFields(reasoning, ['effort'])) return false;
    }
    if (['message', 'agent_message'].includes(String(payload.type)) && payload.content != null &&
      typeof payload.content !== 'string' && !textBlocks(payload.content)) return false;
    if (payload.output != null && typeof payload.output !== 'string') {
      if (Array.isArray(payload.output)) return textBlocks(payload.output);
      const output = asRecord(payload.output);
      if (!output ||
        (output.content_items != null && !textBlocks(output.content_items))) return false;
    }
  }
  if (type === 'event_msg') {
    if (!stringFields(payload, ['turn_id', 'call_id'])) return false;
    for (const key of ['started_at', 'completed_at']) {
      if (payload[key] != null && typeof payload[key] !== 'string' && typeof payload[key] !== 'number') return false;
    }
    if (payload.thread_settings != null && !validSettings(payload.thread_settings)) return false;
    for (const key of ['info', 'rate_limits', 'invocation', 'duration']) {
      if (payload[key] != null && !asRecord(payload[key])) return false;
    }
    if (payload.type === 'token_count' && payload.info != null && !validTokenInfo(payload.info)) return false;
    if (payload.rate_limits != null && !validRateLimits(payload.rate_limits)) return false;
    if (!nonNegativeNumbers(payload, ['model_context_window'])) return false;
  }
  return true;
}

/** Shared envelope and consumed-field guard. Invalid committed records can be skipped. */
export function normalizeRolloutRecord(value: unknown): RolloutLine | null {
  const entry = asRecord(value);
  if (!entry || typeof entry.type !== 'string' || !entry.type ||
    typeof entry.timestamp !== 'string' ||
    (parseRfc3339Ms(entry.timestamp) === undefined &&
      (!Number.isFinite(Date.parse(entry.timestamp)) || /^\d{4}-\d{2}-\d{2}T/.test(entry.timestamp))))
    return null;
  if (['session_meta', 'turn_context', 'event_msg', 'response_item'].includes(entry.type)) {
    const payload = asRecord(entry.payload);
    if (!payload)
      return null;
    if (['event_msg', 'response_item'].includes(entry.type) &&
      (typeof payload.type !== 'string' || !payload.type))
      return null;
    if (!validPayload(entry.type, payload)) return null;
  }
  return entry as unknown as RolloutLine;
}
export const AGENT_ACTIVITY_KINDS = new Set(['started', 'interacted', 'interrupted', 'completed']);
export const KNOWN_TOP_LEVEL_TYPES = new Set([
  'session_meta',
  'response_item',
  'event_msg',
  'turn_context',
  'compacted',
  'world_state',
  // codex-cli 0.153+ persists each model response's token usage as its own
  // record (usage / turn_token_usage / thread_token_usage). It lands 1:1
  // beside the token_count event this parser already consumes, with the same
  // figures and without rate_limits or the context window, so it is
  // known-and-ignored rather than protocol drift.
  'token_usage_record',
  // Observed in codex-cli 0.157.1 beside response_item/agent_message.
  // The trigger_turn flag is delivery metadata, not a turn lifecycle event.
  'inter_agent_communication_metadata',
]);
export const KNOWN_RESPONSE_TYPES = new Set([
  'message',
  // Inter-agent input (author/recipient/content), observed in 0.157.1.
  // Unlike event_msg/agent_message, it is not this agent replying to the user.
  'agent_message',
  'reasoning',
  'function_call',
  'function_call_output',
  'custom_tool_call',
  'custom_tool_call_output',
  'tool_search_call',
  'tool_search_output',
  // Observed in codex-cli 0.164.0: dynamically supplied tool definitions,
  // not invocations, tool results, or turn lifecycle changes.
  'additional_tools',
  // Observed in codex-cli 0.165.0: reasoning settings, not tool/turn activity.
  'configuration_update',
]);
export const KNOWN_EVENT_TYPES = new Set([
  'plan_update',
  'token_count',
  'rate_limit',
  'context_compacted',
  'turn_started',
  'task_started',
  'task_complete',
  'turn_aborted',
  'agent_reasoning',
  'agent_message',
  'user_message',
  'thread_settings_applied',
  // codex-cli 0.154 /goal state updates do not change turn or token state.
  'thread_goal_updated',
  'mcp_tool_call_begin',
  'mcp_tool_call_end',
  // Known low-signal event kinds intentionally ignored by the HUD.
  'patch_apply_begin',
  'patch_apply_end',
  'exec_command_begin',
  'exec_command_end',
  'view_image_tool_call',
  'web_search_begin',
  'web_search_end',
  // codex-cli 0.147+ unified thread-item stream: completed items
  // (AgentMessage/CommandExecution/Reasoning/UserMessage/...) duplicate the
  // response_item records this parser already consumes; SubAgentActivity
  // variants are consumed by the agent-activity collector.
  'item_completed',
  // Subagent spawn markers, consumed by the agent-activity collector.
  'sub_agent_activity',
]);
