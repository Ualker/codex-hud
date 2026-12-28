import { basename } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { AgentScanRequest, AgentScanResult } from './agent-jsonl-worker.js';
import { parseRolloutFilename } from './rollout-discovery.js';
import {
  agentActionKind, asRecord, AGENT_ACTIVITY_KINDS, isReplayedEnd, isReplayedStart, isTurnStart, parseRfc3339Ms, responseTurnId, turnTimestampMs,
  type JsonRecord, type TurnClock,
} from '../protocol/rollout-record.js';
import type {
  AgentActivity,
  AgentActivityRow,
  AgentDisplayStatus,
} from '../types.js';
import {
  findRolloutByThreadId,
  type SessionFile,
} from './session-finder.js';
import {
  InvalidJsonlRecord, JsonlReadError, JsonlRecordValidationError, scanCompleteJsonl,
} from '../utils/jsonl-tail.js';
import { logHudError } from '../utils/hud-log.js';
import { sanitizeDisplayText } from '../utils/display-text.js';
import { readFileVersion, fileWasReplaced, sameFileVersion, type FileVersion } from '../utils/file-version.js';

export const AGENT_INACTIVITY_TIMEOUT_ENV =
  'CODEX_HUD_AGENT_INACTIVITY_TIMEOUT_MS';
export const DEFAULT_AGENT_INACTIVITY_TIMEOUT_MS = 900_000;

export interface AgentSpawnSeed {
  eventId: string;
  occurredAtMs: number;
  childThreadId: string;
  agentPath: string;
}

export type AgentLifecycle = 'starting' | 'running' | 'idle';
type AgentTreeEntry = NonNullable<AgentActivity['tree']>[number];

export interface AgentState {
  threadId: string;
  parentThreadId: string;
  agentPath: string;
  label: string;
  lifecycle: AgentLifecycle;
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
  nodes: readonly AgentState[];
  nowMs: number;
  inactivityTimeoutMs: number;
  rootTrackingError?: boolean;
}

export function parseAgentInactivityTimeoutMs(raw: string | undefined): number {
  if (raw === undefined) {
    return DEFAULT_AGENT_INACTIVITY_TIMEOUT_MS;
  }

  const value = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(
      `${AGENT_INACTIVITY_TIMEOUT_ENV} must be a positive integer in milliseconds.`
    );
  }

  return value;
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

function visibleAgentState(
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

export function normalizeAgentSpawnSeed(record: unknown): AgentSpawnSeed | null {
  const entry = asRecord(record);
  if (entry?.type !== 'event_msg') {
    return null;
  }

  const payload = asRecord(entry.payload);
  if (payload?.type === 'sub_agent_activity') {
    if (!isStartedActivityKind(payload.kind)) {
      return null;
    }

    return createAgentSpawnSeed(
      payload.event_id,
      payload.occurred_at_ms,
      payload.agent_thread_id,
      payload.agent_path
    );
  }

  if (payload?.type !== 'item_completed') {
    return null;
  }

  const item = asRecord(payload.item);
  if (item?.type !== 'SubAgentActivity') {
    return null;
  }

  if (!isStartedActivityKind(item.kind)) {
    return null;
  }

  return createAgentSpawnSeed(
    item.id,
    payload.completed_at_ms,
    item.agent_thread_id,
    item.agent_path
  );
}

export type RolloutResolver = (
  threadId: string,
  sinceMs?: number
) => SessionFile | null;
export type TrackingErrorLogger = (message: string) => void;

export interface AgentActivityCollectorOptions {
  inactivityTimeoutMs: number;
  resolveRollout?: RolloutResolver;
  logError?: TrackingErrorLogger;
  /** Tracking-error retry backoff bounds; 0 disables the backoff (tests). */
  trackingErrorRetryMinMs?: number;
  trackingErrorRetryMaxMs?: number;
  /** Idle-node fallback; watcher changes bypass this interval. */
  idleCheckIntervalMs?: number;
}

interface PendingFork {
  path: string;
  version: FileVersion;
  turnIds: Set<string>;
}

interface RootTracker {
  session: SessionFile;
  offset: number;
  lastObservedVersion: FileVersion | null;
  physicalTurnIds: Set<string>;
  canonicalValidated: boolean;
  forkedFromId: string | null;
  pendingFork?: PendingFork;
  invalidSource?: {
    path: string; version: FileVersion; rootVersion: FileVersion;
    error: InvalidJsonlRecord; retryAtMs: number; backoffMs: number;
  };
  trackingError: string | null;
  needsReplay: boolean;
  invalidRecord?: { error: InvalidJsonlRecord; version?: FileVersion };
}

interface TrackedAgentNode extends AgentState {
  /** The date directory is fixed at spawn, even after a later turn starts. */
  readonly spawnedAtMs: number;
  rolloutPath: string | null;
  offset: number;
  physicalTurnIds: Set<string>;
  canonicalValidated: boolean;
  localBoundaryFound: boolean;
  lastObservedVersion: FileVersion | null;
  nextCheckAtMs: number;
  /** Tracking-error retry backoff so failing nodes do not rescan every cycle. */
  nextRetryAtMs: number;
  retryBackoffMs: number;
  invalidRecord?: {
    error: InvalidJsonlRecord;
    file: string;
    version: FileVersion;
    // Append mutates the same set. A new turn or a replacement can change
    // whether the offending record belongs to this child.
    parentTurns: Set<string>;
    parentTurnCount: number;
  };
}

// Tracking-error retries start at 1s and cap at 10s between attempts.
const MIN_TRACKING_RETRY_MS = 1000;
const MAX_TRACKING_RETRY_MS = 10_000;
// Chokidar coalesces changes to the same file for 50 ms.
const COALESCED_WRITE_RECHECK_MS = 100;

// Rollout files never predate their thread's spawn by more than this slack
// (covers timezone-vs-UTC drift in date directories plus clock skew).
const ROLLOUT_RESOLVE_SLACK_MS = 48 * 60 * 60 * 1000;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isMissingFileError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error &&
    'code' in error &&
    error.code === 'ENOENT';
}

function requireCanonicalSessionMeta(
  records: readonly unknown[],
  expectedId: string,
  context: string
): JsonRecord {
  const entry = asRecord(records[0]);
  const payload = entry?.type === 'session_meta' ? asRecord(entry.payload) : null;
  if (!payload) {
    throw new Error(`${context} first complete record must be canonical SessionMeta.`);
  }

  if (payload.id !== expectedId) {
    throw new Error(
      `${context} canonical SessionMeta id mismatch: expected ${expectedId}, received ${String(payload.id)}.`
    );
  }

  return payload;
}

function optionalNonEmptyString(
  value: unknown,
  fieldName: string
): string | null {
  if (value === undefined || value === null) {
    return null;
  }

  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${fieldName} must be a non-empty string when present.`);
  }

  return value;
}

// A fork may copy any prefix of the source, including its very first turn.
// Stage just the new identities so appends do not clone a long session's set.
function collectPhysicalTurnId(record: unknown, turnIds: Set<string>): string | undefined {
  const entry = asRecord(record);
  if (entry?.type !== 'event_msg') return;
  const payload = asRecord(entry.payload);
  if (!payload || typeof payload.turn_id !== 'string' || !payload.turn_id.trim()) return;
  const start = isTurnStart(payload.type);
  if (start || payload.type === 'task_complete' || payload.type === 'turn_aborted') {
    turnIds.add(payload.turn_id);
  }
  if (start) return payload.turn_id;
}

function sourceChanged(source: Pick<PendingFork, 'path' | 'version'>): boolean {
  try {
    return !sameFileVersion(source.version, readFileVersion(source.path, source.version));
  } catch (error) {
    if (isMissingFileError(error)) return true; // Re-resolve, including the archive.
    throw error;
  }
}

function validateChildCanonicalMeta(
  records: readonly unknown[],
  resolvedSessionId: string,
  node: TrackedAgentNode
): void {
  const context = `Agent ${node.threadId}`;
  if (resolvedSessionId !== node.threadId) {
    throw new Error(
      `${context} resolved rollout session mismatch: expected ${node.threadId}, received ${resolvedSessionId}.`
    );
  }

  const payload = requireCanonicalSessionMeta(records, node.threadId, context);
  const source = asRecord(payload.source);
  const subagent = asRecord(source?.subagent);
  const threadSpawn = asRecord(subagent?.thread_spawn);
  if (!threadSpawn) {
    throw new Error(
      `${context} canonical SessionMeta source must be subagent.thread_spawn.`
    );
  }

  if (threadSpawn.parent_thread_id !== node.parentThreadId) {
    throw new Error(
      `${context} canonical parent mismatch: expected ${node.parentThreadId}, received ${String(threadSpawn.parent_thread_id)}.`
    );
  }
  if (threadSpawn.agent_path !== node.agentPath) {
    throw new Error(
      `${context} canonical agent path mismatch: expected ${node.agentPath}, received ${String(threadSpawn.agent_path)}.`
    );
  }

  if (
    payload.parent_thread_id !== undefined &&
    payload.parent_thread_id !== node.parentThreadId
  ) {
    throw new Error(
      `${context} duplicate parent_thread_id mismatch: expected ${node.parentThreadId}, received ${String(payload.parent_thread_id)}.`
    );
  }
  if (payload.agent_path !== undefined && payload.agent_path !== node.agentPath) {
    throw new Error(
      `${context} duplicate agent_path mismatch: expected ${node.agentPath}, received ${String(payload.agent_path)}.`
    );
  }
}

function resetNode(node: TrackedAgentNode): TrackedAgentNode {
  return { ...node, lifecycle: 'starting', activeTurnId: null, terminalTurn: undefined,
    lastAction: undefined, toolName: undefined, pendingTools: undefined,
    startedAtMs: node.spawnedAtMs,
    lastCompleteLocalRecordAtMs: null, offset: 0,
    physicalTurnIds: new Set(), canonicalValidated: false,
    localBoundaryFound: false, lastObservedVersion: null, nextCheckAtMs: 0 };
}

function defaultTrackingErrorLogger(message: string): void {
  // Tracking failures already surface on the agent rows ("tracking error");
  // stderr would land inside the rendered HUD frame, so diagnostics go to
  // the optional log file instead.
  logHudError('agent-activity', message);
}

// Release the single worker slot before replaying any callbacks. A root's
// first callback may itself request a large fork-source scan.
let scanQueue = Promise.resolve();
function readLargeAgentLog(request: AgentScanRequest): Promise<AgentScanResult> {
  const result = scanQueue.then(() => new Promise<AgentScanResult>((resolve, reject) => {
    const worker = new Worker(new URL('./agent-jsonl-worker.js', import.meta.url), {
      execArgv: [], stdout: true, stderr: true,
    });
    let reply: AgentScanResult | undefined;
    worker.once('message', value => { reply = value; });
    worker.once('error', reject);
    worker.once('exit', code => {
      if (code === 0 && reply) resolve(reply);
      else reject(new Error(`Agent JSONL worker exited without a result (${code}).`));
    });
    worker.postMessage(request);
  }));
  scanQueue = result.then(() => undefined, () => undefined);
  return result;
}

async function scanAgentRecords(
  role: AgentScanRequest['role'], file: string, offset: number, size: number,
  consume: (record: unknown) => void | Promise<void>
): Promise<number> {
  if (size - offset < 8 * 1024 * 1024) return scanCompleteJsonl(file, offset, consume, undefined, size);
  const { records, nextOffset, error } = await readLargeAgentLog({ file, offset, role, size });
  for (const { record, line } of records) {
    try {
      const pending = consume(record);
      if (pending) await pending;
    } catch (cause) {
      if (line && cause instanceof JsonlRecordValidationError) throw new InvalidJsonlRecord(file, line, cause);
      throw cause;
    }
  }
  if (!error) return nextOffset;
  if (error.line) {
    const invalid = new InvalidJsonlRecord(file, error.line, new SyntaxError('Invalid JSON'));
    // Do not cache damage repaired while the worker result was in transit.
    if (await invalid.stillPresent()) throw invalid;
    throw new JsonlReadError('JSONL_TRUNCATED', `Agent rollout changed while reading: ${file}`);
  }
  if (error.code === 'JSONL_RECORD_TOO_LARGE' || error.code === 'JSONL_TRUNCATED') {
    throw new JsonlReadError(error.code, error.message);
  }
  throw Object.assign(new Error(error.message), { code: error.code });
}

export class AgentActivityCollector {
  private readonly inactivityTimeoutMs: number;
  private readonly resolveRollout: RolloutResolver;
  private readonly logError: TrackingErrorLogger;
  private readonly trackingErrorRetryMinMs: number;
  private readonly trackingErrorRetryMaxMs: number;
  private readonly idleCheckIntervalMs: number;
  private generation = 0;
  private root: RootTracker | null = null;
  private readonly nodes = new Map<string, TrackedAgentNode>();

  constructor(options: AgentActivityCollectorOptions) {
    this.inactivityTimeoutMs = options.inactivityTimeoutMs;
    this.resolveRollout = options.resolveRollout ?? findRolloutByThreadId;
    this.logError = options.logError ?? defaultTrackingErrorLogger;
    this.trackingErrorRetryMinMs =
      options.trackingErrorRetryMinMs ?? MIN_TRACKING_RETRY_MS;
    this.trackingErrorRetryMaxMs =
      options.trackingErrorRetryMaxMs ?? MAX_TRACKING_RETRY_MS;
    this.idleCheckIntervalMs = options.idleCheckIntervalMs ?? 0;
  }

  setRootSession(session: SessionFile | null): void {
    if (
      session !== null &&
      this.root !== null &&
      this.root.session.sessionId === session.sessionId &&
      this.root.session.path === session.path
    ) {
      this.root.session = session;
      return;
    }

    this.generation++;
    this.nodes.clear();
    this.root = session
      ? {
          session,
          offset: 0,
          lastObservedVersion: null,
          physicalTurnIds: new Set<string>(),
          canonicalValidated: false,
          forkedFromId: null,
          trackingError: null,
          needsReplay: false,
        }
      : null;
  }

  async collect(nowMs: number = Date.now()): Promise<AgentActivity> {
    if (this.root === null) {
      return deriveAgentActivity({
        rootThreadId: '',
        nodes: [],
        nowMs,
        inactivityTimeoutMs: this.inactivityTimeoutMs,
      });
    }

    const generation = this.generation;
    const rootReady = await this.collectRoot(nowMs);
    if (generation !== this.generation) return this.snapshot(nowMs);
    if (!rootReady) {
      return deriveAgentActivity({
        rootThreadId: this.root.session.sessionId,
        nodes: [],
        nowMs,
        inactivityTimeoutMs: this.inactivityTimeoutMs,
        rootTrackingError: true,
      });
    }

    // Map iteration visits newly discovered descendants in insertion order.
    // Each node is visited once, without rescanning all keys for each parent.
    for (const threadId of this.nodes.keys()) {
      await this.collectNode(threadId, nowMs);
      if (generation !== this.generation) return this.snapshot(nowMs);
    }

    return deriveAgentActivity({
      rootThreadId: this.root.session.sessionId,
      nodes: [...this.nodes.values()],
      nowMs,
      inactivityTimeoutMs: this.inactivityTimeoutMs,
    });
  }

  isTrackedRollout(filePath: string): boolean {
    return [...this.nodes.values()].some(node => node.rolloutPath === filePath);
  }

  getTrackedRolloutPaths(): string[] {
    return [...this.nodes.values()].flatMap(node => node.rolloutPath ? [node.rolloutPath] : []);
  }

  noteRolloutChanged(filePath: string, added = false): boolean {
    // A child may be announced before its JSONL exists. Wake its exact-id
    // resolver on creation, then let the normal parent/metadata checks run.
    const appearedId = added ? parseRolloutFilename(basename(filePath))?.sessionId : undefined;
    let tracked = false;
    for (const node of this.nodes.values()) if (node.rolloutPath === filePath ||
      (node.trackingError !== null && node.threadId === appearedId)) {
      node.nextCheckAtMs = 0;
      node.nextRetryAtMs = 0;
      tracked = true;
    }
    return tracked;
  }

  private snapshot(nowMs: number): AgentActivity {
    return deriveAgentActivity({ rootThreadId: this.root?.session.sessionId ?? '',
      nodes: [...this.nodes.values()], nowMs, inactivityTimeoutMs: this.inactivityTimeoutMs });
  }

  private async collectRoot(nowMs: number): Promise<boolean> {
    const generation = this.generation;
    const root = this.root;
    if (root === null) {
      return false;
    }

    const invalid = root.invalidRecord;
    if (invalid) {
      let stillInvalid = false;
      try {
        const sameHistory = !invalid.version ||
          !fileWasReplaced(invalid.version, readFileVersion(root.session.path, invalid.version));
        stillInvalid = sameHistory && await invalid.error.stillPresent();
      } catch (error) {
        if (isMissingFileError(error)) {
          root.invalidRecord = undefined;
        } else {
          throw error;
        }
      }
      if (generation !== this.generation) return false;
      if (stillInvalid) throw invalid.error;
    }
    const observedVersion = readFileVersion(root.session.path, root.lastObservedVersion);
    const failure = root.invalidSource;
    if (failure && sameFileVersion(failure.rootVersion, observedVersion) && !sourceChanged(failure)) {
      // Check the offending line only at retry time. A changed file, including
      // a moved archive, bypasses the delay and revalidates the ancestry.
      if (nowMs < failure.retryAtMs) return false;
      try {
        if (await failure.error.stillPresent()) {
          failure.backoffMs = this.retryDelay(failure.backoffMs);
          failure.retryAtMs = nowMs + failure.backoffMs;
          return false;
        }
      } catch (error) {
        if (!isMissingFileError(error)) throw error;
      }
    }
    if (generation !== this.generation) return false;
    const forkChanged = root.pendingFork !== undefined && sourceChanged(root.pendingFork);
    if (
      root.canonicalValidated && !forkChanged && root.offset <= observedVersion.size &&
      !root.needsReplay &&
      root.trackingError === null &&
      root.lastObservedVersion && sameFileVersion(root.lastObservedVersion, observedVersion)
    ) {
      return true;
    }

    // Replay into a private candidate. No offsets, seeds or lifecycle state
    // become visible until every complete record in this snapshot validates.
    const replaced = root.needsReplay || root.trackingError !== null ||
      forkChanged || root.offset > observedVersion.size ||
      (root.lastObservedVersion !== null && fileWasReplaced(root.lastObservedVersion, observedVersion));
    // A failed transaction leaves the old tree visible, but its file may
    // have been rewritten again before the retry. Revalidate from the start.
    root.needsReplay = true;
    const candidate: RootTracker = {
      ...root,
      needsReplay: false,
      invalidRecord: undefined,
      invalidSource: undefined,
      ...(replaced ? {
        offset: 0, canonicalValidated: false, forkedFromId: null, pendingFork: undefined,
        physicalTurnIds: new Set<string>(),
      } : {}),
    };
    const addedTurns = new Set<string>();
    let forkError: string | undefined;
    const stagedNodes = new Map<string, TrackedAgentNode>();
    const touchedThreadIds = new Set<string>();
    const prepareFork = async (sourceId: string): Promise<void> => {
      try {
        candidate.pendingFork = await this.readRootForkTurnIds(sourceId, (path, version, error) => {
          const backoffMs = this.retryDelay(0);
          candidate.invalidSource = { path, version, rootVersion: observedVersion, error, backoffMs,
            retryAtMs: nowMs + backoffMs };
        });
      } catch (error) {
        forkError = `Root fork source ${sourceId}: ${errorMessage(error)}`;
        throw error;
      }
    };
    try {
      candidate.offset = await scanAgentRecords('root', root.session.path, candidate.offset, observedVersion.size, (record) => {
        if (!candidate.canonicalValidated) {
          const payload = requireCanonicalSessionMeta(
            [record], root.session.sessionId, `Root ${root.session.sessionId}`
          );
          candidate.canonicalValidated = true;
          candidate.forkedFromId = optionalNonEmptyString(
            payload.forked_from_id, `Root ${root.session.sessionId} forked_from_id`
          );
          if (candidate.forkedFromId !== null) return prepareFork(candidate.forkedFromId);
          return;
        }
        const started = collectPhysicalTurnId(record, addedTurns);
        if (candidate.pendingFork) {
          // A new fork with only copied history is valid. Commit its cursor
          // and wait for a local turn instead of replaying both files.
          if (!started || candidate.pendingFork.turnIds.has(started)) return;
          candidate.pendingFork = undefined;
        }
        const seed = normalizeAgentSpawnSeed(record);
        if (seed !== null) {
          touchedThreadIds.add(seed.childThreadId);
          this.stageSeed(stagedNodes, seed, candidate.session.sessionId, replaced);
        }
      });
    } catch (error) {
      if (generation !== this.generation) return false;
      if (forkError !== undefined) {
        root.invalidSource = candidate.invalidSource;
        this.setRootTrackingError(forkError);
        return false;
      }
      // A fork's external history can move the local boundary without editing
      // this file. Its inherited records never prove a repeatable field error.
      root.invalidRecord = undefined;
      if (error instanceof InvalidJsonlRecord) {
        if (!(error.cause instanceof JsonlRecordValidationError)) root.invalidRecord = { error };
        else if (candidate.forkedFromId === null) root.invalidRecord = { error, version: observedVersion };
      }
      throw error;
    }
    if (generation !== this.generation) return false;
    if (!candidate.canonicalValidated) {
      requireCanonicalSessionMeta([], root.session.sessionId, `Root ${root.session.sessionId}`);
    }
    const finalVersion = readFileVersion(root.session.path, observedVersion);
    if (candidate.offset > finalVersion.size || fileWasReplaced(observedVersion, finalVersion)) {
      if (generation !== this.generation) return false;
      throw new Error('Root rollout changed while reading; retrying.');
    }
    if (generation !== this.generation) return false;
    if (replaced) this.nodes.clear();
    for (const id of touchedThreadIds) {
      const existing = this.nodes.get(id);
      if (existing) {
        this.nodes.set(id, {
          ...existing,
          nextCheckAtMs: 0,
        });
      }
    }
    for (const id of addedTurns) candidate.physicalTurnIds.add(id);
    candidate.lastObservedVersion = observedVersion;
    candidate.trackingError = null;
    this.root = candidate;
    this.applyStagedNodes(stagedNodes.values());
    this.clearRootTrackingError(root.trackingError, candidate.forkedFromId);
    return true;
  }

  private async readRootForkTurnIds(sourceThreadId: string,
    onInvalid: (path: string, version: FileVersion, error: InvalidJsonlRecord) => void
  ): Promise<PendingFork> {
    const source = this.resolveRollout(sourceThreadId);
    if (source === null) {
      throw new Error('exact active/archive rollout is unavailable.');
    }
    if (source.sessionId !== sourceThreadId) {
      throw new Error(
        `resolved rollout session mismatch: expected ${sourceThreadId}, received ${source.sessionId}.`
      );
    }
    const version = readFileVersion(source.path);
    let canonicalValidated = false;
    const turnIds = new Set<string>();
    await scanAgentRecords('source', source.path, 0, version.size, (record) => {
      if (!canonicalValidated) {
        requireCanonicalSessionMeta([record], sourceThreadId, `Root fork source ${sourceThreadId}`);
        canonicalValidated = true;
      }
      collectPhysicalTurnId(record, turnIds);
    }).catch(error => {
      if (error instanceof InvalidJsonlRecord) onInvalid(source.path, version, error);
      throw error;
    });
    if (!canonicalValidated) {
      requireCanonicalSessionMeta([], sourceThreadId, `Root fork source ${sourceThreadId}`);
    }
    if (fileWasReplaced(version, readFileVersion(source.path, version))) {
      throw new Error('source changed while reading; retrying.');
    }
    return { path: source.path, version, turnIds };
  }

  private async collectNode(threadId: string, nowMs: number): Promise<void> {
    const generation = this.generation;
    const current = this.nodes.get(threadId);
    const root = this.root;
    if (!current || root === null) {
      return;
    }

    // Failing nodes retry on a backoff instead of rescanning every cycle.
    // Idle nodes are woken by file events, with a bounded stat fallback for
    // missed watcher events and resumed agents.
    if (current.trackingError !== null && current.nextRetryAtMs > nowMs) {
      return;
    }
    if (current.trackingError === null && current.lifecycle === 'idle' && current.nextCheckAtMs > nowMs) return;

    const parent =
      current.parentThreadId === root.session.sessionId
        ? root
        : this.nodes.get(current.parentThreadId);
    if (!parent) {
      this.setNodeTrackingError(
        current,
        `expected parent ${current.parentThreadId} is not tracked.`,
        nowMs
      );
      return;
    }
    if (!current.localBoundaryFound && parent.trackingError !== null) {
      return;
    }

    // Spawn time bounds the rollout search window; rollout files are created
    // lazily but never predate their thread by more than the slack.
    const resolveSinceMs = current.spawnedAtMs - ROLLOUT_RESOLVE_SLACK_MS;

    let readSource: { file: string; version: FileVersion } | undefined;
    try {
      let rolloutPath = current.rolloutPath;
      let resolvedSessionId: string | null = null;
      let readOffset = current.offset;
      if (rolloutPath === null) {
        const resolved = this.resolveRollout(current.threadId, resolveSinceMs);
        if (resolved === null) {
          throw new Error('exact active/archive rollout is unavailable.');
        }
        rolloutPath = resolved.path;
        resolvedSessionId = resolved.sessionId;
      }

      let observedVersion: FileVersion | null = null;
      try {
        observedVersion = readFileVersion(rolloutPath, current.invalidRecord?.version ?? current.lastObservedVersion);
      } catch (error) {
        // A previously validated rollout can move from active sessions to the
        // archive. Let the existing read/re-resolve path handle ENOENT.
        if (current.rolloutPath === null || !isMissingFileError(error)) {
          throw error;
        }
      }
      if (
        current.rolloutPath !== null &&
        current.trackingError === null &&
        observedVersion !== null && current.lastObservedVersion !== null &&
        current.offset <= observedVersion.size &&
        sameFileVersion(current.lastObservedVersion, observedVersion)
      ) {
        current.nextCheckAtMs = nowMs + this.idleCheckIntervalMs;
        return;
      }

      let replaced = current.invalidRecord !== undefined ||
        (observedVersion !== null && current.offset > observedVersion.size) ||
        (current.trackingError !== null && !current.canonicalValidated) ||
        (current.lastObservedVersion !== null && observedVersion !== null &&
          fileWasReplaced(current.lastObservedVersion, observedVersion));
      let candidate = replaced ? resetNode(current) : { ...current };
      const addedTurns = new Set<string>();
      if (replaced) {
        readOffset = 0;
        resolvedSessionId = current.threadId;
      }
      const stagedNodes = new Map<string, TrackedAgentNode>();
      const replay = async (): Promise<void> => {
        if (observedVersion) {
          readSource = { file: rolloutPath!, version: observedVersion };
          const invalid = current.invalidRecord;
          if (invalid?.file === rolloutPath && invalid.parentTurns === parent.physicalTurnIds &&
            invalid.parentTurnCount === parent.physicalTurnIds.size &&
            !fileWasReplaced(invalid.version, observedVersion) && await invalid.error.stillPresent()) throw invalid.error;
        }
        const nextOffset = await scanAgentRecords('child', rolloutPath!, readOffset, observedVersion?.size ?? 0, (record) => {
          if (!candidate.canonicalValidated) {
            if (resolvedSessionId === null) {
              throw new Error('unvalidated agent rollout must be resolved before canonical validation.');
            }
            validateChildCanonicalMeta([record], resolvedSessionId, candidate);
            candidate.canonicalValidated = true;
            candidate.rolloutPath = rolloutPath;
          }
          const started = collectPhysicalTurnId(record, addedTurns);
          if (started && !parent.physicalTurnIds.has(started)) candidate.localBoundaryFound = true;
          if (candidate.localBoundaryFound) {
            candidate = { ...candidate, ...reduceAgentLifecycleRecord(candidate, record) };
            const seed = normalizeAgentSpawnSeed(record);
            if (seed !== null) this.stageSeed(stagedNodes, seed, candidate.threadId, replaced);
          }
        });
        candidate.offset = nextOffset;
        if (!candidate.canonicalValidated) {
          validateChildCanonicalMeta([], resolvedSessionId!, candidate);
        }
      };
      try {
        await replay();
      } catch (error) {
        if (current.rolloutPath === null || !isMissingFileError(error)) {
          throw error;
        }

        const resolved = this.resolveRollout(current.threadId, resolveSinceMs);
        if (resolved === null) {
          throw new Error('exact active/archive rollout is unavailable.');
        }
        if (resolved.sessionId !== current.threadId) {
          throw new Error(
            `Agent ${current.threadId} resolved rollout session mismatch: expected ${current.threadId}, received ${resolved.sessionId}.`
          );
        }
        rolloutPath = resolved.path;
        resolvedSessionId = resolved.sessionId;
        observedVersion = readFileVersion(rolloutPath, current.lastObservedVersion);
        replaced = true;
        readOffset = 0;
        candidate = { ...resetNode(current), rolloutPath };
        stagedNodes.clear();
        addedTurns.clear();
        await replay();
      }
      const finalVersion = readFileVersion(rolloutPath, observedVersion);
      if (replaced && current.localBoundaryFound && !candidate.localBoundaryFound) {
        throw new Error('Agent rollout replacement has no local turn boundary yet.');
      }
      if (candidate.offset > finalVersion.size || (observedVersion && fileWasReplaced(observedVersion, finalVersion))) {
        throw new Error('Agent rollout changed while reading; retrying.');
      }
      candidate.lastObservedVersion = observedVersion ?? finalVersion;
      // A fast follow-up can share the watch event that ended this turn.
      // Recheck once after that burst. An unchanged file resumes the idle cadence.
      const checkInterval = current.rolloutPath && candidate.lifecycle === 'idle'
        ? Math.min(COALESCED_WRITE_RECHECK_MS, this.idleCheckIntervalMs)
        : this.idleCheckIntervalMs;
      candidate.nextCheckAtMs = nowMs + checkInterval;
      if (generation !== this.generation) return;
      for (const id of addedTurns) candidate.physicalTurnIds.add(id);
      if (replaced) this.removeDescendants(candidate.threadId);
      candidate.trackingError = null;
      candidate.invalidRecord = undefined;
      this.commitNodeSuccess(current, candidate, stagedNodes.values());
    } catch (error) {
      if (generation !== this.generation) return;
      const invalid = error instanceof InvalidJsonlRecord && readSource
        ? { error, ...readSource, parentTurns: parent.physicalTurnIds, parentTurnCount: parent.physicalTurnIds.size } : undefined;
      this.setNodeTrackingError(current, errorMessage(error), nowMs, invalid);
    }
  }

  private stageSeed(
    staged: Map<string, TrackedAgentNode>,
    seed: AgentSpawnSeed,
    parentThreadId: string,
    rebuilding: boolean
  ): void {
    const id = seed.childThreadId;
    if (id === parentThreadId || id === this.root?.session.sessionId || staged.has(id)) return;
    // During subtree replay only that parent's previous children can be replaced.
    const existing = this.nodes.get(id);
    if (existing && (!rebuilding || (parentThreadId !== this.root?.session.sessionId &&
      existing.parentThreadId !== parentThreadId))) return;
    staged.set(seed.childThreadId, {
      ...createAgentState(seed, parentThreadId),
      spawnedAtMs: seed.occurredAtMs,
      rolloutPath: null,
      offset: 0,
      physicalTurnIds: new Set<string>(),
      canonicalValidated: false,
      localBoundaryFound: false,
      lastObservedVersion: null,
      nextCheckAtMs: 0,
      nextRetryAtMs: 0,
      retryBackoffMs: 0,
    });
  }

  private applyStagedNodes(stagedNodes: Iterable<TrackedAgentNode>): void {
    for (const node of stagedNodes) {
      this.nodes.set(node.threadId, node);
    }
  }

  private removeDescendants(parentId: string): void {
    const removed = new Set([parentId]);
    // Parents are inserted before their descendants.
    for (const [id, node] of this.nodes) if (removed.has(node.parentThreadId)) {
      removed.add(id);
      this.nodes.delete(id);
    }
  }

  private retryDelay(previous: number): number {
    return Math.min(Math.max(previous * 2, this.trackingErrorRetryMinMs), this.trackingErrorRetryMaxMs);
  }

  private setNodeTrackingError(
    node: TrackedAgentNode,
    concreteCause: string,
    nowMs: number = Date.now(),
    invalidRecord?: TrackedAgentNode['invalidRecord']
  ): void {
    const retryBackoffMs = this.retryDelay(node.retryBackoffMs);
    this.nodes.set(node.threadId, {
      ...node,
      trackingError: concreteCause,
      invalidRecord,
      retryBackoffMs,
      nextRetryAtMs: nowMs + retryBackoffMs,
    });
    if (node.trackingError === concreteCause) {
      // Same cause again: the backoff advanced, but do not re-log it.
      return;
    }
    this.logError(
      `Agent ${node.threadId} tracking error: ${concreteCause}`
    );
  }

  private commitNodeSuccess(
    previous: TrackedAgentNode,
    candidate: TrackedAgentNode,
    stagedNodes: Iterable<TrackedAgentNode>
  ): void {
    candidate.retryBackoffMs = 0;
    candidate.nextRetryAtMs = 0;
    this.nodes.set(candidate.threadId, candidate);
    this.applyStagedNodes(stagedNodes);
    if (previous.trackingError !== null) {
      this.logError(`Agent ${candidate.threadId} tracking recovered.`);
    }
  }

  private setRootTrackingError(concreteCause: string): void {
    const root = this.root;
    if (root === null || root.trackingError === concreteCause) {
      return;
    }

    this.root = {
      ...root,
      trackingError: concreteCause,
    };
    this.logError(`Agent root tracking error: ${concreteCause}`);
  }

  private clearRootTrackingError(
    previousError: string | null,
    sourceThreadId: string | null
  ): void {
    if (previousError !== null) {
      this.logError(
        sourceThreadId === null
          ? 'Agent root tracking recovered.'
          : `Root fork source ${sourceThreadId} tracking recovered.`
      );
    }
  }
}
