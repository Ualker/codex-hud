import { basename } from 'node:path';
import { parseRolloutFilename } from './rollout-discovery.js';
import { asRecord, AGENT_ACTIVITY_KINDS, type JsonRecord } from '../protocol/rollout-record.js';
import type {
  AgentActivity,
  AgentActivityRow,
  AgentDisplayStatus,
  SessionSource,
} from '../types.js';
import {
  findRolloutByThreadId,
  type SessionFile,
} from './session-finder.js';
import { InvalidJsonlRecord, JsonlRecordValidationError, scanCompleteJsonl } from '../utils/jsonl-tail.js';
import { logHudError } from '../utils/hud-log.js';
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

export interface AgentState {
  threadId: string;
  parentThreadId: string;
  agentPath: string;
  label: string;
  lifecycle: AgentLifecycle;
  activeTurnId: string | null;
  startedAtMs: number | null;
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
  if (typeof record.timestamp !== 'string') {
    throw new JsonlRecordValidationError(
      'Invalid agent lifecycle record: timestamp must be a valid RFC3339 date-time string.'
    );
  }

  const match =
    /^(\d{4})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(
      record.timestamp
    );
  if (!match) {
    throw new JsonlRecordValidationError(
      'Invalid agent lifecycle record: timestamp must be a valid RFC3339 date-time string.'
    );
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const isLeapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [
    31,
    isLeapYear ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31,
  ];
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth[month - 1]) {
    throw new JsonlRecordValidationError(
      'Invalid agent lifecycle record: timestamp must be a valid RFC3339 date-time string.'
    );
  }

  const timestampMs = Date.parse(record.timestamp);
  if (!Number.isFinite(timestampMs)) {
    throw new JsonlRecordValidationError(
      'Invalid agent lifecycle record: timestamp must be a valid RFC3339 date-time string.'
    );
  }

  return timestampMs;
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

  if (
    typeof payload.started_at !== 'number' ||
    !Number.isSafeInteger(payload.started_at) ||
    !Number.isSafeInteger(payload.started_at * 1000)
  ) {
    throw new JsonlRecordValidationError(
      'Invalid agent lifecycle record: task_started.started_at must be integer Unix seconds or null.'
    );
  }

  return payload.started_at * 1000;
}

function clearActiveTurn(state: AgentState): AgentState {
  return {
    ...state,
    lifecycle: 'idle',
    activeTurnId: null,
    startedAtMs: null,
    lastCompleteLocalRecordAtMs: null,
  };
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
  let next =
    state.lifecycle === 'running'
      ? { ...state, lastCompleteLocalRecordAtMs: recordTimestampMs }
      : { ...state };

  if (entry.type !== 'event_msg') {
    return next;
  }

  const payload = asRecord(entry.payload);
  if (!payload) {
    throw new JsonlRecordValidationError(
      'Invalid agent lifecycle record: event_msg.payload must be a JSON object.'
    );
  }

  if (payload.type === 'task_started') {
    next = {
      ...next,
      lifecycle: 'running',
      activeTurnId: requireTurnId(payload.turn_id, 'task_started'),
      startedAtMs: startedAtMs(payload, recordTimestampMs),
      lastCompleteLocalRecordAtMs: recordTimestampMs,
    };
  } else if (payload.type === 'task_complete') {
    const turnId = requireTurnId(payload.turn_id, 'task_complete');
    if (turnId === state.activeTurnId) {
      next = clearActiveTurn(next);
    }
  } else if (payload.type === 'turn_aborted') {
    const turnId =
      payload.turn_id === null || payload.turn_id === undefined
        ? null
        : requireTurnId(payload.turn_id, 'turn_aborted');
    if (
      state.lifecycle === 'running' &&
      (turnId === null || turnId === state.activeTurnId)
    ) {
      next = clearActiveTurn(next);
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
  let visibleAgentCount = 0;

  for (const directChild of childrenByParent.get(rootThreadId) ?? []) {
    const subtree: AgentState[] = [];
    const visit = (node: AgentState): void => {
      subtree.push(node);
      for (const child of childrenByParent.get(node.threadId) ?? []) {
        visit(child);
      }
    };
    visit(directChild);

    let hasError = false;
    let hasRunning = false;
    let oldestStartedAtMs: number | null = null;
    let activeDescendantCount = 0;
    let subtreeVisibleCount = 0;

    for (let index = 0; index < subtree.length; index++) {
      const visible = visibleAgentState(
        subtree[index],
        nowMs,
        inactivityTimeoutMs
      );
      if (!visible) {
        continue;
      }

      subtreeVisibleCount++;
      if (visible.status === 'tracking-error') {
        hasError = true;
        continue;
      }

      if (index > 0) {
        activeDescendantCount++;
      }
      if (visible.status === 'running') {
        hasRunning = true;
      }
      oldestStartedAtMs =
        oldestStartedAtMs === null
          ? visible.startedAtMs
          : Math.min(oldestStartedAtMs, visible.startedAtMs);
    }

    if (subtreeVisibleCount === 0) {
      continue;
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
    }
    rows.push(row);
  }

  return {
    rows,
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

export function isSubagentSessionSource(source: SessionSource | undefined): boolean {
  return typeof source === 'object' && source !== null && 'subagent' in source;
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

interface RootTracker {
  session: SessionFile;
  offset: number;
  lastObservedVersion: FileVersion | null;
  physicalTurnIds: Set<string>;
  canonicalValidated: boolean;
  forkedFromId: string | null;
  trackingError: string | null;
  needsReplay: boolean;
  invalidRecord?: { error: InvalidJsonlRecord; version?: FileVersion };
}

interface TrackedAgentNode extends AgentState {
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
  invalidRecord?: { error: InvalidJsonlRecord; file: string; version: FileVersion; parentTurns: Set<string> };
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

function physicalLifecycleTurnId(record: unknown): string | null {
  const entry = asRecord(record);
  if (entry?.type !== 'event_msg') {
    return null;
  }

  const payload = asRecord(entry.payload);
  if (
    payload?.type !== 'task_started' &&
    payload?.type !== 'task_complete' &&
    payload?.type !== 'turn_aborted'
  ) {
    return null;
  }

  return typeof payload.turn_id === 'string' && payload.turn_id.trim().length > 0
    ? payload.turn_id
    : null;
}

function taskStartedTurnId(record: unknown): string | null {
  const entry = asRecord(record);
  if (entry?.type !== 'event_msg') {
    return null;
  }

  const payload = asRecord(entry.payload);
  if (payload?.type !== 'task_started') {
    return null;
  }

  return typeof payload.turn_id === 'string' && payload.turn_id.trim().length > 0
    ? payload.turn_id
    : null;
}

// Boundary matching only ever needs recent turns; a hard cap keeps very long
// sessions from growing (and re-copying) this set without bound.
const MAX_TRACKED_TURN_IDS = 1024;

function collectPhysicalTurnId(record: unknown, turnIds: Set<string>): void {
  const turnId = physicalLifecycleTurnId(record);
  if (turnId !== null) turnIds.add(turnId);
  if (turnIds.size > MAX_TRACKED_TURN_IDS) {
    turnIds.delete(turnIds.values().next().value!);
  }
}

function isLocalBoundary(
  record: unknown,
  inheritedTurnIds: ReadonlySet<string>
): boolean {
  const turnId = taskStartedTurnId(record);
  return turnId !== null && !inheritedTurnIds.has(turnId);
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

function cloneNode(node: TrackedAgentNode): TrackedAgentNode {
  return {
    ...node,
    physicalTurnIds: new Set(node.physicalTurnIds),
  };
}

function resetNode(node: TrackedAgentNode): TrackedAgentNode {
  return { ...node, lifecycle: 'starting', activeTurnId: null,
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
    const rootReady = await this.collectRoot();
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

  private async collectRoot(): Promise<boolean> {
    const generation = this.generation;
    const root = this.root;
    if (root === null) {
      return false;
    }

    const invalid = root.invalidRecord;
    const sameHistory = !invalid?.version ||
      !fileWasReplaced(invalid.version, readFileVersion(root.session.path, invalid.version));
    const stillInvalid = invalid && sameHistory && await invalid.error.stillPresent();
    if (generation !== this.generation) return false;
    if (stillInvalid) throw invalid.error;
    const observedVersion = readFileVersion(root.session.path, root.lastObservedVersion);
    if (
      root.canonicalValidated &&
      !root.needsReplay &&
      root.trackingError === null &&
      root.lastObservedVersion && sameFileVersion(root.lastObservedVersion, observedVersion)
    ) {
      return true;
    }

    // Replay into a private candidate. No offsets, seeds or lifecycle state
    // become visible until every complete record in this snapshot validates.
    const replaced = root.needsReplay || root.trackingError !== null ||
      (root.lastObservedVersion !== null && fileWasReplaced(root.lastObservedVersion, observedVersion));
    // A failed transaction leaves the old tree visible, but its file may
    // have been rewritten again before the retry. Revalidate from the start.
    root.needsReplay = true;
    const candidate: RootTracker = {
      ...root,
      needsReplay: false,
      invalidRecord: undefined,
      ...(replaced ? { offset: 0, canonicalValidated: false, forkedFromId: null } : {}),
      physicalTurnIds: new Set(replaced ? [] : root.physicalTurnIds),
    };
    let inheritedTurnIds: Set<string> | null = null;
    let eligible = candidate.canonicalValidated;
    let forkError: string | undefined;
    const stagedNodes = new Map<string, TrackedAgentNode>();
    const touchedThreadIds = new Set<string>();
    try {
      candidate.offset = await scanCompleteJsonl(root.session.path, candidate.offset, async (record) => {
        if (!candidate.canonicalValidated) {
          const payload = requireCanonicalSessionMeta(
            [record], root.session.sessionId, `Root ${root.session.sessionId}`
          );
          candidate.canonicalValidated = true;
          candidate.forkedFromId = optionalNonEmptyString(
            payload.forked_from_id, `Root ${root.session.sessionId} forked_from_id`
          );
          if (candidate.forkedFromId !== null) {
            try {
              inheritedTurnIds = await this.readRootForkTurnIds(candidate.forkedFromId);
            } catch (error) {
              forkError = `Root fork source ${candidate.forkedFromId}: ${errorMessage(error)}`;
              throw error;
            }
          } else {
            eligible = true;
          }
        }
        collectPhysicalTurnId(record, candidate.physicalTurnIds);
        if (!eligible && inheritedTurnIds !== null) {
          eligible = isLocalBoundary(record, inheritedTurnIds);
        }
        if (eligible) {
          const seed = normalizeAgentSpawnSeed(record);
          if (seed !== null) {
            touchedThreadIds.add(seed.childThreadId);
            this.stageSeed(stagedNodes, seed, candidate.session.sessionId, replaced);
          }
        }
      });
    } catch (error) {
      if (generation !== this.generation) return false;
      if (forkError !== undefined) {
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
    if (!eligible) {
      this.setRootTrackingError(
        `Root fork source ${candidate.forkedFromId}: root-local task_started boundary is not yet available.`
      );
      return false;
    }

    if (fileWasReplaced(observedVersion, readFileVersion(root.session.path, observedVersion))) {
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
    candidate.lastObservedVersion = observedVersion;
    candidate.trackingError = null;
    this.root = candidate;
    this.applyStagedNodes(stagedNodes.values());
    this.clearRootTrackingError(root.trackingError, candidate.forkedFromId);
    return true;
  }

  private async readRootForkTurnIds(sourceThreadId: string): Promise<Set<string>> {
    const source = this.resolveRollout(sourceThreadId);
    if (source === null) {
      throw new Error('exact active/archive rollout is unavailable.');
    }
    if (source.sessionId !== sourceThreadId) {
      throw new Error(
        `resolved rollout session mismatch: expected ${sourceThreadId}, received ${source.sessionId}.`
      );
    }
    let canonicalValidated = false;
    const turnIds = new Set<string>();
    await scanCompleteJsonl(source.path, 0, (record) => {
      if (!canonicalValidated) {
        requireCanonicalSessionMeta([record], sourceThreadId, `Root fork source ${sourceThreadId}`);
        canonicalValidated = true;
      }
      collectPhysicalTurnId(record, turnIds);
    });
    if (!canonicalValidated) {
      requireCanonicalSessionMeta([], sourceThreadId, `Root fork source ${sourceThreadId}`);
    }
    return turnIds;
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
    const resolveSinceMs =
      current.startedAtMs !== null
        ? current.startedAtMs - ROLLOUT_RESOLVE_SLACK_MS
        : undefined;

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
        sameFileVersion(current.lastObservedVersion, observedVersion)
      ) {
        current.nextCheckAtMs = nowMs + this.idleCheckIntervalMs;
        return;
      }

      let replaced = current.trackingError !== null || (current.lastObservedVersion !== null && observedVersion !== null &&
        fileWasReplaced(current.lastObservedVersion, observedVersion));
      let candidate = replaced ? resetNode(current) : cloneNode(current);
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
            !fileWasReplaced(invalid.version, observedVersion) && await invalid.error.stillPresent()) throw invalid.error;
        }
        const nextOffset = await scanCompleteJsonl(rolloutPath!, readOffset, (record) => {
          if (!candidate.canonicalValidated) {
            if (resolvedSessionId === null) {
              throw new Error('unvalidated agent rollout must be resolved before canonical validation.');
            }
            validateChildCanonicalMeta([record], resolvedSessionId, candidate);
            candidate.canonicalValidated = true;
            candidate.rolloutPath = rolloutPath;
          }
          collectPhysicalTurnId(record, candidate.physicalTurnIds);
          if (!candidate.localBoundaryFound) {
            candidate.localBoundaryFound = isLocalBoundary(record, parent.physicalTurnIds);
          }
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
        await replay();
      }
      const finalVersion = readFileVersion(rolloutPath, observedVersion);
      if (replaced && current.localBoundaryFound && !candidate.localBoundaryFound) {
        throw new Error('Agent rollout replacement has no local task_started boundary yet.');
      }
      if (observedVersion && fileWasReplaced(observedVersion, finalVersion)) {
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
      if (replaced) this.removeDescendants(candidate.threadId);
      candidate.trackingError = null;
      candidate.invalidRecord = undefined;
      this.commitNodeSuccess(current, candidate, stagedNodes.values());
    } catch (error) {
      if (generation !== this.generation) return;
      const invalid = error instanceof InvalidJsonlRecord && readSource
        ? { error, ...readSource, parentTurns: parent.physicalTurnIds } : undefined;
      this.setNodeTrackingError(current, errorMessage(error), nowMs, invalid);
    }
  }

  private stageSeed(
    staged: Map<string, TrackedAgentNode>,
    seed: AgentSpawnSeed,
    parentThreadId: string,
    rebuilding: boolean
  ): void {
    if (staged.has(seed.childThreadId) || (!rebuilding && this.nodes.has(seed.childThreadId))) return;
    staged.set(seed.childThreadId, {
      ...createAgentState(seed, parentThreadId),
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

  private setNodeTrackingError(
    node: TrackedAgentNode,
    concreteCause: string,
    nowMs: number = Date.now(),
    invalidRecord?: TrackedAgentNode['invalidRecord']
  ): void {
    const retryBackoffMs = Math.min(
      Math.max(node.retryBackoffMs * 2, this.trackingErrorRetryMinMs),
      this.trackingErrorRetryMaxMs
    );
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
