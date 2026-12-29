import {
  agentActionKind, asRecord, AGENT_ACTIVITY_KINDS, isReplayedEnd, isReplayedStart, isTurnStart,
  parseRfc3339Ms, responseTurnId, turnTimestampMs, type JsonRecord, type TurnClock,
} from '../protocol/rollout-record.js';
import { type AgentActivity, type AgentActivityRow, type AgentDisplayStatus } from '../types.js';
import { JsonlRecordValidationError } from '../utils/jsonl-tail.js';
import { sanitizeDisplayText } from '../utils/display-text.js';

export interface AgentSpawnSeed {
  eventId: string;
  occurredAtMs: number;
  childThreadId: string;
  agentPath: string;
}

export type AgentLifecycle = 'starting' | 'running' | 'idle';
// A spawn is provisional until the child writes its first local turn. This
// budget is independent of the configurable timeout for an actual turn.
const STARTUP_GRACE_MS = 120_000;
type AgentTreeEntry = NonNullable<AgentActivity['tree']>[number];

export interface AgentState {
  threadId: string;
  parentThreadId: string;
  agentPath: string;
  label: string;
  lifecycle: AgentLifecycle;
  startupClosed?: boolean;
  activeTurnId: string | null;
  startedAtMs: number | null;
  terminalTurn?: TurnClock;
  lastAction?: AgentTreeEntry['lastAction'];
  toolName?: string;
  pendingTools?: ReadonlyMap<string, string>;
  lastCompleteLocalRecordAtMs: number | null;
  trackingError: string | null;
}

export interface DeriveAgentActivityOptions {
  rootThreadId: string;
  nodes: Iterable<AgentState>;
  nowMs: number;
  inactivityTimeoutMs: number;
  rootTrackingError?: boolean;
}

function requireIdentity(value: unknown, fieldName: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new JsonlRecordValidationError(
      `Invalid agent spawn activity: ${fieldName} must be a non-empty string.`
    );
  }

  return value;
}

function requireOccurredAtMs(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new JsonlRecordValidationError(
      'Invalid agent spawn activity: occurredAtMs must be a positive number.'
    );
  }

  return value;
}

function createAgentSpawnSeed(
  eventId: unknown,
  occurredAtMs: unknown,
  childThreadId: unknown,
  agentPath: unknown
): AgentSpawnSeed {
  return {
    eventId: requireIdentity(eventId, 'eventId'),
    occurredAtMs: requireOccurredAtMs(occurredAtMs),
    childThreadId: requireIdentity(childThreadId, 'childThreadId'),
    agentPath: requireIdentity(agentPath, 'agentPath'),
  };
}

function agentPathLeaf(agentPath: string): string {
  const label = agentPath.slice(agentPath.lastIndexOf('/') + 1);
  return requireIdentity(label, 'agentPath leaf');
}

export function createAgentState(
  seed: AgentSpawnSeed,
  parentThreadId: string
): AgentState {
  return {
    threadId: requireIdentity(seed.childThreadId, 'childThreadId'),
    parentThreadId: requireIdentity(parentThreadId, 'parentThreadId'),
    agentPath: requireIdentity(seed.agentPath, 'agentPath'),
    label: agentPathLeaf(seed.agentPath),
    lifecycle: 'starting',
    activeTurnId: null,
    startedAtMs: requireOccurredAtMs(seed.occurredAtMs),
    lastCompleteLocalRecordAtMs: null,
    trackingError: null,
  };
}

function requireRecordTimestampMs(record: JsonRecord): number {
  const ms = parseRfc3339Ms(record.timestamp);
  if (ms === undefined) {
    throw new JsonlRecordValidationError(
      'Invalid agent lifecycle record: timestamp must be a valid RFC3339 date-time string.'
    );
  }
  return ms;
}

function requireTurnId(value: unknown, eventType: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new JsonlRecordValidationError(
      `Invalid agent lifecycle record: ${eventType}.turn_id must be a non-empty string.`
    );
  }

  return value;
}

function startedAtMs(payload: JsonRecord, recordTimestampMs: number): number {
  if (payload.started_at === null || payload.started_at === undefined) {
    return recordTimestampMs;
  }

  const ms = turnTimestampMs(payload.started_at);
  if (ms === undefined) {
    throw new JsonlRecordValidationError(
      'Invalid agent lifecycle record: started_at must be integer Unix seconds, a date-time string, or null.'
    );
  }
  return ms;
}

function clearActiveTurn(state: AgentState, endedAtMs: number): AgentState {
  return {
    ...state,
    lifecycle: 'idle',
    terminalTurn: { turnId: state.activeTurnId ?? undefined, startedAtMs: state.startedAtMs ?? undefined, endedAtMs },
    lastAction: 'completed', toolName: undefined, pendingTools: undefined,
    activeTurnId: null,
    startedAtMs: null,
    lastCompleteLocalRecordAtMs: null,
  };
}

function safeToolName(value: unknown): string | undefined {
  return typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,80}$/.test(value)
    ? sanitizeDisplayText(value, 80) : undefined;
}

function agentToolName(payload: JsonRecord): string | undefined {
  const invocation = asRecord(payload.invocation);
  const server = safeToolName(invocation?.server);
  const tool = safeToolName(invocation?.tool);
  if (server && tool) return `${server}/${tool}`;
  if (payload.type === 'tool_search_call' || payload.type === 'tool_search_output') return 'tool_search';
  return safeToolName(payload.name);
}

export function reduceAgentLifecycleRecord(
  state: AgentState,
  record: unknown
): AgentState {
  const entry = asRecord(record);
  if (!entry) {
    throw new JsonlRecordValidationError('Invalid agent lifecycle record: expected a JSON object.');
  }

  const recordTimestampMs = requireRecordTimestampMs(entry);
  const payload = asRecord(entry.payload);
  if (entry.type === 'event_msg' && !payload) {
    throw new JsonlRecordValidationError(
      'Invalid agent lifecycle record: event_msg.payload must be a JSON object.'
    );
  }

  const event = entry.type === 'event_msg' ? payload : null;
  if (event && isTurnStart(event.type)) {
    const turnId = requireTurnId(event.turn_id, event.type);
    const start = startedAtMs(event, recordTimestampMs);
    const previous = state.lifecycle === 'running'
      ? { turnId: state.activeTurnId ?? undefined, startedAtMs: state.startedAtMs ?? undefined }
      : state.terminalTurn;
    if (isReplayedStart(turnId, start, previous)) return state;
    return {
      ...state,
      lifecycle: 'running',
      activeTurnId: turnId,
      terminalTurn: undefined,
      lastAction: 'started', toolName: undefined, pendingTools: undefined,
      startedAtMs: start,
      lastCompleteLocalRecordAtMs: recordTimestampMs,
    };
  }
  if (event?.type === 'task_complete' || event?.type === 'turn_aborted') {
    const turnId = event.type === 'turn_aborted' && event.turn_id == null
      ? null : requireTurnId(event.turn_id, event.type);
    if (state.lifecycle !== 'running' || (turnId && turnId !== state.activeTurnId)) return state;
    if (isReplayedEnd(state.startedAtMs ?? undefined, event.completed_at, recordTimestampMs)) return state;
    return clearActiveTurn(state, turnTimestampMs(event.completed_at) ?? recordTimestampMs);
  }

  const recordTurnId = entry.type === 'response_item' && payload ? responseTurnId(payload) : payload?.turn_id;
  if (state.lifecycle !== 'running' ||
      (typeof recordTurnId === 'string' && recordTurnId !== state.activeTurnId) ||
      (state.lastCompleteLocalRecordAtMs !== null && recordTimestampMs < state.lastCompleteLocalRecordAtMs)) return state;
  const lastAction = agentActionKind(entry.type, payload);
  if (!lastAction && recordTimestampMs === state.lastCompleteLocalRecordAtMs) return state;
  const next = { ...state, lastCompleteLocalRecordAtMs: recordTimestampMs };
  if (!lastAction || !payload) return next;
  next.lastAction = lastAction;
  next.toolName = undefined;
  if (lastAction === 'tool-call' || lastAction === 'tool-result') {
    const id = payload.call_id ?? payload.id;
    next.toolName = agentToolName(payload);
    if (typeof id === 'string' && id && id.length <= 512) {
      const pending = new Map(state.pendingTools);
      if (lastAction === 'tool-call') {
        if (next.toolName) pending.set(id, next.toolName);
        // Bound incomplete or dropped receipts without displaying arguments.
        if (pending.size > 32) pending.delete(pending.keys().next().value!);
      } else {
        next.toolName ??= pending.get(id);
        pending.delete(id);
      }
      next.pendingTools = pending.size ? pending : undefined;
    }
  }
  return next;
}

export function isRunningVisible(
  state: AgentState,
  nowMs: number,
  inactivityTimeoutMs: number
): boolean {
  return (
    state.lifecycle === 'running' &&
    state.lastCompleteLocalRecordAtMs !== null &&
    nowMs - state.lastCompleteLocalRecordAtMs < inactivityTimeoutMs
  );
}

type VisibleAgentState =
  | { status: 'tracking-error' }
  | { status: 'starting' | 'running'; startedAtMs: number };

export function visibleAgentState(
  state: AgentState,
  nowMs: number,
  inactivityTimeoutMs: number
): VisibleAgentState | null {
  if (state.trackingError !== null) {
    return { status: 'tracking-error' };
  }

  if (state.lifecycle === 'starting') {
    if (state.startedAtMs === null) {
      throw new Error('Invalid starting agent state: startedAtMs is required.');
    }
    if (state.startupClosed || nowMs - state.startedAtMs >= STARTUP_GRACE_MS) return null;
    return { status: 'starting', startedAtMs: state.startedAtMs };
  }

  if (isRunningVisible(state, nowMs, inactivityTimeoutMs)) {
    if (state.startedAtMs === null) {
      throw new Error('Invalid running agent state: startedAtMs is required.');
    }
    return { status: 'running', startedAtMs: state.startedAtMs };
  }

  return null;
}

export function deriveAgentActivity({
  rootThreadId,
  nodes,
  nowMs,
  inactivityTimeoutMs,
  rootTrackingError = false,
}: DeriveAgentActivityOptions): AgentActivity {
  const updatedAt = new Date(nowMs);
  if (rootTrackingError) {
    return {
      rows: [],
      activeAgentCount: 0,
      visibleAgentCount: 0,
      rootTrackingError: true,
      updatedAt,
    };
  }

  const childrenByParent = new Map<string, AgentState[]>();
  for (const node of nodes) {
    const siblings = childrenByParent.get(node.parentThreadId);
    if (siblings) {
      siblings.push(node);
    } else {
      childrenByParent.set(node.parentThreadId, [node]);
    }
  }

  const rows: AgentActivityRow[] = [];
  const tree: AgentTreeEntry[] = [];
  let activeAgentCount = 0;
  let visibleAgentCount = 0;
  const visited = new Set([rootThreadId]);
  for (const directChild of childrenByParent.get(rootThreadId) ?? []) {
    if (visited.has(directChild.threadId)) continue;
    // Preorder, without recursion. The reverse pass can then mark just the
    // idle ancestors needed to connect visible descendants to the root.
    const subtree: { node: AgentState; depth: number; parent: number;
      visible: VisibleAgentState | null; keep: boolean }[] = [];
    const stack = [{ node: directChild, depth: 0, parent: -1 }];
    visited.add(directChild.threadId);
    while (stack.length) {
      const frame = stack.pop()!;
      const visible = visibleAgentState(frame.node, nowMs, inactivityTimeoutMs);
      const parent = subtree.length;
      subtree.push({ ...frame, visible, keep: !!visible });
      const children = childrenByParent.get(frame.node.threadId) ?? [];
      for (let index = children.length - 1; index >= 0; index--) {
        const child = children[index];
        if (visited.has(child.threadId)) continue;
        visited.add(child.threadId);
        stack.push({ node: child, depth: frame.depth + 1, parent });
      }
    }

    let hasError = false;
    let hasRunning = false;
    let oldestStartedAtMs: number | null = null;
    let latestActivityMs = -Infinity;
    let activeDescendantCount = 0;
    let subtreeVisibleCount = 0;

    for (let index = subtree.length - 1; index >= 0; index--) {
      const { node, visible, keep, parent } = subtree[index];
      if (keep && parent >= 0) subtree[parent].keep = true;
      if (!visible) {
        continue;
      }

      subtreeVisibleCount++;
      if (visible.status === 'tracking-error') {
        hasError = true;
        continue;
      }

      activeAgentCount++;
      if (index > 0) {
        activeDescendantCount++;
      }
      if (visible.status === 'running') {
        hasRunning = true;
      }
      latestActivityMs = Math.max(latestActivityMs, node.lastCompleteLocalRecordAtMs ?? visible.startedAtMs);
      oldestStartedAtMs =
        oldestStartedAtMs === null
          ? visible.startedAtMs
          : Math.min(oldestStartedAtMs, visible.startedAtMs);
    }

    if (subtreeVisibleCount === 0) {
      continue;
    }

    for (const { node, depth, visible, keep } of subtree) {
      if (!keep) continue;
      const status = visible?.status ?? 'idle';
      const startedAt = visible && 'startedAtMs' in visible ? visible.startedAtMs : undefined;
      const lastAt = node.lastCompleteLocalRecordAtMs ?? node.terminalTurn?.endedAtMs ?? startedAt;
      tree.push({
        threadId: node.threadId, parentThreadId: node.parentThreadId, depth, status,
        label: sanitizeDisplayText(node.label, 80) ?? '?',
        lastAction: node.lastAction ?? (status === 'starting' ? 'started' : undefined),
        toolName: node.toolName,
        elapsedStartedAt: startedAt === undefined ? undefined : new Date(startedAt),
        lastActivityAt: lastAt == null ? undefined : new Date(lastAt),
      });
    }

    visibleAgentCount += subtreeVisibleCount;
    const status: AgentDisplayStatus = hasError
      ? 'tracking-error'
      : hasRunning
        ? 'running'
        : 'starting';
    const row: AgentActivityRow = {
      threadId: directChild.threadId,
      agentPath: directChild.agentPath,
      label: directChild.label,
      status,
      activeDescendantCount,
    };
    if (oldestStartedAtMs !== null) {
      row.elapsedStartedAt = new Date(oldestStartedAtMs);
      row.lastActivityAt = new Date(latestActivityMs);
    }
    rows.push(row);
  }

  return {
    rows,
    tree,
    activeAgentCount,
    visibleAgentCount,
    rootTrackingError: false,
    updatedAt,
  };
}

function isStartedActivityKind(value: unknown): boolean {
  if (value === 'started') {
    return true;
  }

  // 0.157.1 also emits a parent-side completion marker. The child's own
  // lifecycle records remain authoritative; this does not register a spawn.
  if (typeof value === 'string' && AGENT_ACTIVITY_KINDS.has(value)) {
    return false;
  }

  throw new JsonlRecordValidationError(
    'Invalid agent spawn activity: kind must be "started", "interacted", "interrupted", or "completed".'
  );
}

export function normalizeAgentSpawnSeed(record: unknown,
  onClosed?: (id: string, agentPath: string, at: number) => void
): AgentSpawnSeed | null {
  const entry = asRecord(record);
  if (entry?.type !== 'event_msg') {
    return null;
  }

  const payload = asRecord(entry.payload);
  if (!payload) return null;
  const legacy = payload.type === 'sub_agent_activity';
  const item = legacy ? payload : payload.type === 'item_completed' ? asRecord(payload.item) : null;
  if (!item || (!legacy && item.type !== 'SubAgentActivity')) return null;
  const at = legacy ? payload.occurred_at_ms : payload.completed_at_ms;
  if (!isStartedActivityKind(item.kind)) {
    // Only a matching, dated parent marker may withdraw an unconfirmed
    // start. Child turn records and any live descendants remain authoritative.
    if ((item.kind === 'completed' || item.kind === 'interrupted') &&
        typeof item.agent_thread_id === 'string' && typeof item.agent_path === 'string' &&
        typeof at === 'number' && Number.isFinite(at)) {
      onClosed?.(item.agent_thread_id, item.agent_path, at);
    }
    return null;
  }

  return createAgentSpawnSeed(
    legacy ? item.event_id : item.id,
    at,
    item.agent_thread_id,
    item.agent_path
  );
}
