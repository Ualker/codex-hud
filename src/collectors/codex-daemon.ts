/**
 * Pane binding under Codex's managed app-server daemon.
 *
 * With `features.daemon_auto_start` (experimental, Codex 0.156+) the first TUI
 * launches `codex app-server --listen unix:// --managed-daemon` and every TUI
 * on the same CODEX_HOME becomes a thin client of it. The daemon owns rollout
 * files, thread writer locks and every log row that carries a thread_id; the
 * TUI processes log none. Walking a pane's process tree therefore finds no
 * thread for most panes — and every pane's threads for the one pane whose TUI
 * happens to be the daemon's parent. Shell snapshots are written by the daemon
 * too, so their TMUX_PANE names whichever pane launched it.
 *
 * What ties a pane to its thread instead (measured on three Linux hosts):
 * - every daemon request span logs `app_server.connection_id=N` and the
 *   client name; some rows of thread/start, thread/resume and thread/fork
 *   spans also carry the thread_id that connection is on;
 * - the TUI's `connected app-server platform ...` line (SQLite or its own
 *   log/tui writer) usually falls near the first daemon request. A slow
 *   startup can also use an explicit start or matching initial resume;
 * - just before, each TUI opens a probe connection (`experimentalFeature/list`
 *   only, 45ms ahead of the connect line on Train_52) that never carries a
 *   thread;
 * - when a line is missing, only a mutually unique startup candidate can
 *   supply an inferred pairing. Reconnect order is never startup evidence.
 *
 * Codex keeps only the newest 1000 thread-less rows per process (and 1000 per
 * thread), so a daemon's request rows cover minutes to hours: the ledger has
 * to be read as it grows. A fresh one sees old connections start late and
 * misses the resume row of a long session, so HUDs hand their ledgers on
 * through a shared state file (see session-finder).
 */

import { readCodexInvocation } from './runtime-hooks.js';
import { pidOfProcessUuid } from './process-probes.js';

/** Codex subcommands that never host an interactive session (bin/codex-hud). */
const NON_INTERACTIVE_SUBCOMMANDS = new Set([
  'exec', 'e', 'review', 'login', 'logout', 'mcp', 'plugin', 'mcp-server',
  'app-server', 'exec-server', 'remote-control', 'app', 'completion', 'update',
  'doctor', 'sandbox', 'debug', 'apply', 'a', 'archive', 'delete', 'unarchive',
  'cloud', 'features', 'help', 'agents', 'queue', 'migrate-rollouts', 'migrate-nfs-db',
]);

/** Session/fork candidates; previews (thread/read) do not change selection. */
const THREAD_METHODS = new Set(['thread/start', 'thread/resume', 'thread/fork', 'turn/start']);

/**
 * TUI-side connect line vs a connection's startup evidence, either side.
 * Panes launched together connect 2-5s
 * apart, so a wider window already sees the neighbour's connection and pairs
 * nobody.
 */
export const CONNECT_TOLERANCE_MS = 1_000;
/** Order fallback: a connection may appear this early (tick/second rounding)... */
export const START_SLACK_MS = 2_000;
/** ...and at most this late after its TUI started (first request 0.1-21s). */
export const STARTUP_WINDOW_MS = 300_000;
/** Unowned history expires after a day; quiet live owners keep their evidence. */
export const LEDGER_KEEP_MS = 24 * 60 * 60_000;

export interface ThreadEvent {
  atMs: number;
  method: string;
  /** Null only after a successful thread/start notification, before its ID arrives. */
  threadId: string | null;
  requestId?: string;
  /** This stay began with thread/fork, before compacted turn/start rows. */
  forked?: boolean;
}

export interface DaemonConnection {
  firstMs: number;
  lastMs: number;
  client: string | null;
  /** The first selection survives compaction of later requests on the same thread. */
  initial?: ThreadEvent;
  /** Earliest startup attempt, not selectable until the same request succeeds. */
  initialRequest?: { atMs: number; method: string; requestId: string };
  /** Startup-only skills request issued as the first TUI frame is scheduled. */
  startupSkillsAt?: number;
  /** Process generation paired with this connection; null means contradictory owners. */
  owner?: DaemonClient | null;
  /** User selections, oldest first. */
  events: ThreadEvent[];
  /** Positive evidence for excluding older cached requests that lost their ID. */
  temporaryThreadIds?: string[];
}

export interface DaemonClient {
  pid: string;
  startMs: number;
  /** null denotes a resume picker or --last without an explicit UUID. */
  resumeId?: string | null;
  /** Process-owned TUI log timings. Never accepted from another HUD's cache. */
  resumeFrame?: { startedAt: number; connectedAt: number; frameAt: number };
}

// Never use turn traffic or a later /new as startup evidence. If the two
// timestamps point to different TUIs, both claims take part in the same
// uniqueness check. Widening the interval would also capture neighbours.
function matchesConnectLine(connection: DaemonConnection, connectedAt: number, client?: DaemonClient): boolean {
  if (Math.abs(connection.firstMs - connectedAt) <= CONNECT_TOLERANCE_MS) return true;
  const first = connection.initial;
  if (!first || first.atMs < connection.firstMs || first.atMs - connection.firstMs > STARTUP_WINDOW_MS) return false;
  // A slow launch can put the connect line several seconds after the first
  // RPC and before the result. Anchor only to the same successful request.
  const request = connection.initialRequest;
  const sameRequest = request && request.method === first.method && request.requestId === first.requestId;
  const at = sameRequest ? Math.min(first.atMs, request.atMs) : first.atMs;
  if (Math.abs(at - connectedAt) > CONNECT_TOLERANCE_MS) return false;
  if (first.method === 'thread/start') return first.requestId?.startsWith('startup-thread-start-') === true;
  if (first.method !== 'thread/resume' || !first.threadId) return false;
  if (client?.resumeId) return first.threadId === client.resumeId;
  // A picker has no UUID argument. Require all three clocks from the same
  // process-owned log and connection. A later /resume cannot predate the
  // initial frame's startup-only skills request.
  const frame = client?.resumeFrame;
  const skills = connection.startupSkillsAt;
  return client?.resumeId === null && Number.isFinite(client.startMs) && !!frame && frame.connectedAt === connectedAt &&
    !!sameRequest && request.atMs <= first.atMs && skills !== undefined && first.atMs <= skills &&
    Math.abs(connection.firstMs - frame.startedAt) <= CONNECT_TOLERANCE_MS &&
    Math.abs(skills - frame.frameAt) <= CONNECT_TOLERANCE_MS;
}

/** A later /resume is not the initial reconnect, even on the same thread. */
function reconnectThread(connection: DaemonConnection, daemonStartedAtMs: number): string | null {
  const first = connection.initial ?? connection.events[0];
  const client = connection.client?.toLowerCase();
  if ((client && !client.includes('tui')) || first?.method !== 'thread/resume' ||
    connection.firstMs < daemonStartedAtMs - START_SLACK_MS ||
    connection.firstMs > daemonStartedAtMs + 30_000 ||
    first.atMs < connection.firstMs || first.atMs - connection.firstMs > 30_000) return null;
  return first.threadId;
}

/** Older shared ledgers also carry the owner's OS birth and first resume.
 * An explicit connect line in this generation remains independent proof. */
export function isRecoveredOwner(
  connection: DaemonConnection, daemonStartedAtMs: number | undefined, connects: ReadonlyMap<string, number>
): boolean {
  const owner = connection.owner;
  if (!owner || daemonStartedAtMs === undefined || owner.startMs >= daemonStartedAtMs - START_SLACK_MS) return false;
  const at = connects.get(owner.pid);
  return at === undefined || !matchesConnectLine(connection, at, owner.resumeId ? owner : undefined);
}

function mergeOwner(a: DaemonConnection['owner'], b: DaemonConnection['owner']): DaemonConnection['owner'] {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return a && b && a.pid === b.pid && a.startMs === b.startMs ? a : null;
}

function firstSelection(a?: ThreadEvent, b?: ThreadEvent): ThreadEvent | undefined {
  if (!a) return b;
  if (!b) return a;
  // A successful start notification may be followed by its thread ID.
  if (a.requestId && a.requestId === b.requestId && a.method === b.method && (!a.threadId || !b.threadId)) {
    return { ...a, atMs: Math.min(a.atMs, b.atMs), threadId: a.threadId ?? b.threadId };
  }
  return a.atMs <= b.atMs ? a : b;
}

export interface LedgerRow {
  id: number;
  tsMs: number;
  threadId: string;
  processUuid: string;
  body: string;
  target?: string;
}

/** A ledger as plain JSON, handed from one HUD process to the next. */
export interface LedgerSnapshot {
  /** `pid:<PID>:<UUID>` of the daemon process the facts belong to. */
  processUuid: string;
  lastRowId: number;
  connections: Array<[number, DaemonConnection]>;
  connectedAtMs: Array<[string, number]>;
  /** Earlier writers also remembered assignments based on startup order alone. */
  confirmedOwners?: true;
  /** In-process recovery after per-thread pruning removed a resume request. */
  turns?: Array<[string, number]>;
}

export function isManagedDaemonCommand(command: string): boolean {
  return readCodexInvocation(command)?.managedDaemon === true;
}

/** A Codex process that can host an interactive session (a TUI, or its wrapper). */
export function isInteractiveCodexCommand(command: string): boolean {
  const invocation = readCodexInvocation(command);
  return invocation !== null && (invocation.subcommand === null || !NON_INTERACTIVE_SUBCOMMANDS.has(invocation.subcommand));
}

export function parseConnectionSpan(
  body: string
): { connectionId: number; method: string | null; client: string | null; requestId?: string } | null {
  const span = /^app_server\.request\{([^}]*)\}/.exec(body);
  if (!span) {
    return null;
  }
  const fields = span[1];
  const id = /app_server\.connection_id=(\d+)/.exec(fields);
  if (!id) {
    return null;
  }
  const method = /rpc\.method="([^"]+)"/.exec(fields);
  const client = /app_server\.client_name="([^"]*)"/.exec(fields);
  // Codex 0.178 logs string IDs without quotes. Read only the outer span,
  // never a nested span or message text that mentions another request.
  const request = /(?:^|\s)rpc\.request_id=(?:"([^"\s]{1,128})"|([\w-]{1,128}))(?=\s|$)/.exec(fields);
  return {
    connectionId: Number(id[1]),
    method: method ? method[1] : null,
    client: client ? client[1] : null,
    ...(request ? { requestId: request[1] ?? request[2] } : {}),
  };
}

// Loaded-thread resumes can carry the ID only in the response. Keep its
// request order, since an older resume may finish after a successful /clear.
function parseResumeResponse(row: LedgerRow) {
  if (!row.threadId || !row.target?.startsWith('codex_app_server::')) return null;
  const match = /^composing running thread resume response thread_id=([0-9a-f-]{36}) request_id=ConnectionRequestId \{ connection_id: ConnectionId\((\d+)\),/.exec(row.body);
  if (!match || match[1] !== row.threadId) return null;
  const id = /^\s*request_id: (?:(?:Number|Integer)\((\d+)\)|String\("([\w-]{1,128})"\))\s*\}/.exec(row.body.slice(match[0].length));
  return { connectionId: Number(match[2]), method: 'thread/resume', client: null,
    requestId: id?.[1] ?? id?.[2] };
}

function startupSpan(atMs: unknown, method: unknown, requestId: unknown): DaemonConnection['initialRequest'] {
  if (!isFiniteNumber(atMs) || typeof requestId !== 'string' || requestId.length > 128) return;
  if ((method === 'thread/start' && /^startup-thread-start-[\w-]+$/.test(requestId)) ||
      (method === 'thread/resume' && /^\d+$/.test(requestId))) return { atMs, method, requestId };
}

type Selections = Pick<DaemonConnection, 'events' | 'initial' | 'initialRequest' | 'startupSkillsAt' | 'temporaryThreadIds'>;

// A temporary structured request uses the foreground connection, including
// its thread/started notification. Keep the connection timing but never use
// it to select a thread. Reconcile both sides before compaction: an old HUD
// may have saved the helper without its request ID, and the real startup may
// now exist only in that same snapshot.
function mergeSelections(connection: DaemonConnection, incoming: Selections): void {
  const request = incoming.initialRequest;
  if (request && (!connection.initialRequest || request.atMs < connection.initialRequest.atMs)) {
    connection.initialRequest = request;
  }
  if (incoming.startupSkillsAt !== undefined) {
    connection.startupSkillsAt = Math.min(connection.startupSkillsAt ?? Infinity, incoming.startupSkillsAt);
  }
  const temporary = new Set(connection.temporaryThreadIds);
  for (const id of incoming.temporaryThreadIds ?? []) temporary.add(id);
  const isTemporary = (event: ThreadEvent) => event.requestId?.startsWith('temporary-structured-');
  for (const event of [...incoming.events, incoming.initial]) {
    if (event?.threadId && isTemporary(event)) temporary.add(event.threadId);
  }
  const selectable = (event: ThreadEvent) =>
    !isTemporary(event) && !(event.threadId && temporary.has(event.threadId));
  let initial = connection.initial && selectable(connection.initial)
    ? connection.initial : connection.events.find(selectable);
  if (incoming.initial && selectable(incoming.initial)) initial = firstSelection(initial, incoming.initial);
  // A single batch may contain both a fresh prompt and its resolved ID.
  for (const event of incoming.events) {
    if (selectable(event)) initial = firstSelection(initial, event);
  }
  if (initial) connection.initial = initial;
  else delete connection.initial;
  if (temporary.size) connection.temporaryThreadIds = [...temporary];
  connection.events = compactEvents([...connection.events, ...incoming.events].filter(selectable));
}

/**
 * Thread events oldest first, each run on one thread folded into its latest
 * row: only the switches between threads matter, and a long stay would
 * otherwise keep every row of it.
 */
function compactEvents(events: readonly ThreadEvent[]): ThreadEvent[] {
  const resolvedStarts = new Set(events.filter(event => event.threadId &&
    event.method === 'thread/start' && event.requestId).map(event => event.requestId));
  const filtered = events.filter(event => event.threadId || !resolvedStarts.has(event.requestId));

  // Build a strict total order that preserves numeric requestId order even when
  // old requests finish late, without creating cycles against string requestIds.
  const isNumericId = (id: string | undefined): id is string => Boolean(id && /^\d+$/.test(id));
  const tierOf = (event: ThreadEvent): number =>
    event.requestId?.startsWith('startup-thread-') ? 0 : 1;

  interface SortEntry {
    event: ThreadEvent;
    tier: number;
    numericId: bigint | null;
    effectiveAtMs: number;
    originalIndex: number;
  }

  const entries: SortEntry[] = filtered.map((event, originalIndex) => ({
    event,
    tier: tierOf(event),
    numericId: isNumericId(event.requestId) ? BigInt(event.requestId) : null,
    effectiveAtMs: event.atMs,
    originalIndex,
  }));

  // Assign monotonically non-decreasing effective timestamps to numeric
  // requests ordered by requestId so an earlier request arriving late never
  // sorts after a later request or forms a cycle with string-ID events.
  const numericEntries = entries
    .filter((entry): entry is SortEntry & { numericId: bigint } => entry.tier === 1 && entry.numericId !== null)
    .sort((left, right) => (left.numericId < right.numericId ? -1 : left.numericId > right.numericId ? 1 : left.event.atMs - right.event.atMs));
  for (let i = numericEntries.length - 2; i >= 0; i--) {
    if (numericEntries[i].effectiveAtMs > numericEntries[i + 1].effectiveAtMs) {
      numericEntries[i].effectiveAtMs = numericEntries[i + 1].effectiveAtMs;
    }
  }

  entries.sort((left, right) => {
    if (left.tier !== right.tier) return left.tier - right.tier;
    if (left.effectiveAtMs !== right.effectiveAtMs) return left.effectiveAtMs - right.effectiveAtMs;
    if (left.numericId !== null && right.numericId !== null && left.numericId !== right.numericId) {
      return left.numericId < right.numericId ? -1 : 1;
    }
    if (left.event.atMs !== right.event.atMs) return left.event.atMs - right.event.atMs;
    return left.originalIndex - right.originalIndex;
  });
  const ordered = entries.map(entry => entry.event);
  const compacted: ThreadEvent[] = [];
  const forks = new Set<string>();
  for (const event of ordered) {
    // Interleaving main and /side turns must not lose the fork's origin.
    // A later explicit start or resume is new selection evidence.
    const id = event.threadId;
    if (id) {
      if (event.method === 'thread/fork' || event.forked) forks.add(id);
      else if (event.method === 'thread/start' || event.method === 'thread/resume') forks.delete(id);
    }
    const selection = id && event.method === 'turn/start' && forks.has(id)
      ? { ...event, forked: true } : event;
    const previous = compacted[compacted.length - 1];
    if (previous?.threadId === event.threadId) {
      compacted[compacted.length - 1] = selection;
    } else {
      compacted.push(selection);
    }
  }
  return compacted;
}

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

/** A LedgerSnapshot read back from disk; malformed entries are dropped. */
export function reviveLedgerSnapshot(raw: unknown, daemonStartedAt?: number): LedgerSnapshot | null {
  const value = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  if (
    typeof value.processUuid !== 'string' ||
    !pidOfProcessUuid(value.processUuid) ||
    !isFiniteNumber(value.lastRowId) ||
    !Array.isArray(value.connections) ||
    !Array.isArray(value.connectedAtMs)
  ) {
    return null;
  }
  const connections: Array<[number, DaemonConnection]> = [];
  for (const entry of value.connections as unknown[]) {
    const [id, item] = Array.isArray(entry) ? entry : [];
    const { firstMs, lastMs, client, events, initial, owner, temporaryThreadIds } = (item ?? {}) as Record<string, unknown>;
    if (
      !Number.isInteger(id) ||
      !isFiniteNumber(firstMs) ||
      !isFiniteNumber(lastMs) ||
      (client !== null && typeof client !== 'string') ||
      !Array.isArray(events)
    ) {
      continue;
    }
    const valid = (event: unknown): event is ThreadEvent =>
        typeof event === 'object' &&
        event !== null &&
        isFiniteNumber((event as ThreadEvent).atMs) &&
        typeof (event as ThreadEvent).method === 'string' &&
        ((typeof (event as ThreadEvent).threadId === 'string' && (event as ThreadEvent).threadId !== '') ||
          ((event as ThreadEvent).threadId === null && (event as ThreadEvent).method === 'thread/start' &&
            typeof (event as ThreadEvent).requestId === 'string')) &&
        ((event as ThreadEvent).requestId === undefined || typeof (event as ThreadEvent).requestId === 'string') &&
        ((event as ThreadEvent).forked === undefined || typeof (event as ThreadEvent).forked === 'boolean');
    const knownOwner = owner as Partial<DaemonClient> | null;
    if (owner !== undefined && owner !== null && (!knownOwner || typeof knownOwner.pid !== 'string' ||
      !/^\d+$/.test(knownOwner.pid) || !isFiniteNumber(knownOwner.startMs))) return null;
    if (initial !== undefined && (!valid(initial) || initial.atMs < firstMs || initial.atMs > lastMs)) return null;
    const connection: DaemonConnection = { firstMs, lastMs, client, events: [],
      ...(owner !== undefined ? { owner: knownOwner as DaemonClient | null } : {}) };
    const { initialRequest: rawRequest, startupSkillsAt } = item as DaemonConnection;
    if (isFiniteNumber(startupSkillsAt) && startupSkillsAt >= firstMs && startupSkillsAt <= lastMs) {
      connection.startupSkillsAt = startupSkillsAt;
    }
    const request = startupSpan(rawRequest?.atMs, rawRequest?.method, rawRequest?.requestId);
    if (request && request.atMs >= firstMs && request.atMs <= lastMs) connection.initialRequest = request;
    mergeSelections(connection, { events: events.filter(valid), initial: initial as ThreadEvent | undefined,
      temporaryThreadIds: Array.isArray(temporaryThreadIds)
        ? temporaryThreadIds.filter(id => typeof id === 'string' && id !== '') : undefined });
    connections.push([id as number, connection]);
  }
  let connectedAtMs = (value.connectedAtMs as unknown[]).filter(
    (entry): entry is [string, number] =>
      Array.isArray(entry) && /^\d+$/.test(String(entry[0])) && isFiniteNumber(entry[1])
  );
  if (daemonStartedAt !== undefined && connectedAtMs.some(([, at]) => at < daemonStartedAt)) {
    // Older writers rounded the SQL cutoff down to a second. Their cached
    // owner can carry the very same pre-restart claim as their connect line.
    const lines = new Map(connectedAtMs);
    for (const [, connection] of connections) {
      const at = connection.owner && lines.get(connection.owner.pid);
      if (at != null && at < daemonStartedAt && matchesConnectLine(connection, at)) delete connection.owner;
    }
    connectedAtMs = connectedAtMs.filter(([, at]) => at >= daemonStartedAt);
  }
  if (value.confirmedOwners !== true) {
    // An old HUD can still write a timing guess into the shared file. Keep
    // its pruned history and owners backed by a connect line or reconnect,
    // but never let an uncorroborated startup guess veto a later connect.
    const lines = new Map(connectedAtMs);
    for (const [, connection] of connections) {
      const owner = connection.owner;
      if (!owner || connection.firstMs > owner.startMs + STARTUP_WINDOW_MS ||
        (daemonStartedAt !== undefined && owner.startMs < daemonStartedAt - START_SLACK_MS)) continue;
      const connected = lines.get(owner.pid);
      if (connected === undefined || connected < owner.startMs - START_SLACK_MS ||
        !matchesConnectLine(connection, connected)) delete connection.owner;
    }
  }
  const turns = Array.isArray(value.turns) ? value.turns.filter(
    (entry): entry is [string, number] => Array.isArray(entry) && typeof entry[0] === 'string' &&
      entry[0] !== '' && isFiniteNumber(entry[1])).slice(-64) : undefined;
  return { processUuid: value.processUuid, lastRowId: value.lastRowId, confirmedOwners: true, connections, connectedAtMs,
    ...(turns ? { turns } : {}) };
}

/**
 * Connection book of one daemon, fed incrementally with log rows (oldest
 * first). Rows of other processes only contribute TUI connect lines.
 */
export class DaemonLedger {
  readonly connections = new Map<number, DaemonConnection>();
  /** Start of each thread's latest user turn, not its latest output arrival. */
  readonly turns = new Map<string, number>();
  /** Latest `connected app-server` line per TUI pid. */
  readonly connectedAtMs = new Map<string, number>();
  lastRowId = 0;
  /** `pid:<PID>:<UUID>` of the daemon, once one of its rows was read. */
  processUuid: string | null = null;

  constructor(readonly daemonPid: string) {}

  recordConnect(pid: string, atMs: number): void {
    this.connectedAtMs.set(pid, Math.max(this.connectedAtMs.get(pid) ?? atMs, atMs));
  }

  ingest(rows: readonly LedgerRow[]): void {
    // Sort and compact once per connection per page, not once per row.
    const pending = new Map<DaemonConnection, ThreadEvent[]>();
    for (const row of rows) {
      if (row.id > this.lastRowId) {
        this.lastRowId = row.id;
      }
      const pid = pidOfProcessUuid(row.processUuid);
      if (!pid) {
        continue;
      }
      if (row.body.startsWith('connected app-server')) {
        this.recordConnect(pid, row.tsMs);
        continue;
      }
      if (pid !== this.daemonPid) {
        continue;
      }
      if (this.processUuid && this.processUuid !== row.processUuid) {
        // PID reuse is a new server, even if its connection numbers repeat.
        // Preserve connect timestamps near or after this new daemon's timestamp
        // in case a new TUI's connect line arrived earlier in the same batch.
        pending.clear();
        this.connections.clear();
        for (const [connectPid, atMs] of this.connectedAtMs) {
          if (atMs < row.tsMs - CONNECT_TOLERANCE_MS) {
            this.connectedAtMs.delete(connectPid);
          }
        }
        this.turns.clear();
      }
      this.processUuid = row.processUuid;
      if (row.threadId && (row.target === 'codex_core::session::turn' ||
        row.target === 'codex_core::session::world_state') &&
        row.body.startsWith(`session_loop{thread_id=${row.threadId}}:`)) {
        const turn = /codex\.turn_input\{conversation\.id=([\da-f-]+) turn\.id="([\da-f]{8}-[\da-f]{4}-7[\da-f]{3}-[\da-f]{4}-[\da-f]{12})"/.exec(row.body);
        if (turn?.[1] === row.threadId) {
          // Codex turn IDs are UUIDv7: the first 48 bits are creation time.
          // Using the row timestamp would mistake late old-turn output for
          // input after /clear when Codex has pruned the original start row.
          const startedAt = parseInt(turn[2].slice(0, 13).replace('-', ''), 16);
          if (startedAt <= row.tsMs + 2000 && startedAt > (this.turns.get(row.threadId) ?? 0)) {
            this.turns.delete(row.threadId);
            this.turns.set(row.threadId, startedAt);
            if (this.turns.size > 64) this.turns.delete(this.turns.keys().next().value!);
          }
        }
      }
      const span = parseConnectionSpan(row.body) ?? parseResumeResponse(row);
      if (!span) {
        continue;
      }
      let connection = this.connections.get(span.connectionId);
      if (!connection) {
        connection = { firstMs: row.tsMs, lastMs: row.tsMs, client: null, events: [] };
        this.connections.set(span.connectionId, connection);
      }
      connection.firstMs = Math.min(connection.firstMs, row.tsMs);
      connection.lastMs = Math.max(connection.lastMs, row.tsMs);
      if (span.client) {
        connection.client = span.client;
      }
      const { requestId } = span;
      if (!row.threadId && span.client === 'codex-tui' && span.method === 'skills/list' &&
          /^startup-skills-list-[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(requestId ?? '') &&
          /^app_server\.request\{[^}]*\brpc\.transport="unix_socket"/.test(row.body)) {
        connection.startupSkillsAt = Math.min(connection.startupSkillsAt ?? Infinity, row.tsMs);
      }
      if (!row.threadId && span.client === 'codex-tui' && row.tsMs - connection.firstMs <= STARTUP_WINDOW_MS &&
          (!connection.initialRequest || row.tsMs < connection.initialRequest.atMs)) {
        const request = startupSpan(row.tsMs, span.method, requestId);
        if (request) connection.initialRequest = request;
      }
      const freshStart = !row.threadId && requestId && span.method === 'thread/start' &&
        span.client === 'codex-tui' && row.target === 'codex_app_server::outgoing_message' &&
        /: app-server event: thread\/started(?:\s|$)/.test(row.body);
      if ((row.threadId || freshStart) && span.method && THREAD_METHODS.has(span.method)) {
        const event = { atMs: row.tsMs, method: span.method, threadId: row.threadId || null,
          ...(requestId ? { requestId } : {}) };
        const events = pending.get(connection);
        if (events) events.push(event);
        else pending.set(connection, [event]);
      }
    }
    for (const [connection, events] of pending) mergeSelections(connection, { events });
  }

  /** Facts as plain JSON; null until a row of the daemon itself was read. */
  snapshot(): LedgerSnapshot | null {
    if (!this.processUuid) {
      return null;
    }
    return {
      processUuid: this.processUuid,
      confirmedOwners: true,
      lastRowId: this.lastRowId,
      connections: [...this.connections].map(([id, connection]) => [
        id,
        { ...connection, events: [...connection.events] },
      ]),
      connectedAtMs: [...this.connectedAtMs],
      ...(this.turns.size ? { turns: [...this.turns] } : {}),
    };
  }

  /**
   * Fold in what another HUD process recorded of this same daemon process.
   * Rows Codex has pruned since live on only there, so facts are united:
   * the earliest first request, the latest activity, every thread switch.
   * Only this reader can commit its cursor. A peer may have scanned a
   * different time window or advanced beyond a subsequent row-id reset.
   * False (and nothing merged) until this ledger has seen its daemon's rows,
   * and for any other daemon process.
   */
  merge(snapshot: LedgerSnapshot): boolean {
    if (!this.processUuid || snapshot.processUuid !== this.processUuid) {
      return false;
    }
    for (const [id, theirs] of snapshot.connections) {
      const mine = this.connections.get(id);
      const owner = mergeOwner(mine?.owner, theirs.owner);
      const connection: DaemonConnection = {
        ...mine,
        firstMs: Math.min(mine?.firstMs ?? theirs.firstMs, theirs.firstMs),
        lastMs: Math.max(mine?.lastMs ?? theirs.lastMs, theirs.lastMs),
        client: mine?.client ?? theirs.client,
        events: mine?.events ?? [],
        ...(owner !== undefined ? { owner } : {}),
      };
      mergeSelections(connection, theirs);
      this.connections.set(id, connection);
    }
    for (const [pid, atMs] of snapshot.connectedAtMs) {
      this.recordConnect(pid, atMs);
    }
    for (const [threadId, startedAt] of snapshot.turns ?? []) {
      this.turns.set(threadId, Math.max(this.turns.get(threadId) ?? 0, startedAt));
    }
    while (this.turns.size > 64) this.turns.delete(this.turns.keys().next().value!);
    return true;
  }

  pairOwners(clients: readonly DaemonClient[], pairs: ReadonlyMap<string, number>, inferred: ReadonlySet<string>): void {
    for (const client of clients) {
      // Timing is enough to show a tentative selection, never to publish a
      // permanent owner that could veto another client's later connect line.
      if (inferred.has(client.pid)) continue;
      const id = pairs.get(client.pid);
      const connection = id === undefined ? undefined : this.connections.get(id);
      if (connection && Number.isFinite(client.startMs)) {
        connection.owner = mergeOwner(connection.owner, { pid: client.pid, startMs: client.startMs });
      }
    }
  }

  /** A second reader can resume the same root one poll after the first.
   * Reconcile after both ingestion and peer merges, before reusing a pair. */
  revokeDuplicateReconnects(daemonStartedAtMs: number): boolean {
    const resumes = new Map<string, DaemonConnection[]>();
    for (const connection of this.connections.values()) {
      const thread = reconnectThread(connection, daemonStartedAtMs);
      if (!thread) continue;
      const group = resumes.get(thread);
      if (group) group.push(connection);
      else resumes.set(thread, [connection]);
    }
    let revoked = false;
    for (const group of resumes.values()) {
      if (group.length < 2) continue;
      for (const connection of group) {
        if (!isRecoveredOwner(connection, daemonStartedAtMs, this.connectedAtMs)) continue;
        delete connection.owner;
        revoked = true;
      }
    }
    return revoked;
  }

  /**
   * Expire old unowned connections. Callers retain connections identified
   * for surviving TUIs: request silence is not evidence of process exit.
   * Keep connect lines next to retained connections as identity evidence.
   */
  prune(nowMs: number, retainedConnections: ReadonlySet<number> = new Set()): void {
    for (const [id, connection] of this.connections) {
      if (connection.lastMs < nowMs - LEDGER_KEEP_MS && !retainedConnections.has(id)) {
        this.connections.delete(id);
      }
    }
    const retained = [...this.connections.values()];
    for (const [pid, atMs] of this.connectedAtMs) {
      if (
        atMs < nowMs - LEDGER_KEEP_MS &&
        !retained.some(connection => matchesConnectLine(connection, atMs))
      ) {
        this.connectedAtMs.delete(pid);
      }
    }
  }
}

/**
 * Pair daemon connections with TUI processes: pid -> connection id.
 *
 * - Only session connections are paired: at least one thread request, and a
 *   client name that mentions `tui` (or none). A TUI's probe connection meets
 *   its connect line as closely as the real one does and, with the lower id,
 *   won the old order pass. Activity timestamps never determine ownership:
 *   a surviving TUI may be silent for hours while another pane is active.
 * - First pass: the TUI's own connect line, when exactly one connection and
 *   exactly one TUI meet within CONNECT_TOLERANCE_MS. This pass may correct a
 *   remembered pairing (`fixed`).
 * - Startup evidence is a fallback only when one connection has one possible
 *   owner. Known neighbours bound the connection IDs; overlapping startup
 *   windows without enough evidence remain unpaired.
 * TUIs left unpaired stay unbound; callers must not guess for them.
 */
export function mapConnectionsToClients(
  clients: readonly DaemonClient[],
  connections: ReadonlyMap<number, DaemonConnection>,
  connectedAtMs: ReadonlyMap<string, number>,
  _nowMs: number,
  fixed?: ReadonlyMap<string, number>,
  lifecycle?: { daemonStartedAtMs: number | undefined; inferred?: Set<string> }
): Map<string, number> {
  lifecycle?.inferred?.clear();
  const candidates = [...connections.entries()]
    .filter(([, connection]) => {
      const client = (connection.client ?? '').toLowerCase();
      return connection.events.length > 0 && (!client || client.includes('tui'));
    })
    .map(([id]) => id);
  candidates.sort((left, right) => left - right);

  const ownerMatchesClient = (owner: DaemonClient, client: DaemonClient): boolean =>
    owner.pid === client.pid && owner.startMs === client.startMs;

  const pairs = new Map<string, number>();
  const taken = (id: number) => [...pairs.values()].includes(id);
  for (const client of clients) {
    // A PID alone cannot inherit an old owner's connection, even via a
    // cached pairing. An independent, unowned connect line is checked below.
    if (!Number.isFinite(client.startMs)) continue;
    const recorded = candidates.filter(id => {
      const owner = connections.get(id)?.owner;
      return owner && ownerMatchesClient(owner, client);
    });
    const pinned = fixed?.get(client.pid);
    if (recorded.length > 1 || (recorded.length && pinned !== undefined && pinned !== recorded[0])) continue;
    const remembered = pinned ?? recorded[0];
    const rememberedConnection = remembered === undefined ? undefined : connections.get(remembered);
    const firstMs = rememberedConnection?.firstMs;
    const owner = rememberedConnection?.owner;
    if (remembered !== undefined && candidates.includes(remembered) && !taken(remembered) &&
      owner !== null && (!owner || ownerMatchesClient(owner, client)) &&
      [...(fixed?.values() ?? [])].filter(id => id === remembered).length <= 1 &&
      (firstMs ?? 0) >= client.startMs - START_SLACK_MS) {
      pairs.set(client.pid, remembered);
    }
  }

  const connectClaimant = new Map<number, string | null>();
  const nearCount = new Map<string, number>();
  const live = new Map(clients.map(client => [client.pid, client]));
  for (const [pid, connectedAt] of connectedAtMs) {
    const client = live.get(pid);
    const startup = client && (!Number.isFinite(client.startMs) ||
      (connectedAt >= client.startMs - START_SLACK_MS && connectedAt <= client.startMs + STARTUP_WINDOW_MS))
      ? client : undefined;
    const near = candidates.filter(id => matchesConnectLine(connections.get(id)!, connectedAt, startup));
    // A departed TUI can still own a historical connection. Its line must
    // prevent another live client claiming it, including through startup order.
    if (near.length && client && (!Number.isFinite(client.startMs) || connectedAt >= client.startMs - START_SLACK_MS)) {
      nearCount.set(pid, near.length);
    }
    for (const id of near) connectClaimant.set(id, connectClaimant.has(id) ? null : pid);
  }
  for (const [id, owner] of connectClaimant) {
    if (owner === null || nearCount.get(owner) !== 1) continue;
    const connection = connections.get(id)!;
    const client = live.get(owner)!;
    const recorded = connection.owner;
    if (recorded === null || (recorded && !ownerMatchesClient(recorded, client)) ||
        (Number.isFinite(client.startMs) && connection.firstMs < client.startMs - START_SLACK_MS)) continue;
    for (const [pid, pairedId] of pairs) {
      if (pairedId === id && pid !== owner) pairs.delete(pid);
    }
    pairs.set(owner, id);
    if (!Number.isFinite(client.startMs)) lifecycle?.inferred?.add(owner);
  }

  // Without a birth or an exact match, this client could be another owner
  // of any remaining connection. Do not silently remove it from contention.
  if (clients.some(client => !Number.isFinite(client.startMs) && !pairs.has(client.pid))) return pairs;
  const ordered = clients
    .filter((client) => Number.isFinite(client.startMs))
    .sort((left, right) => left.startMs - right.startMs);
  let changed = true;
  while (changed) {
    changed = false;
    const possible = new Map<string, number[]>();
    for (const [index, client] of ordered.entries()) {
      if (pairs.has(client.pid) || nearCount.has(client.pid)) continue;
      // Reconnecting clients race after a daemon restart. Their original
      // process start order says nothing about the new connection numbering.
      if (lifecycle && (lifecycle.daemonStartedAtMs === undefined ||
        client.startMs < lifecycle.daemonStartedAtMs - START_SLACK_MS)) {
        continue;
      }
      const before = ordered.slice(0, index).map((c) => pairs.get(c.pid)).filter(
        (id): id is number => id !== undefined
      );
      const after = ordered.slice(index + 1).map((c) => pairs.get(c.pid)).filter(
        (id): id is number => id !== undefined
      );
      const low = Math.max(-1, ...before);
      const high = Math.min(Number.POSITIVE_INFINITY, ...after);
      possible.set(client.pid, candidates.filter(id => {
        // A timing match cannot reclaim a known owner's connection after
        // exit or overrule conflicting ownership (null) in a shared ledger.
        const { firstMs, owner } = connections.get(id)!;
        if (owner !== undefined) return false;
        return id > low && id < high && !taken(id) && !connectClaimant.has(id) &&
          firstMs >= client.startMs - START_SLACK_MS && firstMs <= client.startMs + STARTUP_WINDOW_MS;
      }));
    }
    for (const [pid, ids] of possible) {
      if (ids.length === 1 && [...possible.values()].filter(other => other.includes(ids[0])).length === 1) {
        pairs.set(pid, ids[0]);
        lifecycle?.inferred?.add(pid);
        changed = true;
      }
    }
  }
  return pairs;
}

/**
 * Recover a reconnect only from a unique continuity chain: an exact old
 * connect-line pairing, its final thread, and the new connection's initial
 * thread/resume. Missing/pruned history or duplicate readers stay unpaired.
 */
export async function mapReconnectedClients(
  clients: readonly DaemonClient[],
  connections: ReadonlyMap<number, DaemonConnection>,
  previousLedgers: readonly DaemonLedger[],
  daemonStartedAtMs: number,
  selectEvent: (events: readonly ThreadEvent[]) => Promise<ThreadEvent | undefined>,
  tuiTranscripts: ReadonlyMap<string, ReadonlySet<string>> = new Map()
): Promise<Map<string, number>> {
  const history = new Map<string, DaemonConnection[]>();
  const oldClients = clients.filter((c) => c.startMs < daemonStartedAtMs - START_SLACK_MS);
  for (const ledger of previousLedgers) {
    // Check the actual birth even for an old connect line. Never infer the
    // owner of a historical connection by launch order or elimination.
    const exact = mapConnectionsToClients(oldClients, ledger.connections, ledger.connectedAtMs,
      daemonStartedAtMs, undefined, { daemonStartedAtMs: undefined });
    // A pre-owner snapshot may have lost a TUI's startup log. Its own
    // transcript and a uniquely matching connection at its birth corroborate
    // each other. A recap from another time alone cannot claim a connection.
    const nearBirth = (client: DaemonClient, conn: DaemonConnection) =>
      Math.abs(conn.firstMs - client.startMs) <= START_SLACK_MS;
    const legacy = [...ledger.connections].filter(([, conn]) => conn.owner === undefined &&
      conn.client === 'codex-tui' && conn.events.length && conn.lastMs < daemonStartedAtMs);
    for (const client of oldClients) {
      if (exact.has(client.pid) || !tuiTranscripts.has(client.pid)) continue;
      const near = legacy.filter(([, conn]) => nearBirth(client, conn));
      if (near.length !== 1) continue;
      const [cid, conn] = near[0];
      const thread = (await selectEvent(conn.events))?.threadId;
      if (thread && tuiTranscripts.get(client.pid)?.has(thread) &&
        oldClients.filter(c => nearBirth(c, conn)).length === 1 && ![...exact.values()].includes(cid) &&
        ![...ledger.connectedAtMs.values()].some(at => matchesConnectLine(conn, at))) {
        exact.set(client.pid, cid);
      }
    }
    for (const [pid, id] of exact) {
      const old = ledger.connections.get(id);
      const client = oldClients.find(c => c.pid === pid)!;
      if (!old || old.firstMs < client.startMs || old.lastMs >= daemonStartedAtMs ||
        old.owner === null || (old.owner && (old.owner.pid !== pid || old.owner.startMs !== client.startMs))) continue;
      const previous = history.get(pid) ?? [];
      previous.push(old);
      history.set(pid, previous);
    }
  }
  const candidates = new Map<string, number[]>();
  const unique = new Set<string>();
  for (const [pid, previous] of history) {
    // A proved connection of a later daemon supersedes a generation that
    // had already ended. Overlapping contradictory claims remain blockers.
    const latestBirth = Math.max(...previous.map(c => c.firstMs));
    const threads = new Set<string | null>();
    for (const connection of previous) {
      if (connection.lastMs < latestBirth) continue;
      // The latest request may belong to an unpersisted /side conversation.
      // Use the same selection as the live HUD before matching a resume.
      threads.add((await selectEvent(connection.events))?.threadId ?? null);
    }
    if (threads.size === 1 && !threads.has(null)) unique.add(pid);
    const ids: number[] = [];
    for (const [id, connection] of connections) {
      const thread = reconnectThread(connection, daemonStartedAtMs);
      if (thread && threads.has(thread)) ids.push(id);
    }
    candidates.set(pid, ids);
  }
  const pairs = new Map<string, number>();
  for (const [pid, ids] of candidates) {
    if (unique.has(pid) && ids.length === 1 && [...candidates.values()].filter(v => v.includes(ids[0])).length === 1) {
      pairs.set(pid, ids[0]);
    }
  }
  return pairs;
}
