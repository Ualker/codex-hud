/**
 * Session finder for locating active/recent Codex session rollout files
 * Searches ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl
 */

import * as fs from 'fs';
import * as path from 'path';
import { execFile } from 'child_process';
import { isDeepStrictEqual, promisify } from 'util';
import { getCodexDataNamespace, getCodexHome, getSessionsDir } from '../utils/codex-path.js';
import { getPaneProcessId, readProcessTable } from './process-probes.js';
import { sanitizeDisplayText } from '../utils/display-text.js';
import { querySqlite, readSqliteRevision } from './sqlite.js';
import { getProcessStartTimesMs } from './process-start-times.js';
import { verifyLegacyDaemonLedger } from './legacy-daemon-ledger.js';
import { readSharedSnapshot, writeSharedSnapshot } from '../utils/shared-snapshot.js';
import {
  extractCodexRuntimeHookState,
  isCodexProcessCommand,
} from './runtime-hooks.js';
import { isProcessAlive } from './codex-liveness.js';
import {
  DaemonLedger,
  isInteractiveCodexCommand,
  isManagedDaemonCommand,
  mapConnectionsToClients,
  mapReconnectedClients,
  pidOfProcessUuid,
  reviveLedgerSnapshot,
  type DaemonClient,
  type LedgerRow,
  type LedgerSnapshot,
} from './codex-daemon.js';
import type { SessionInfo } from '../types.js';
import { normalizePath, parseRolloutFilename, peekRolloutMetadata, peekRolloutCwd, findRolloutsInDays, findMostRecentRollout, findActiveRollouts, findRolloutBySessionId, type SessionFile } from './rollout-discovery.js';
export { peekRolloutMetadata, findMostRecentRollout, findActiveRollouts, findRolloutBySessionId, type SessionFile } from './rollout-discovery.js';
import { getStateDatabaseCandidates } from './state-databases.js';

const DEFAULT_LOOKBACK_DAYS = 30;
const TARGET_START_TOLERANCE_MS = 10 * 60 * 1000;
const PANE_SNAPSHOT_STALE_TOLERANCE_MS = 30 * 1000;

// Spawned probes (tmux/ps/sqlite3) can take multiple seconds on a loaded
// machine purely from process startup overhead; a tight timeout makes binding
// fail randomly.
const PROBE_TIMEOUT_MS = 8000;

// Probes run off the event loop; under load a spawn can take seconds and
// must never freeze the render loop (execFileSync did exactly that).
const execFileAsync = promisify(execFile);
// Full pane->thread resolution is expensive (subprocess spawns); throttle it so
// the 1s render loop reuses the cached binding.
const FULL_RESOLVE_INTERVAL_MS = 4000;
// While consecutive resolves keep returning the same session, the cadence
// backs off toward this cap; any change, force, or probe failure restores the
// base cadence. Bounded so a same-pane /new or /resume switch (no watcher
// event guaranteed) is still noticed promptly.
const FULL_RESOLVE_INTERVAL_MAX_MS = 12_000;
// Cap while the HUD is in deep idle: full resolves spawn ps/tmux and query
// sqlite, and a session quiet for 10+ minutes does not need them every 12s.
// Watcher-driven wake signals restore the base cap before anything new must
// be noticed.
const FULL_RESOLVE_INTERVAL_DEEP_IDLE_MAX_MS = 60_000;
const FULL_RESOLVE_BACKOFF_FACTOR = 1.5;
// How far back to look for log rows tying a process to a thread.
const THREAD_CANDIDATE_WINDOW_MS = 24 * 60 * 60 * 1000;
// A confirmed thread must out-log the bound thread by this margin before the
// HUD rebinds (a /new or /resume switch, not interleaved concurrent logging).
const THREAD_SWITCH_MARGIN_MS = 10 * 1000;
const MAX_THREAD_CANDIDATES = 8;
// How long a "nothing known yet" verdict for a thread is trusted before
// re-querying. Kept short so a /new session is promoted quickly once its
// rollout file / state row lands; noteRolloutAppeared() bypasses it entirely.
const THREAD_FACTS_NEGATIVE_TTL_MS = 5 * 1000;
// A resumed thread can move to a new rollout without changing its id.
const THREAD_FACTS_TTL_MS = 30 * 1000;

interface PaneSnapshot {
  threadId: string;
  nonce: bigint;
  server: string | null;
}

export { getCodexHome, getSessionsDir };

const SHELL_SNAPSHOTS_SUBDIR = 'shell_snapshots';
const ARCHIVED_SESSIONS_SUBDIR = 'archived_sessions';
const LOG_SESSION_PATH_PREFIX = 'codex-log://';

function parseSnapshotFilename(filename: string): { threadId: string; nonce: bigint } | null {
  const match = filename.match(/^([a-f0-9-]+)\.(\d+)\.[^.]+$/);
  if (!match) {
    return null;
  }

  try {
    return {
      threadId: match[1],
      nonce: BigInt(match[2]),
    };
  } catch {
    return null;
  }
}

// TMUX identifies the socket, server PID and session number. The same server
// can move a pane between sessions, and socket paths can contain commas.
function tmuxServer(value: string | undefined): string | null {
  return value?.match(/^(.+,\d+),\d+$/)?.[1] ?? null;
}

interface SnapshotOwner { pane: string; server: string | null }
interface CachedSnapshot { version: string; owner: SnapshotOwner | null }

function snapshotVersion(stat: fs.BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function readSnapshotOwner(file: string, version: string, cache: Map<string, CachedSnapshot>): SnapshotOwner | null {
  const cached = cache.get(file);
  if (cached?.version === version) return cached.owner;
  const body = fs.readFileSync(file, 'utf8');
  if (snapshotVersion(fs.statSync(file, { bigint: true })) !== version) return null;
  const assignments = /^(?:(?:export|(?:declare|typeset)\s+-[a-zA-Z]*x[a-zA-Z]*)\s+)?(TMUX|TMUX_PANE)=(?:'([^'\n]*)'|"([^"\n]*)"|([^\n]*))/gm;
  let pane = '', serverValue: string | undefined;
  for (const match of body.matchAll(assignments)) {
    const value = (match[2] ?? match[3] ?? match[4]).trim();
    if (match[1] === 'TMUX') serverValue = value;
    else pane = value;
  }
  const server = tmuxServer(serverValue);
  const owner = pane && (serverValue === undefined || server) ? { pane, server } : null;
  cache.set(file, { version, owner });
  return owner;
}

function snapshotTimestampFromNonce(nonce: bigint): Date | null {
  const milliseconds = nonce / 1_000_000n;
  const timestamp = Number(milliseconds);
  const minReasonableTimestamp = Date.UTC(2020, 0, 1);
  const maxReasonableTimestamp = Date.UTC(2100, 0, 1);

  if (
    !Number.isSafeInteger(timestamp) ||
    timestamp < minReasonableTimestamp ||
    timestamp > maxReasonableTimestamp
  ) {
    return null;
  }

  return new Date(timestamp);
}

function findSnapshotForPane(
  pane: string, server: string | null, since: number, cache: Map<string, CachedSnapshot>,
  acceptedLegacy: string | null, scopedHighWater: bigint | null, multipleServers: boolean
): PaneSnapshot | 'ambiguous' | null {
  const dir = path.join(getCodexHome(), SHELL_SNAPSHOTS_SUBDIR);
  let files: Set<string>;
  try { files = new Set(fs.readdirSync(dir).map(name => path.join(dir, name))); }
  catch { cache.clear(); return null; }
  for (const file of cache.keys()) if (!files.has(file)) cache.delete(file);

  let exact: PaneSnapshot | null = null, legacy: PaneSnapshot | null = null;
  let foreign = false, ambiguous = false;
  for (const file of files) {
    const parsed = parseSnapshotFilename(path.basename(file));
    if (!parsed || (scopedHighWater !== null && parsed.nonce <= scopedHighWater)) continue;
    const created = snapshotTimestampFromNonce(parsed.nonce)?.getTime();
    if (created !== undefined && created < since) continue;
    try {
      const stat = fs.statSync(file, { bigint: true });
      if (!stat.isFile() || (created === undefined && Number(stat.mtimeMs) < since)) continue;
      const owner = readSnapshotOwner(file, snapshotVersion(stat), cache);
      if (!owner || owner.pane !== pane) continue;
      const candidate = { ...parsed, server: owner.server };
      if (owner.server) {
        if (owner.server !== server) foreign = true;
        else if (!exact || candidate.nonce > exact.nonce) exact = candidate;
      } else {
        if (legacy && legacy.threadId !== candidate.threadId) ambiguous = true;
        if (!legacy || candidate.nonce > legacy.nonce) legacy = candidate;
      }
    } catch { cache.delete(file); } // The writer can retire a snapshot during discovery.
  }
  if (exact) return exact;
  if (foreign || (legacy && multipleServers)) return 'ambiguous';
  // Outside a known server, older single-pane installs can advance a binding
  // they have already witnessed. A cold reader cannot choose among threads.
  return ambiguous && (server !== null || !acceptedLegacy) ? 'ambiguous' : legacy;
}

/**
 * Latest possible instant covered by a YYYY[/MM[/DD]] directory prefix,
 * interpreted in local time (rollout paths use local dates).
 */
function latestMsForDatePrefix(parts: readonly number[]): number {
  const [year, month, day] = parts;
  if (parts.length === 1) {
    return new Date(year + 1, 0, 1).getTime();
  }
  if (parts.length === 2) {
    return new Date(year, month, 1).getTime();
  }
  return new Date(year, month - 1, day + 1).getTime();
}

function findRolloutPathBySessionIdInRoot(
  rootDir: string,
  sessionId: string,
  sinceMs?: number
): string | null {
  if (!fs.existsSync(rootDir)) {
    return null;
  }

  let newest: SessionFile | null = null;
  const stack: { dir: string; dateParts: number[] }[] = [
    { dir: rootDir, dateParts: [] },
  ];

  while (stack.length > 0) {
    const frame = stack.pop();
    if (!frame) {
      continue;
    }

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(frame.dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      const fullPath = path.join(frame.dir, entry.name);
      if (entry.isDirectory()) {
        // Prune date directories that end before the requested window; keep
        // non-date directories (defensive against layout changes).
        if (
          sinceMs !== undefined &&
          frame.dateParts.length < 3 &&
          /^\d{1,4}$/.test(entry.name)
        ) {
          const dateParts = [...frame.dateParts, Number(entry.name)];
          if (latestMsForDatePrefix(dateParts) < sinceMs) {
            continue;
          }
          stack.push({ dir: fullPath, dateParts });
          continue;
        }
        stack.push({ dir: fullPath, dateParts: frame.dateParts });
        continue;
      }

      if (
        entry.isFile() &&
        parseRolloutFilename(entry.name)?.sessionId === sessionId
      ) {
        const candidate = buildSessionFile(fullPath, sessionId);
        if (candidate && (!newest || candidate.timestamp > newest.timestamp ||
          (candidate.timestamp.getTime() === newest.timestamp.getTime() && candidate.modifiedAt > newest.modifiedAt))) {
          newest = candidate;
        }
      }
    }
  }

  return newest?.path ?? null;
}

function buildSessionFile(filePath: string, expectedThreadId?: string): SessionFile | null {
  const parsed = parseRolloutFilename(path.basename(filePath));
  if (!parsed || peekRolloutMetadata(filePath)?.sessionId !== (expectedThreadId ?? parsed.sessionId)) {
    return null;
  }

  try {
    const stats = fs.statSync(filePath);
    return {
      path: filePath,
      sessionId: expectedThreadId ?? parsed.sessionId,
      timestamp: parsed.timestamp,
      size: stats.size,
      modifiedAt: stats.mtime,
    };
  } catch {
    return null;
  }
}

/**
 * Resolve an exact rollout by Codex thread id across active and archived
 * sessions. This intentionally does not use the local sqlite/log fallback:
 * subagent lifecycle tracking needs a concrete JSONL file to tail.
 */
export function findRolloutByThreadId(
  threadId: string,
  sinceMs?: number
): SessionFile | null {
  const codexHome = getCodexHome();
  const activePath = findRolloutPathBySessionIdInRoot(
    getSessionsDir(),
    threadId,
    sinceMs
  );
  if (activePath) {
    return buildSessionFile(activePath);
  }

  const archivedPath = findRolloutPathBySessionIdInRoot(
    path.join(codexHome, ARCHIVED_SESSIONS_SUBDIR),
    threadId,
    sinceMs
  );

  return archivedPath ? buildSessionFile(archivedPath) : null;
}

async function findSessionByThreadId(
  sessionId: string,
  targetCwd: string | null,
  knownRolloutPath?: string | null, knownLogDatabase?: string
): Promise<SessionFile | null> {
  if (knownRolloutPath) {
    // An authoritative path must not silently fall back to a superseded file.
    return buildSessionFile(knownRolloutPath, sessionId);
  }

  const rolloutSession = findRolloutByThreadId(sessionId);
  if (rolloutSession) {
    return rolloutSession;
  }

  return buildLogBackedSession(sessionId, targetCwd, knownLogDatabase);
}

function isThreadId(value: string): boolean {
  return /^[a-f0-9-]+$/i.test(value);
}

function escapeSqlString(value: string): string {
  return value.replace(/'/g, "''");
}

function getLogDatabaseCandidates(): string[] {
  const codexHome = getCodexHome();
  let entries: string[];

  try {
    entries = fs.readdirSync(codexHome);
  } catch {
    return [];
  }

  const databases: { file: string; modified: number }[] = [];
  for (const entry of entries) {
    if (!/^logs(?:_\d+)?\.sqlite$/.test(entry)) continue;
    const file = path.join(codexHome, entry);
    try {
      const stat = fs.statSync(file);
      if (stat.isFile()) databases.push({ file, modified: stat.mtimeMs });
    } catch { /* A schema may be retired during discovery. */ }
  }
  return databases.sort((left, right) => right.modified - left.modified).map(db => db.file);
}

interface ProcessTreeSnapshot {
  processIds: string[];
  commands: string[];
  /** Pids in the tree whose command line is a Codex invocation. */
  codexPids: string[];
  /**
   * Managed app-server daemons anywhere in the process table. Their subtrees
   * are never part of `processIds`: the daemon logs every pane's threads, so
   * the pane whose Codex launched it would otherwise see all of them.
   */
  daemonPids: string[];
  multipleTmuxServers: boolean;
  /** Innermost interactive Codex processes anywhere in the process table. */
  tuiPids: string[];
}

/**
 * How long a cached process tree is trusted while every Codex pid in it
 * lives. Children of Codex (tool commands) come and go without changing
 * which threads log, so only the Codex processes are checked.
 */
const PROCESS_TREE_CACHE_MAX_MS = 5 * 60_000;

interface CachedProcessTree {
  snapshot: ProcessTreeSnapshot;
  capturedAtMs: number;
}

async function getProcessTreeSnapshot(
  rootPid: string
): Promise<ProcessTreeSnapshot | null> {
  if (!/^\d+$/.test(rootPid)) {
    return { processIds: [], commands: [], codexPids: [], daemonPids: [], tuiPids: [], multipleTmuxServers: false };
  }

  const output = await readProcessTable();
  if (output === null) return null;

  const childrenByParent = new Map<string, string[]>();
  const commandsByPid = new Map<string, string>();
  for (const line of output.split('\n')) {
    const match = line.match(/^\s*(\d+)\s+(\d+)(?:\s+(.*))?$/);
    if (!match) {
      continue;
    }

    const pid = match[1];
    const parentPid = match[2];
    commandsByPid.set(pid, match[3] ?? '');
    const children = childrenByParent.get(parentPid) ?? [];
    children.push(pid);
    childrenByParent.set(parentPid, children);
  }

  const daemonPids: string[] = [];
  const interactive = new Set<string>();
  const excluded = new Set<string>();
  const tmuxServers = new Set<string>();
  for (const [pid, command] of commandsByPid) {
    // tmux servers parent the shell in each pane. Clients such as attach and
    // display-message do not. BSD ps commonly shows the server's original argv.
    if (childrenByParent.has(pid) && /^(?:\S*\/)?tmux(?:\s|:\s*server\b|$)/.test(command)) tmuxServers.add(pid);
    if (!isCodexProcessCommand(command)) continue;
    if (isInteractiveCodexCommand(command)) interactive.add(pid);
    else {
      excluded.add(pid); // Nested exec/review and app-server processes have their own threads.
      if (isManagedDaemonCommand(command)) daemonPids.push(pid);
    }
  }
  // The node launcher and the native binary both look like Codex; the TUI is
  // the innermost one (the daemon it may have spawned is not interactive).
  const tuiPids = [...interactive].filter(
    (pid) => !(childrenByParent.get(pid) ?? []).some((child) => interactive.has(child))
  );

  const result: string[] = [];
  const seen = new Set<string>();
  const queue = [rootPid];

  while (queue.length > 0 && result.length < 32) {
    const pid = queue.shift();
    if (!pid || seen.has(pid) || excluded.has(pid)) {
      continue;
    }

    seen.add(pid);
    result.push(pid);
    queue.push(...(childrenByParent.get(pid) ?? []));
  }

  const currentServerPid = tmuxServer(process.env.TMUX)?.match(/,(\d+)$/)?.[1];
  return {
    processIds: result,
    commands: result
      .map((pid) => commandsByPid.get(pid))
      .filter((command): command is string => Boolean(command)),
    codexPids: result.filter((pid) =>
      isCodexProcessCommand(commandsByPid.get(pid) ?? '')
    ),
    daemonPids,
    multipleTmuxServers: !!currentServerPid && tmuxServers.has(currentServerPid) && tmuxServers.size > 1,
    tuiPids,
  };
}

// Rows per ledger query and queries per refresh: the first refresh of a
// long-lived daemon catches up in bounded steps, later ones read only new rows.
const DAEMON_LEDGER_BATCH = 2000;
const DAEMON_LEDGER_MAX_BATCHES = 20;
class DatabaseLedger extends DaemonLedger {
  /** A complete, successful scan through the watermark of this exact revision. */
  revision: string | null = null;
  sharedReadAt = Number.NEGATIVE_INFINITY;
  sharedWriteAt = Number.NEGATIVE_INFINITY;
  readonly sharedName: string;
  readonly databaseSharedName: string;
  readonly realPath: string;
  predecessor?: LedgerSnapshot;

  constructor(
    daemonPid: string,
    readonly dbPath: string,
    readonly dbIdentity: string,
    readonly scope: string,
    readonly ownerStartedAt?: number
  ) {
    super(daemonPid);
    this.realPath = fs.realpathSync(dbPath);
    this.sharedName = `${scope}-ledger-${getCodexDataNamespace()}`;
    this.databaseSharedName = `${this.sharedName}-${path.basename(dbPath)}`;
  }
}
const daemonLedgers = new Map<string, DatabaseLedger>();

// Codex keeps the newest 1000 thread-less rows per process and 1000 rows per
// thread, so a HUD started (or reloaded) late reads a pruned history: old
// connections seem to begin hours after their TUI, and the resume row of a
// long session is gone — the pane stayed unbound, or took the thread its
// connection had left. HUDs of one Codex home therefore pass their ledgers
// on through a state file: each folds it in once it knows its daemon's
// process, and writes the union back at most every LEDGER_SHARE_INTERVAL_MS.
const LEDGER_SHARE_INTERVAL_MS = 30_000;
const LEDGER_SHARE_MAX_AGE_MS = DEFAULT_LOOKBACK_DAYS * THREAD_CANDIDATE_WINDOW_MS;
interface SharedDaemonLedger {
  dbPath: string;
  dbIdentity: string;
  ledger: LedgerSnapshot;
  /** Kept across the first write by a reconnected sibling. */
  predecessor?: LedgerSnapshot;
}

async function mergeSharedDaemonLedger(
  ledger: DatabaseLedger, watermark: number, nowMs: number, clients?: readonly DaemonClient[]
): Promise<void> {
  if (!ledger.processUuid || nowMs - ledger.sharedReadAt < LEDGER_SHARE_INTERVAL_MS) {
    return;
  }
  ledger.sharedReadAt = nowMs;
  try {
    // The namespace file also carries pre-upgrade evidence. A separate file
    // lets concurrent live schema versions retain their pruned connections.
    for (const name of [ledger.sharedName, ledger.databaseSharedName]) {
      const shared = readSharedSnapshot(
        name,
        LEDGER_SHARE_MAX_AGE_MS,
        (raw) => {
          const value = (raw ?? {}) as Partial<SharedDaemonLedger>;
          if (value.dbPath !== ledger.dbPath) return null;
          const legacy = !Object.hasOwn(value, 'dbIdentity');
          if (!legacy && value.dbIdentity !== ledger.dbIdentity) return null;
          const snapshot = reviveLedgerSnapshot(value.ledger);
          if (!snapshot || snapshot.lastRowId > watermark) return null;
          const current = snapshot.processUuid === ledger.processUuid;
          const prior = current ? reviveLedgerSnapshot(value.predecessor) : snapshot;
          if (!legacy && ledger.scope === 'daemon' && prior && prior.processUuid !== ledger.processUuid &&
            prior.lastRowId <= watermark && ledger.ownerStartedAt !== undefined && prior.connections.length &&
            prior.connections.every(([, c]) => c.lastMs < ledger.ownerStartedAt!) &&
            prior.lastRowId >= (ledger.predecessor?.lastRowId ?? 0)) ledger.predecessor = prior;
          return current ? { snapshot, legacy } : null;
        },
        nowMs
      );
      if (!shared) continue;
      // An in-process TUI requires a single connection even when a second
      // one has lost every request row used to check the old snapshot.
      if (shared.legacy && ledger.scope !== 'daemon' &&
        shared.snapshot.connections.filter(([, c]) => c.client === 'codex-tui').length !== 1) continue;
      const facts = shared.legacy ? await verifyLegacyDaemonLedger(ledger.dbPath, shared.snapshot,
        ledger.scope === 'daemon' ? clients : [], ledger.connectedAtMs) : shared.snapshot;
      if (!facts || (shared.legacy && readSqliteRevision(ledger.dbPath)?.identity !== ledger.dbIdentity)) continue;
      const before = ledger.snapshot();
      ledger.merge(facts);
      if (!isDeepStrictEqual(before, ledger.snapshot())) ledger.revision = null;
    }
  } catch {
    // Sharing is an aid; binding must never depend on it.
  }
}

function shareDaemonLedger(
  ledger: DatabaseLedger,
  nowMs: number,
  retainedConnections: ReadonlySet<number>
): void {
  if (!ledger.processUuid || nowMs - ledger.sharedWriteAt < LEDGER_SHARE_INTERVAL_MS) {
    return;
  }
  ledger.sharedWriteAt = nowMs;
  try {
    ledger.prune(nowMs, retainedConnections);
    const snapshot = ledger.snapshot();
    if (snapshot) {
      const name = getLogDatabaseCandidates().length > 1 ? ledger.databaseSharedName : ledger.sharedName;
      writeSharedSnapshot(name,
        { dbPath: ledger.dbPath, dbIdentity: ledger.dbIdentity, ledger: snapshot,
          ...(ledger.predecessor ? { predecessor: ledger.predecessor } : {}) } satisfies SharedDaemonLedger, nowMs);
    }
  } catch {
    // Sharing is an aid; binding must never depend on it.
  }
}

function logProcessWhere(pid: string, startedAt: number | undefined): string {
  if (!/^\d+$/.test(pid)) throw new Error('Invalid log process PID');
  return `process_uuid >= 'pid:${pid}:' AND process_uuid < 'pid:${pid};'` +
    (startedAt === undefined ? '' : ` AND ts >= ${Math.floor(startedAt / 1000)}`);
}

async function hasThreadlessLog(
  dbPath: string, pid: string, startedAt: number | undefined, evidence: string
): Promise<boolean> {
  const where = `${logProcessWhere(pid, startedAt)} AND thread_id IS NULL AND ${evidence}`;
  // Otherwise SQLite walks idx_logs_thread_id over every thread-less row
  // (7-20ms on Train2); the partial per-process index takes 0.04-2ms.
  const output = await querySqlite(dbPath, [
    `SELECT 1 FROM logs INDEXED BY idx_logs_process_uuid_threadless_ts WHERE ${where} LIMIT 1`,
  ], 'metadata') ?? await querySqlite(dbPath, [`SELECT 1 FROM logs WHERE ${where} LIMIT 1`], 'metadata');
  return output === '1';
}

// TUIs running their own app-server (in-process mode) next to a managed
// daemon — four on the Mac beside a live one — log that app-server's
// request spans under their own pid, which a daemon client never does
// (none of the clients on the three hosts). Their own rows bind them, and they
// stay out of the daemon's pairing: a connect line or start time close to a
// client's could hand them another pane's connection. A PID may return as a
// client after hosting an in-process server, even in the same logs database.
const inProcessByDatabase = new Map<string, { identity: string; starts: Map<string, number> }>();

async function findInProcessTuis(
  pids: readonly string[], dbPath: string, starts: ReadonlyMap<string, number>
): Promise<Set<string>> {
  const identity = readSqliteRevision(dbPath)?.identity;
  if (!identity) return new Set();
  let cached = inProcessByDatabase.get(dbPath);
  if (cached?.identity !== identity) {
    if (inProcessByDatabase.size >= 4) inProcessByDatabase.delete(inProcessByDatabase.keys().next().value!);
    cached = { identity, starts: new Map() };
    inProcessByDatabase.set(dbPath, cached);
  }
  const inProcessTuis = new Set<string>();
  for (const [pid, start] of cached.starts) {
    if (pids.includes(pid) && starts.get(pid) === start) inProcessTuis.add(pid);
    else cached.starts.delete(pid);
  }
  // Long turns can prune every connection span. These server-only module
  // targets still prove ownership when logged by the TUI's own process;
  // client-side targets and body text mentioning another server do not.
  const serverEvidence = `(feedback_log_body LIKE 'app_server.request{%app_server.connection_id=%' OR ` +
    `target IN ('codex_app_server::message_processor', 'codex_app_server::outgoing_message'))`;
  for (const pid of pids) {
    if (!inProcessTuis.has(pid) && await hasThreadlessLog(dbPath, pid, starts.get(pid), serverEvidence)) {
      inProcessTuis.add(pid);
    }
  }
  // Codex prunes thread-less and per-thread rows independently. After a long
  // turn, only a threaded request span may still prove this TUI owns an
  // app-server. Check unresolved PIDs together over the bounded recent window;
  // ordinary TUI thread mentions are not evidence of an in-process server.
  const unresolved = pids.filter(pid => !inProcessTuis.has(pid));
  if (unresolved.length > 0) {
    const processFilter = unresolved.map(pid => `(${logProcessWhere(pid, starts.get(pid))})`).join(' OR ');
    const since = Math.floor((Date.now() - THREAD_CANDIDATE_WINDOW_MS) / 1000);
    const where = `ts >= ${since} AND (${processFilter}) AND thread_id IS NOT NULL ` +
      `AND ${serverEvidence}`;
    const output = (await querySqlite(dbPath, [
      `SELECT DISTINCT process_uuid FROM logs INDEXED BY idx_logs_ts WHERE ${where}`,
    ], 'metadata')) ?? (await querySqlite(dbPath, [`SELECT DISTINCT process_uuid FROM logs WHERE ${where}`], 'metadata'));
    for (const line of output?.split('\n') ?? []) {
      const pid = /^pid:(\d+):/.exec(line)?.[1];
      if (pid && unresolved.includes(pid)) inProcessTuis.add(pid);
    }
  }
  // Without a process birth, evidence is useful only for this pass.
  for (const pid of inProcessTuis) {
    const start = starts.get(pid);
    if (start !== undefined) cached.starts.set(pid, start);
  }
  return inProcessTuis;
}

/**
 * Bring the connection ledger of a managed daemon up to date (see
 * codex-daemon.ts). Only rows after the last one seen are read. Returns null
 * when no logs database is readable.
 */
async function refreshDaemonLedger(
  dbPath: string,
  daemonPid: string,
  sinceMs: number,
  nowMs: number,
  scope: string,
  previous?: DatabaseLedger,
  clients?: readonly DaemonClient[],
  ownerStartedAt?: number
): Promise<DatabaseLedger | null> {
  const before = readSqliteRevision(dbPath);
  if (!before || !/^\d+$/.test(daemonPid)) {
    return null;
  }

  const key = `${dbPath}\n${daemonPid}\n${scope}`;
  ownerStartedAt ??= previous?.scope === scope && previous.daemonPid === daemonPid ? previous.ownerStartedAt : undefined;
  const pinned = previous?.dbPath === dbPath && previous.scope === scope && previous.daemonPid === daemonPid
    ? previous : undefined;
  let ledger = daemonLedgers.get(key) ?? pinned;
  if (!ledger || ledger.dbIdentity !== before.identity || ledger.ownerStartedAt !== ownerStartedAt) {
    daemonLedgers.delete(key);
    ledger = new DatabaseLedger(daemonPid, dbPath, before.identity, scope, ownerStartedAt);
  }
  if (before.version !== null && before.version === ledger.revision) {
    await mergeSharedDaemonLedger(ledger, ledger.lastRowId, nowMs, clients);
    return ledger;
  }
  ledger.revision = null;

  const sinceSeconds = Math.max(0, Math.floor(sinceMs / 1000));
  // Advance across unrelated rows too. Otherwise a quiet TUI rereads all
  // traffic from busy neighbours on every poll. Bound the scan to this
  // watermark so writes during the read are picked up next time.
  const output = await querySqlite(dbPath, ['SELECT COALESCE(MAX(id), 0) FROM logs'], 'metadata');
  if (output === null || !/^\d+$/.test(output)) return null;
  const watermark = Number(output);
  if (!Number.isSafeInteger(watermark)) return null;
  if (watermark < ledger.lastRowId) {
    // A restore or row-id reset can reuse this inode and the same process UUID.
    // Retire its shared evidence before a smaller new watermark can grow past it.
    for (const name of [ledger.sharedName, ledger.databaseSharedName]) {
      const sharedPath = readSharedSnapshot(name, LEDGER_SHARE_MAX_AGE_MS,
        raw => (raw as Partial<SharedDaemonLedger> | null)?.dbPath ?? null, nowMs);
      if (sharedPath === dbPath) writeSharedSnapshot(name, null, nowMs);
    }
    inProcessByDatabase.delete(dbPath);
    daemonLedgers.delete(key);
    ledger = new DatabaseLedger(daemonPid, dbPath, before.identity, scope, ownerStartedAt);
  }
  for (let batch = 0; batch < DAEMON_LEDGER_MAX_BATCHES && ledger.lastRowId < watermark; batch++) {
    // Newlines and the column separator are flattened so each row stays one
    // line; the span header sits at the start of the body.
    const sql = `
SELECT id, ts, ts_nanos, COALESCE(thread_id, ''), COALESCE(process_uuid, ''), COALESCE(target, ''),
  substr(replace(replace(replace(COALESCE(feedback_log_body, ''), char(10), ' '), char(13), ' '), char(31), ' '), 1, 1500)
FROM logs
WHERE id > ${ledger.lastRowId}
  AND id <= ${watermark}
  AND ts >= ${sinceSeconds}
  AND (
    (process_uuid LIKE 'pid:${daemonPid}:%' AND (feedback_log_body LIKE 'app_server.request{%app_server.connection_id=%'
      OR feedback_log_body LIKE 'composing running thread resume response thread_id=%'))
    ${scope === 'daemon' ? "OR feedback_log_body LIKE 'connected app-server%'" : ''}
    ${scope !== 'daemon' ? `OR (process_uuid LIKE 'pid:${daemonPid}:%'
      AND target IN ('codex_core::session::turn', 'codex_core::session::world_state')
      AND feedback_log_body LIKE 'session_loop%codex.turn_input%')` : ''}
  )
ORDER BY id
LIMIT ${DAEMON_LEDGER_BATCH}
`.trim();
    const output = await querySqlite(dbPath, [sql]);
    if (output === null) {
      return null;
    }

    const rows: LedgerRow[] = [];
    for (const line of output.split('\n')) {
      if (!line) {
        continue;
      }
      const [idRaw, tsRaw, nanosRaw, threadId = '', processUuid = '', target = '', body = ''] = line.split('\x1f');
      const id = Number(idRaw);
      const ts = Number(tsRaw);
      const nanos = Number(nanosRaw);
      if (!Number.isFinite(id) || !Number.isFinite(ts)) {
        continue;
      }
      rows.push({
        id,
        tsMs: ts * 1000 + (Number.isFinite(nanos) ? nanos / 1_000_000 : 0),
        threadId,
        processUuid,
        target,
        body,
      });
    }
    ledger.ingest(rows);
    if (rows.length < DAEMON_LEDGER_BATCH) {
      ledger.lastRowId = Math.max(ledger.lastRowId, watermark);
      break;
    }
  }
  // Recover shared identity before pairing; prune only after identifying
  // the connections of surviving clients, including long-idle ones.
  const after = readSqliteRevision(dbPath);
  if (!after || after.identity !== before.identity) return null;
  // A machine-wide process table can contain many daemons belonging to
  // other accounts. Only a proven daemon or an unfinished scan uses a slot.
  if (!daemonLedgers.has(key) && (ledger.processUuid || ledger.lastRowId < watermark)) {
    if (daemonLedgers.size >= 4) daemonLedgers.delete(daemonLedgers.keys().next().value!);
    daemonLedgers.set(key, ledger);
  }
  if (ledger.lastRowId === watermark && after.version === before.version) ledger.revision = after.version;
  await mergeSharedDaemonLedger(ledger, watermark, nowMs, clients);
  return ledger;
}

const reconnectCache = new WeakMap<DatabaseLedger, { key: string; atMs: number; pairs: Map<string, number> }>();

async function recoverDaemonConnections(
  daemonPid: string,
  daemonStartedAtMs: number,
  clients: DaemonClient[],
  ledger: DatabaseLedger,
  now: number
): Promise<Map<string, number>> {
  const dbPath = ledger.dbPath;
  const oldClients = clients.filter(c => c.startMs < daemonStartedAtMs - 2000);
  if (oldClients.length === 0) return new Map();
  const key = `${ledger.processUuid}\n${ledger.predecessor?.lastRowId ?? ''}\n${oldClients.map(c => `${c.pid}:${c.startMs}`).join(',')}`;
  const cached = reconnectCache.get(ledger);
  if (cached?.key === key && now - cached.atMs < 60_000) return cached.pairs;
  const since = Math.floor(Math.min(daemonStartedAtMs,
    ...oldClients.map(c => c.startMs - 2_000)) / 1000);
  // Cold reloads can recover after the old daemon disappeared. Bound both
  // the time range and rows; truncated evidence must never produce a guess.
  const limit = 10_000;
  const output = await querySqlite(dbPath, [`SELECT id, ts, ts_nanos, COALESCE(thread_id, ''),
    COALESCE(process_uuid, ''), COALESCE(target, ''),
    substr(replace(replace(replace(COALESCE(feedback_log_body, ''), char(10), ' '), char(13), ' '), char(31), ' '), 1, 1500)
    FROM logs WHERE ts >= ${since} AND ts <= ${Math.ceil(daemonStartedAtMs / 1000)}
      AND process_uuid NOT LIKE 'pid:${daemonPid}:%'
      AND (feedback_log_body LIKE 'app_server.request{%app_server.connection_id=%' OR feedback_log_body LIKE 'connected app-server%'
        OR feedback_log_body LIKE 'composing running thread resume response thread_id=%'
        OR (thread_id IS NOT NULL AND target IN ('codex_tui::app::recap', 'codex_tui::app::history_pagination')))
    ORDER BY id LIMIT ${limit + 1}`]);
  const rows: LedgerRow[] = [];
  for (const line of output?.split('\n') ?? []) {
    if (!line) continue;
    const [id, ts, nanos, threadId, processUuid, target, body] = line.split('\x1f');
    rows.push({ id: Number(id), tsMs: Number(ts) * 1000 + Number(nanos) / 1_000_000,
      threadId, processUuid, body, target });
  }
  const previous = new Map<string, DaemonLedger>();
  const transcripts = new Map<string, Set<string>>();
  const starts = new Map(oldClients.map(client => [client.pid, client.startMs]));
  if (output !== null && rows.length <= limit) {
    const saved = ledger.predecessor;
    if (saved) {
      const book = new DaemonLedger(pidOfProcessUuid(saved.processUuid)!);
      book.processUuid = saved.processUuid;
      book.merge(saved);
      previous.set(saved.processUuid, book);
    }
    for (const row of rows) {
      const pid = pidOfProcessUuid(row.processUuid);
      if (pid && (row.body.startsWith('app_server.request{') || row.body.startsWith('composing running thread resume response thread_id='))) {
        if (!previous.has(row.processUuid)) previous.set(row.processUuid, new DaemonLedger(pid));
      }
      const started = pid && starts.get(pid);
      if (pid && started && row.threadId && row.tsMs >= started && row.tsMs < daemonStartedAtMs) {
        const tokens = row.body.split(/\s+/);
        if ((row.target === 'codex_tui::app::recap' && row.body.startsWith('failed to generate thread recap ')) ||
          (row.target === 'codex_tui::app::history_pagination' &&
            row.body.startsWith('loading older transcript history page ') && tokens.includes('overlay=false'))) {
          if (tokens.includes(`thread_id=${row.threadId}`)) {
            const ids = transcripts.get(pid) ?? new Set<string>();
            ids.add(row.threadId);
            transcripts.set(pid, ids);
          }
        }
      }
    }
    for (const [uuid, book] of previous) {
      book.ingest(rows.filter(row => row.processUuid === uuid || row.body.startsWith('connected app-server')));
    }
  }
  const pairs = mapReconnectedClients(clients, ledger.connections, [...previous.values()], daemonStartedAtMs, transcripts);
  reconnectCache.set(ledger, { key, atMs: now, pairs });
  return pairs;
}

function extractLogField(body: string, field: string): string | undefined {
  const escaped = field.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = body.match(new RegExp(`(?:^|[\\s{])${escaped}=([^\\s}]+)`));
  return match?.[1];
}

async function buildLogBackedSession(
  threadId: string,
  targetCwd: string | null, knownLogDatabase?: string
): Promise<SessionFile | null> {
  if (!isThreadId(threadId)) {
    return null;
  }

  const escapedThreadId = escapeSqlString(threadId);
  const sql = `
SELECT
  COALESCE((SELECT min(ts) FROM logs WHERE thread_id = '${escapedThreadId}'), 0) AS first_ts,
  COALESCE((SELECT max(ts) FROM logs WHERE thread_id = '${escapedThreadId}'), 0) AS last_ts,
  COALESCE((
    SELECT replace(replace(feedback_log_body, char(10), ' '), char(13), ' ')
    FROM logs
    WHERE thread_id = '${escapedThreadId}' AND feedback_log_body IS NOT NULL
    ORDER BY ts DESC, ts_nanos DESC, id DESC
    LIMIT 1
  ), '') AS body
`.trim();

  const candidates = getLogDatabaseCandidates();
  const databases = knownLogDatabase ? [knownLogDatabase, ...candidates.filter(file => file !== knownLogDatabase)] : candidates;
  for (const dbPath of databases) {
    const output = await querySqlite(dbPath, [sql]);
    if (!output) {
      continue;
    }

    const [firstTsRaw, latestTsRaw, body = ''] = output.split('\x1f');
    const firstTs = Number(firstTsRaw);
    const latestTs = Number(latestTsRaw);
    if (!Number.isFinite(firstTs) || firstTs <= 0) {
      continue;
    }

    const startTime = new Date(firstTs * 1000);
    const modifiedAt = new Date((Number.isFinite(latestTs) && latestTs > 0 ? latestTs : firstTs) * 1000);
    const model = extractLogField(body, 'model');
    const reasoningEffort = extractLogField(body, 'codex.turn.reasoning_effort');
    const cwd = targetCwd ?? normalizePath(extractLogField(body, 'cwd')) ?? '';
    const sessionPath = `${LOG_SESSION_PATH_PREFIX}${threadId}`;

    return {
      path: sessionPath,
      sessionId: threadId,
      timestamp: startTime,
      size: 0,
      modifiedAt,
      metadata: {
        id: threadId,
        rolloutPath: sessionPath,
        startTime,
        cwd,
        cliVersion: '',
        model,
        reasoningEffort,
      },
    };
  }

  return null;
}

interface ThreadCandidate {
  threadId: string;
  lastTs: number;
}

/**
 * Threads recently logged by the given processes, newest first.
 * A null result means the databases were unreadable or their owners could
 * not be distinguished. An empty array means the query found no threads.
 */
async function findThreadCandidatesForProcesses(
  processIds: string[], sinceMs: number, ownerPid: string, databases: readonly string[]
): Promise<ThreadCandidate[] | null> {
  const validProcessIds = processIds.filter((processId) => /^\d+$/.test(processId)).slice(0, 32);
  if (validProcessIds.length === 0) {
    return [];
  }

  const processFilter = validProcessIds
    .map((processId) => `process_uuid LIKE '${escapeSqlString(`pid:${processId}:%`)}'`)
    .join(' OR ');
  const sinceSeconds = Math.max(0, Math.floor(sinceMs / 1000));
  // The TUI's agents overview logs a row for every thread it lists, other
  // panes' included; none of them says what this process runs (a Train2 pane
  // bound a neighbour's session this way).
  const listingFilter = `target NOT LIKE 'codex_tui::app::agents_overview%'`;
  // Materializing the ts window first pins the plan to the ts index. On the
  // flat query SQLite instead scans the whole thread_id index to avoid the
  // GROUP BY sort, which walks every logged row ever written (measured
  // ~40-140ms per probe on a 273MB logs db vs ~14ms materialized). This
  // probe runs continuously, so the difference is real CPU.
  const sql = `
WITH recent_logs AS MATERIALIZED (
  SELECT thread_id, ts, ts_nanos
  FROM logs
  WHERE ts >= ${sinceSeconds}
    AND (${processFilter})
    AND ${listingFilter}
)
SELECT thread_id, max(ts) AS last_ts
FROM recent_logs
WHERE thread_id IS NOT NULL
  AND thread_id != ''
GROUP BY thread_id
ORDER BY max(ts) DESC, max(ts_nanos) DESC
LIMIT ${MAX_THREAD_CANDIDATES}
`.trim();
  // AS MATERIALIZED needs sqlite >= 3.35; an older sqlite3 CLI fallback
  // rejects it as a syntax error, so keep the flat query as a second try.
  const legacySql = `
SELECT thread_id, max(ts) AS last_ts
FROM logs
WHERE ts >= ${sinceSeconds}
  AND (${processFilter})
  AND ${listingFilter}
  AND thread_id IS NOT NULL
  AND thread_id != ''
GROUP BY thread_id
ORDER BY max(ts) DESC, max(ts_nanos) DESC
LIMIT ${MAX_THREAD_CANDIDATES}
`.trim();

  let sawSuccessfulQuery = false;
  const matches: { dbPath: string; candidates: ThreadCandidate[] }[] = [];
  for (const dbPath of databases) {
    const output =
      (await querySqlite(dbPath, [sql], 'metadata')) ??
      (await querySqlite(dbPath, [legacySql], 'metadata'));
    if (output === null) {
      continue;
    }

    sawSuccessfulQuery = true;
    const candidates: ThreadCandidate[] = [];
    for (const line of output.split('\n')) {
      if (!line) {
        continue;
      }
      const [threadId, lastTsRaw] = line.split('\x1f');
      const lastTs = Number(lastTsRaw) * 1000;
      if (threadId && isThreadId(threadId) && Number.isFinite(lastTs)) {
        candidates.push({ threadId, lastTs });
      }
    }

    if (candidates.length) matches.push({ dbPath, candidates });
  }
  if (!matches.length) return sawSuccessfulQuery ? [] : null;
  if (matches.length === 1) return matches[0].candidates;
  const index = await uniqueOpenDatabase(matches.map(({ dbPath }) => ({
    daemonPid: ownerPid, dbPath, dbIdentity: readSqliteRevision(dbPath)?.identity,
  })));
  return matches[index]?.candidates ?? null;
}

/**
 * findRolloutBySessionId throws when the sessions directory does not exist
 * yet (rollout files are created lazily); binding must tolerate that.
 */
function findRecentRolloutBySessionId(
  threadId: string,
  maxDaysBack: number
): SessionFile | null {
  try {
    return findRolloutBySessionId(threadId, maxDaysBack);
  } catch {
    return null;
  }
}

// How established a candidate thread is. Internal Codex threads (memories,
// compaction, ...) never get a rollout file or a `threads` row, so they can
// never out-rank a real user session.
const THREAD_RANK_LOG_ONLY = 0;
const THREAD_RANK_ROLLOUT = 1;
const THREAD_RANK_CONFIRMED = 2;

interface ThreadFacts {
  rank: number;
  isSubagent: boolean;
  rolloutPath: string | null;
  fetchedAt: number;
}

function databaseRevisions(files: readonly string[], captured?: ReadonlyMap<string, string | null>): string | null {
  const versions: string[] = [];
  for (const file of files) {
    const version = captured ? captured.get(file) : readSqliteRevision(file)?.version;
    if (!version) return null;
    versions.push(file, version);
  }
  return JSON.stringify(versions);
}

async function queryThreadFactsFromState(
  threadIds: string[],
  stateDbs: string[]
): Promise<Map<string, ThreadFacts> | null> {
  const facts = new Map<string, ThreadFacts>();
  if (threadIds.length === 0) {
    return facts;
  }

  if (stateDbs.length === 0) {
    // No state database on this install: nothing is known, but that is not a
    // transient failure — callers fall back to rollout-file ranking.
    return facts;
  }

  const idList = threadIds.map((id) => `'${escapeSqlString(id)}'`).join(', ');
  const statements = [
    `SELECT 'thread' AS kind, id, rollout_path, thread_source, archived FROM threads WHERE id IN (${idList})`,
    `SELECT 'edge' AS kind, child_thread_id AS id, '' AS rollout_path, '' AS thread_source, 0 AS archived
     FROM thread_spawn_edges WHERE child_thread_id IN (${idList})`,
  ];

  for (const dbPath of stateDbs) {
    const output = await querySqlite(dbPath, statements, 'metadata');
    if (output === null) {
      continue;
    }

    const now = Date.now();
    for (const line of output.split('\n')) {
      if (!line) {
        continue;
      }
      const [kind, threadId, rolloutPath] = line.split('\x1f');
      if (!threadId) {
        continue;
      }
      const existing = facts.get(threadId) ?? {
        rank: THREAD_RANK_CONFIRMED,
        isSubagent: false,
        rolloutPath: null,
        fetchedAt: now,
      };
      if (kind === 'edge') {
        existing.isSubagent = true;
      } else if (kind === 'thread') {
        // Normalize so the same file never appears under two path forms
        // (/var vs /private/var on macOS) and triggers a spurious rebind.
        existing.rolloutPath = normalizePath(rolloutPath) ?? null;
      }
      facts.set(threadId, existing);
    }

    return facts;
  }

  return null;
}

function isLogBackedSession(session: SessionFile | null): boolean {
  return Boolean(session?.metadata && session.path.startsWith(LOG_SESSION_PATH_PREFIX));
}

/**
 * Watch for the most recently modified rollout file
 * Returns the path to the file that should be monitored
 */
interface AnnotatedThread {
  threadId: string;
  lastTs: number;
  rank: number;
  isSubagent: boolean;
}

interface PaneThreadBinding {
  threadId: string | null;
  keepCurrent: boolean;
  freshKey?: string;
  waitingReason?: string;
  /**
   * The pane's Codex is a managed-daemon client. Its binding comes from the
   * daemon's connection ledger only: the shell-snapshot and cwd fallbacks
   * would bind another pane's session.
   */
  daemonClient?: boolean;
}

interface DaemonLink {
  ledger: DatabaseLedger;
  tree: ProcessTreeSnapshot;
  /** Log revision at which this pane's ownership was last proved in full. */
  ownershipRevision: string | null;
  retainedConnections: ReadonlySet<number>;
  tuiPid: string;
  tuiStartedAt?: number;
  reconnected?: boolean;
  connectionId: number;
  threadId: string | null;
  selection?: { rowId: number; threadId: string | null; freshKey?: string };
  processUuid: string | null;
  sinceMs: number;
}

interface DatabaseOwner { daemonPid: string; dbPath: string; dbIdentity: string | undefined }

async function processHoldsDatabase({ daemonPid, dbPath, dbIdentity }: DatabaseOwner): Promise<boolean | null> {
  if (!dbIdentity) return null;
  if (!isProcessAlive(daemonPid)) return false;
  if (process.platform === 'darwin') {
    // lsof matches the supplied pathname by device and inode. Consult it
    // only when two databases already claim this exact live connection.
    try {
      const { stdout } = await execFileAsync('lsof', ['-a', '-nP', '-p', daemonPid, '-Ff', dbPath],
        { encoding: 'utf8', timeout: PROBE_TIMEOUT_MS });
      return /^f\d+$/m.test(stdout) && readSqliteRevision(dbPath)?.identity === dbIdentity;
    } catch (error) {
      const failure = error as { code?: number; stderr?: string };
      return failure.code === 1 && !failure.stderr?.trim() ? false : null;
    }
  }
  try {
    const dir = `/proc/${daemonPid}/fd`;
    return fs.readdirSync(dir).some(fd => {
      try {
        const file = fs.statSync(path.join(dir, fd), { bigint: true });
        return `${file.dev}:${file.ino}:${file.birthtimeNs}` === dbIdentity;
      } catch { return false; }
    });
  } catch { return null; }
}

async function uniqueOpenDatabase(candidates: DatabaseOwner[]): Promise<number> {
  const open = await Promise.all(candidates.map(processHoldsDatabase));
  const index = open.indexOf(true);
  return !open.includes(null) && index === open.lastIndexOf(true) ? index : -1;
}

export class SessionFinder {
  private lastCheckError: string | null = null;
  private bindingWaitReason?: string;
  private lastCheckAt = 0;
  private currentSession: SessionFile | null = null;
  private checkInterval: NodeJS.Timeout | null = null;
  private checkInFlight: Promise<SessionFile | null> | null = null;
  private checkQueuedForce = false;
  private targetCwd: string | null = null;
  private currentThreadId: string | null = null;
  private currentPaneId: string | null = null;
  private currentPaneServer: string | null = null;
  private readonly snapshotOwners = new Map<string, CachedSnapshot>();
  private acceptedScopedSnapshot = false;
  private acceptedSnapshotThreadId: string | null = null;
  private snapshotNonceHighWater: bigint | null = null;
  private targetStartTime: Date | null = null;
  private lastFullResolveAt = 0;
  private fullResolveIntervalMs = FULL_RESOLVE_INTERVAL_MS;
  private fullResolveIntervalMaxMs = FULL_RESOLVE_INTERVAL_MAX_MS;
  private boundViaProcess = false;
  private historicalPaneProbeDone = false;
  private cachedPanePid: string | null = null;
  private processTree: CachedProcessTree | null = null;
  private runtimeHookOverrides: string[] = [];
  private runtimeHooksEnabled: boolean | null = null;
  private threadFactsCache = new Map<string, ThreadFacts>();
  private stateRevision: string | null = null;
  private deepIdle = false;
  private daemonLink: DaemonLink | null = null;
  private otherLogsRevision: string | null = null;
  private freshSessionKey: string | null = null;
  private previousSessionId: string | undefined;

  isAwaitingSessionId(): boolean { return this.freshSessionKey !== null; }
  getPreviousSessionId(): string | undefined { return this.previousSessionId; }

  constructor(
    targetCwd?: string,
    private onSessionChange?: (session: SessionFile | null) => void,
    targetStartTime?: Date | null
  ) {
    this.targetCwd = normalizePath(targetCwd) ?? null;
    this.targetStartTime = targetStartTime ?? null;
  }

  /** A validated bound rollout may move into a managed worktree. */
  setTargetCwd(cwd: string): void {
    this.targetCwd = normalizePath(cwd) ?? this.targetCwd;
  }

  /**
   * Start watching for session changes
   */
  start(checkIntervalMs: number = 5000): void {
    void this.check();
    this.checkInterval = setInterval(() => void this.check(), checkIntervalMs);
  }

  /**
   * Stop watching
   */
  stop(): void {
    if (this.checkInterval) {
      clearInterval(this.checkInterval);
      this.checkInterval = null;
    }
  }

  /**
   * Check for active or recent sessions.
   *
   * Probes spawn subprocesses, so concurrent calls (poll timer + watcher
   * bursts) coalesce onto one in-flight run; a `force` arriving mid-run is
   * replayed once afterwards so its cache-busting intent is not lost.
   */
  check(force: boolean = false): Promise<SessionFile | null> {
    if (this.checkInFlight) {
      this.checkQueuedForce ||= force;
      return this.checkInFlight;
    }

    this.checkInFlight = this.runCheck(force)
      .then(session => { this.lastCheckError=null; this.lastCheckAt=Date.now(); return session; })
      .catch(error => {
        const message = error instanceof Error ? error.message : String(error);
        this.lastCheckError = sanitizeDisplayText(message, 240) ?? 'Session lookup failed';
        return this.currentSession;
      })
      .finally(() => {
        this.checkInFlight = null;
        if (this.checkQueuedForce) {
          this.checkQueuedForce = false;
          void this.check(true);
        }
      });
    return this.checkInFlight;
  }

  private async runCheck(force: boolean): Promise<SessionFile | null> {
    const now = Date.now();
    const current = this.currentSession;
    const mainPaneId = process.env.CODEX_HUD_MAIN_PANE;
    const paneChanged = this.observePane(mainPaneId ?? null);
    if (paneChanged) force = true;
    let currentExists = !paneChanged && !!current && (fs.existsSync(current.path) || isLogBackedSession(current));

    if (current && currentExists) {
      try {
        const stats = fs.statSync(current.path);
        current.modifiedAt = stats.mtime;
        current.size = stats.size;
      } catch {
        // ignore stat errors
      }
    }

    // Selection changes create no rollout until the first message. Read only
    // new request rows for the already-proven process/connection, even in deep
    // idle; leave process discovery and historical scans on their slow clock.
    let link = this.daemonLink;
    if (link) {
      let alive = isProcessAlive(link.ledger.daemonPid) && isProcessAlive(link.tuiPid);
      if (alive && (force || now - this.lastFullResolveAt >= this.fullResolveIntervalMs) &&
        (link.tuiStartedAt !== undefined || link.ledger.ownerStartedAt !== undefined)) {
        const births = await getProcessStartTimesMs([link.tuiPid, link.ledger.daemonPid]);
        alive = (link.tuiStartedAt === undefined || births.get(link.tuiPid) === link.tuiStartedAt) &&
          (link.ledger.ownerStartedAt === undefined || births.get(link.ledger.daemonPid) === link.ledger.ownerStartedAt);
      }
      if (!alive) {
        link = this.daemonLink = null;
        this.processTree = null;
        currentExists = false;
        force = true;
      }
    }
    if (link) {
      const ledger = await refreshDaemonLedger(
        link.ledger.dbPath, link.ledger.daemonPid, link.sinceMs, now, link.ledger.scope, link.ledger
      );
      if ((!ledger && !fs.existsSync(link.ledger.dbPath)) ||
        (ledger && (ledger !== link.ledger || ledger.processUuid !== link.processUuid))) {
        // The old cursor, thread selection and connection number cannot be
        // carried across a replaced database, a rewind or PID reuse.
        this.daemonLink = null;
        this.processTree = null;
        this.boundViaProcess = false;
        this.currentThreadId = null;
        this.freshSessionKey = null;
        this.threadFactsCache.clear();
        currentExists = false;
        force = true;
      } else if (ledger && !force) {
        if (this.deepIdle && this.stateRevision !== null && current && currentExists && !isLogBackedSession(current) &&
          link.ownershipRevision !== null && link.ownershipRevision === ledger.revision) {
          if (now - this.lastFullResolveAt < this.fullResolveIntervalMs) return current;
          if (await this.idleBindingStillCurrent(link, now)) {
            shareDaemonLedger(ledger, now, link.retainedConnections);
            this.lastFullResolveAt = now;
            return this.applyResolveBackoff(current, current.path);
          }
        }
        const binding = await this.connectionBinding(link);
        if (binding.freshKey && binding.freshKey !== this.freshSessionKey) {
          return this.enterFreshSession(binding.freshKey);
        }
        if (binding.threadId && binding.threadId !== this.currentThreadId) {
          this.boundViaProcess = true;
          return this.bindThread(binding.threadId, currentExists);
        }
      }
    }

    // Full resolution spawns subprocesses (tmux/ps/sqlite3).
    if (!force && now - this.lastFullResolveAt < this.fullResolveIntervalMs) {
      return this.currentSession;
    }
    this.lastFullResolveAt = now;

    const previousPath = current && currentExists ? current.path : null;

    if (!mainPaneId) {
      this.currentThreadId = null;
      this.runtimeHookOverrides = [];
      this.runtimeHooksEnabled = null;
      return this.applyResolveBackoff(
        this.resolveNextSession(this.findFallbackSession(), currentExists),
        previousPath
      );
    }

    const binding = await this.resolvePaneThreadBinding(mainPaneId, now);
    this.bindingWaitReason = binding.waitingReason;
    if (binding.freshKey) return this.enterFreshSession(binding.freshKey);
    if (binding.threadId) {
      this.boundViaProcess = true;
      return this.applyResolveBackoff(
        await this.bindThread(binding.threadId, currentExists),
        previousPath
      );
    }
    if (this.freshSessionKey) return null;

    // The pane process is known to be bound but this probe failed or came back
    // empty (sqlite hiccup, codex exited, idle beyond the log window): keep the
    // current binding instead of guessing by file mtime, and retry at the base
    // cadence so recovery is prompt.
    if (binding.keepCurrent) {
      this.fullResolveIntervalMs = FULL_RESOLVE_INTERVAL_MS;
      if (current && currentExists) {
        return current;
      }
    }

    // A managed-daemon client with no known thread stays unbound. The daemon
    // writes every shell snapshot (with the TMUX_PANE of whichever pane
    // launched it) and panes share a cwd, so both fallbacks below would show
    // another pane's session — seen as three panes all titled with one task.
    if (binding.daemonClient) {
      this.currentThreadId = null;
      return this.applyResolveBackoff(this.resolveNextSession(null, false), previousPath);
    }

    const threadId = this.resolveSnapshotThread(mainPaneId);
    if (!threadId) {
      this.currentThreadId = null;
      return this.applyResolveBackoff(
        // A cwd/timestamp match is not ownership evidence for a known pane.
        // Keep an established binding, or wait for process/snapshot evidence.
        this.resolveNextSession(null, currentExists),
        previousPath
      );
    }

    await this.annotateCandidates([{ threadId, lastTs: now }]);
    return this.applyResolveBackoff(
      await this.bindThread(threadId, currentExists),
      previousPath
    );
  }

  /**
   * Back the full-resolve cadence off while consecutive resolves keep
   * returning the same session; a change or an unbound result restores the
   * base cadence.
   */
  private applyResolveBackoff(
    result: SessionFile | null,
    previousPath: string | null
  ): SessionFile | null {
    if (result !== null && previousPath !== null && result.path === previousPath) {
      this.fullResolveIntervalMs = Math.min(
        this.fullResolveIntervalMaxMs,
        Math.round(this.fullResolveIntervalMs * FULL_RESOLVE_BACKOFF_FACTOR)
      );
    } else {
      this.fullResolveIntervalMs = FULL_RESOLVE_INTERVAL_MS;
    }
    return result;
  }

  /**
   * Deep idle stretches the full-resolve backoff cap; leaving deep idle
   * clamps an already-stretched interval back so recovery is prompt.
   */
  setDeepIdle(deepIdle: boolean): void {
    this.deepIdle = deepIdle;
    this.fullResolveIntervalMaxMs = deepIdle
      ? FULL_RESOLVE_INTERVAL_DEEP_IDLE_MAX_MS
      : FULL_RESOLVE_INTERVAL_MAX_MS;
    if (this.fullResolveIntervalMs > this.fullResolveIntervalMaxMs) {
      this.fullResolveIntervalMs = this.fullResolveIntervalMaxMs;
    }
  }

  private async idleBindingStillCurrent(link: DaemonLink, now: number): Promise<boolean> {
    // Even with silent logs, a resumed thread can move in the state database
    // and the pane can acquire a different process. Keep checking both on
    // the full-resolve clock, without starting SQLite just to reread them.
    if (!this.stateRevision || this.stateRevision !== databaseRevisions(getStateDatabaseCandidates())) {
      this.threadFactsCache.clear();
      return false;
    }
    const others = getLogDatabaseCandidates().filter(file => file !== link.ledger.dbPath).sort();
    if (this.otherLogsRevision === null || this.otherLogsRevision !== databaseRevisions(others)) return false;
    const panePid = await this.getPanePid(this.currentPaneId!);
    const tree = panePid ? await this.getProcessTree(panePid, now) : null;
    return !!tree && tree.processIds.includes(link.tuiPid) &&
      tree.daemonPids.join(',') === link.tree.daemonPids.join(',') &&
      tree.tuiPids.join(',') === link.tree.tuiPids.join(',');
  }

  /**
   * Fast path for a rollout file appearing on disk (file-watcher event).
   * A thread we currently rank as log-only, or previously accepted from an
   * exact pane snapshot, just became an established session (typically the
   * first user message of a /new session); re-resolve it immediately instead
   * of waiting out the facts TTL and poll interval.
   */
  async noteRolloutAppeared(rolloutPath: string): Promise<void> {
    // Appends to an established rollout do not upgrade its binding evidence.
    if (this.currentSession?.path === rolloutPath && !isLogBackedSession(this.currentSession)) {
      return;
    }
    const parsed = parseRolloutFilename(path.basename(rolloutPath));
    if (!parsed) {
      return;
    }

    if (parsed.sessionId === this.acceptedSnapshotThreadId) {
      // The exact pane snapshot can precede the rollout and disappear before
      // the first user message creates it. Bypass resolve backoff for that one
      // already-authorized thread; process/log binding still runs first.
      this.threadFactsCache.delete(parsed.sessionId);
      await this.check(true);
      return;
    }

    const facts = this.threadFactsCache.get(parsed.sessionId);
    if (parsed.sessionId === this.currentThreadId) {
      this.threadFactsCache.delete(parsed.sessionId);
      await this.check(true);
      return;
    }
    if (!facts || facts.rank >= THREAD_RANK_ROLLOUT || facts.isSubagent) {
      // Unknown threads (other panes/instances) stay on the throttled path;
      // established or excluded threads have nothing to upgrade.
      return;
    }

    this.threadFactsCache.delete(parsed.sessionId);
    await this.check(true);
  }

  /**
   * Runtime hook overrides observed in the current Codex pane process tree.
   * Values are consumed only for in-memory counting and are never rendered.
   */
  getRuntimeHookOverrides(): string[] {
    return [...this.runtimeHookOverrides];
  }

  getRuntimeHooksEnabled(): boolean | null {
    return this.runtimeHooksEnabled;
  }

  /**
   * Reset state whose meaning is scoped to one tmux pane. Returns true only
   * for a direct non-null pane switch, where an existing session must not be
   * used as the fallback for the new pane.
   */
  private observePane(mainPaneId: string | null): boolean {
    const server = mainPaneId ? tmuxServer(process.env.TMUX) : null;
    if (this.currentPaneId === mainPaneId && this.currentPaneServer === server) {
      return false;
    }

    const paneChanged = this.currentPaneId !== null && mainPaneId !== null;
    this.currentPaneId = mainPaneId;
    this.currentPaneServer = server;
    this.bindingWaitReason = undefined;
    this.acceptedScopedSnapshot = false;
    this.currentThreadId = null;
    this.acceptedSnapshotThreadId = null;
    this.snapshotNonceHighWater = null;
    this.boundViaProcess = false;
    this.historicalPaneProbeDone = false;
    this.cachedPanePid = null;
    this.processTree = null;
    this.runtimeHookOverrides = [];
    this.runtimeHooksEnabled = null;
    this.daemonLink = null;
    this.freshSessionKey = null;
    this.previousSessionId = undefined;
    return paneChanged;
  }

  /**
   * The pane's process tree, re-walked with `ps` only when a Codex process in
   * it died, none was ever found, or the cache aged out. The full-table walk
   * cost 520-800ms of wall time on this machine (1170 processes) and ran every
   * 4-12s while nothing had changed; a signal-0 check per Codex pid is a
   * syscall. A tree without Codex is never cached: the user may launch one
   * in the pane at any moment.
   */
  private async getProcessTree(
    panePid: string,
    nowMs: number
  ): Promise<ProcessTreeSnapshot | null> {
    const cached = this.processTree;
    if (
      cached &&
      nowMs - cached.capturedAtMs < PROCESS_TREE_CACHE_MAX_MS &&
      cached.snapshot.codexPids.length > 0 &&
      cached.snapshot.codexPids.every(isProcessAlive) &&
      cached.snapshot.daemonPids.every(isProcessAlive)
    ) {
      return cached.snapshot;
    }
    const snapshot = await getProcessTreeSnapshot(panePid);
    this.processTree = snapshot ? { snapshot, capturedAtMs: nowMs } : null;
    return snapshot;
  }

  /**
   * Keep the newest accepted snapshot identity even if its file is removed.
   * Older snapshots left behind by previous threads can never roll the pane
   * back; only a strictly newer nonce can move the exact binding forward.
   */
  private resolveSnapshotThread(mainPaneId: string): string | null {
    const since = this.targetStartTime ? this.targetStartTime.getTime() - PANE_SNAPSHOT_STALE_TOLERANCE_MS : 0;
    const snapshot = findSnapshotForPane(mainPaneId, this.currentPaneServer, since, this.snapshotOwners,
      this.acceptedSnapshotThreadId, this.acceptedScopedSnapshot ? this.snapshotNonceHighWater : null,
      this.processTree?.snapshot.multipleTmuxServers ?? false);
    if (snapshot === 'ambiguous') {
      if (!this.acceptedScopedSnapshot && this.acceptedSnapshotThreadId) {
        this.snapshotNonceHighWater = null;
        this.acceptedSnapshotThreadId = null;
        if (!this.boundViaProcess) this.resolveNextSession(null, false);
      }
      return this.acceptedSnapshotThreadId;
    }
    if (!snapshot || (this.acceptedScopedSnapshot && !snapshot.server)) return this.acceptedSnapshotThreadId;
    if ((snapshot.server && !this.acceptedScopedSnapshot) || this.snapshotNonceHighWater === null ||
      snapshot.nonce > this.snapshotNonceHighWater) {
      this.acceptedScopedSnapshot = snapshot.server !== null;
      this.snapshotNonceHighWater = snapshot.nonce;
      this.acceptedSnapshotThreadId = snapshot.threadId;
    }
    return this.acceptedSnapshotThreadId;
  }

  /**
   * Bind to a thread chosen by the pane-process resolution.
   */
  private async bindThread(
    threadId: string,
    currentExists: boolean
  ): Promise<SessionFile | null> {
    this.freshSessionKey = null;
    const current = this.currentSession;
    if (current && current.sessionId !== threadId) this.previousSessionId = current.sessionId;
    const facts = this.threadFactsCache.get(threadId);
    const logs = this.daemonLink?.threadId === threadId ? this.daemonLink.ledger.dbPath : undefined;
    const pathChanged = Boolean(facts?.rolloutPath && facts.rolloutPath !== current?.path);

    // Already bound to a real rollout file for this thread: nothing to re-resolve.
    if (
      current &&
      currentExists &&
      current.sessionId === threadId &&
      !isLogBackedSession(current) && !pathChanged
    ) {
      this.currentThreadId = threadId;
      return current;
    }

    const previousThreadId = this.currentThreadId;
    this.currentThreadId = threadId;

    let next: SessionFile | null = null;
    if (current && isLogBackedSession(current) && current.sessionId === threadId) {
      // Log-backed session: probe for the rollout file appearing (created on
      // the first user message) without rescanning the whole sessions tree.
      const rollout =
        (facts?.rolloutPath && fs.existsSync(facts.rolloutPath)
          ? buildSessionFile(facts.rolloutPath, threadId)
          : null) ?? findRecentRolloutBySessionId(threadId, 2);
      next = rollout ?? (await buildLogBackedSession(threadId, this.targetCwd, logs)) ?? current;
    } else {
      next = await findSessionByThreadId(threadId, this.targetCwd, facts?.rolloutPath ?? null, logs);
    }

    if (!next) {
      return this.resolveNextSession(null, previousThreadId === threadId && currentExists && !pathChanged);
    }

    return this.resolveNextSession(next, currentExists);
  }

  /**
   * Resolve which thread of the pane's process tree the HUD should follow.
   */
  private async resolvePaneThreadBinding(
    mainPaneId: string,
    now: number
  ): Promise<PaneThreadBinding> {
    const panePid = await this.getPanePid(mainPaneId);
    if (!panePid) {
      this.runtimeHookOverrides = [];
      this.runtimeHooksEnabled = null;
      return { threadId: null, keepCurrent: this.boundViaProcess };
    }

    const databases = getLogDatabaseCandidates();
    // A live launcher can still be starting its native TUI or daemon. Until
    // the connection is proved, refresh the tree on each full resolve: the
    // daemon can write a sibling's shell snapshot under this launcher pane.
    if (databases.length && !this.daemonLink) this.processTree = null;
    const processTree = await this.getProcessTree(panePid, now);
    if (processTree) {
      const hookState = extractCodexRuntimeHookState(processTree.commands);
      this.runtimeHookOverrides = hookState.overrides;
      this.runtimeHooksEnabled = hookState.enabled;
    }

    if (!databases.length) {
      // This Codex install has no logs database; use the legacy paths.
      return { threadId: null, keepCurrent: false };
    }

    // The active Codex may still be writing an older schema or its WAL. File
    // modification order cannot establish which database owns this connection.
    const tui = processTree && [...processTree.processIds].reverse().find(pid => processTree.tuiPids.includes(pid));
    if (processTree && tui) {
      const connection = await this.resolvePaneConnection(processTree, tui, databases, now);
      if (connection) return connection;
    }

    const sinceMs = Math.max(
      now - THREAD_CANDIDATE_WINDOW_MS,
      (this.targetStartTime?.getTime() ?? 0) - 60_000
    );
    const processIds = processTree?.processIds ?? [panePid];
    const ownerPid = tui ?? panePid;
    let candidates = await findThreadCandidatesForProcesses(processIds, sinceMs, ownerPid, databases);

    // A reloaded HUD has no in-memory binding. A pane quiet for over a day
    // can have no recent rows even though its original Codex is still alive.
    // Recover once from this pane's launch window before guessing by cwd.
    // Normal polling keeps the smaller window; never scan before launch.
    const launchMs = this.targetStartTime?.getTime();
    const historicalSince = Math.max(
      now - DEFAULT_LOOKBACK_DAYS * THREAD_CANDIDATE_WINDOW_MS,
      (launchMs ?? now) - 60_000
    );
    if (
      candidates?.length === 0 && !this.boundViaProcess &&
      !this.historicalPaneProbeDone && launchMs !== undefined &&
      Number.isFinite(launchMs) && historicalSince < sinceMs
    ) {
      const historical = await findThreadCandidatesForProcesses(processIds, historicalSince, ownerPid, databases);
      if (historical !== null) {
        this.historicalPaneProbeDone = true;
        candidates = historical;
      }
    }

    if (candidates === null || candidates.length === 0) {
      // Nothing in the pane's own tree logs threads while a managed daemon
      // runs: the pane's Codex is a daemon client that is not paired yet.
      return { threadId: null, keepCurrent: this.boundViaProcess };
    }

    const annotated = await this.annotateCandidates(candidates);
    const chosen = this.chooseThread(annotated);
    return { threadId: chosen, keepCurrent: this.boundViaProcess };
  }

  private async resolvePaneConnection(
    tree: ProcessTreeSnapshot, tui: string, databases: string[], now: number
  ): Promise<PaneThreadBinding | null> {
    const previous = this.daemonLink;
    const known = previous?.ledger.dbPath;
    const paths = known && databases.includes(known) ? [known, ...databases.filter(file => file !== known)] : databases;
    // Record revisions before discovery so a write racing this pass is checked
    // next time. A stable, proven connection only needs its own ledger.
    const versions = new Map(paths.length > 1 ? paths.map(file => [file, readSqliteRevision(file)?.version ?? null]) : []);
    const otherRevision = (file: string) => databaseRevisions(paths.filter(candidate => candidate !== file).sort(), versions);
    let unpaired = false, unavailable = false;
    const matches: DaemonLink[] = [];
    // Only a shared daemon needs to classify other panes. Use the same
    // process generations for mode detection and pairing in every database.
    const tuiPids = tree.daemonPids.length ? tree.tuiPids : [tui];
    const starts = await getProcessStartTimesMs([...tree.daemonPids, ...tuiPids]);
    for (const file of paths) {
      const inProcess = await findInProcessTuis(tuiPids, file, starts);
      if (!tree.daemonPids.length && !inProcess.has(tui)) {
        // The connect line can land after ps, before the next app-server
        // probe. A snapshot is already unsafe, even without a visible daemon.
        if (await hasThreadlessLog(file, tui, starts.get(tui), "feedback_log_body LIKE 'connected app-server%'")) {
          unpaired = true;
        }
        continue;
      }
      const result = inProcess.has(tui)
        ? await this.findInProcessConnection(tree, tui, file, now, starts.get(tui))
        : await this.findDaemonConnection(tree, tui, inProcess, file, now, starts);
      if (result === 'ambiguous') {
        this.daemonLink = null;
        return { threadId: null, keepCurrent: false, daemonClient: true,
          waitingReason: 'Multiple connections match this pane' };
      }
      if (result === 'unpaired') unpaired = true;
      else if (result === 'unavailable') unavailable = true;
      else if (result) {
        matches.push(result);
        if (previous && file === known && result.tree === previous.tree && result.ledger === previous.ledger &&
          this.otherLogsRevision !== null && this.otherLogsRevision === otherRevision(file)) break;
      }
    }
    // A copied database can contain the same PID, process UUID and connection
    // as the writer's database. Only an open file descriptor distinguishes them.
    const index = matches.length > 1 ? await uniqueOpenDatabase(matches.map(match => match.ledger)) : 0;
    const link = matches[index];
    if (!link) {
      if (!matches.length && unavailable && previous) return { threadId: null, keepCurrent: true, daemonClient: true };
      this.daemonLink = null;
      if (matches.length || unpaired || unavailable) {
        const waitingReason = matches.length ? 'Multiple log databases match this pane'
          : unavailable ? 'Connection logs unavailable' : 'Waiting for confirmed connection ownership';
        return { threadId: null, keepCurrent: false, daemonClient: true, waitingReason };
      }
      return null;
    }
    this.daemonLink = link;
    this.otherLogsRevision = otherRevision(link.ledger.dbPath);
    shareDaemonLedger(link.ledger, now, link.retainedConnections);
    const binding = await this.connectionBinding(link);
    // A native TUI can emit its own thread rows before its first request span.
    return link.ledger.scope === 'daemon' || binding.threadId || binding.freshKey ? binding : null;
  }

  private async findDaemonConnection(
    tree: ProcessTreeSnapshot, tuiPid: string, inProcess: ReadonlySet<string>, dbPath: string, now: number,
    starts: ReadonlyMap<string, number>
  ): Promise<DaemonLink | 'ambiguous' | 'unpaired' | 'unavailable'> {
    const clients: DaemonClient[] = tree.tuiPids
      .filter((pid) => !inProcess.has(pid))
      .map((pid) => ({ pid, startMs: starts.get(pid) ?? Number.NaN }));
    let match: DaemonLink | null = null;
    let incomplete = false;
    for (const daemonPid of tree.daemonPids) {
      const daemonStartedAtMs = starts.get(daemonPid);
      const sinceMs = daemonStartedAtMs ?? now - DEFAULT_LOOKBACK_DAYS * THREAD_CANDIDATE_WINDOW_MS;
      const ledger = await refreshDaemonLedger(dbPath, daemonPid, sinceMs, now, 'daemon',
        this.daemonLink?.ledger, clients, daemonStartedAtMs);
      if (!ledger) {
        incomplete = true;
        continue;
      }
      // ps is machine-wide. A daemon in another home has no request spans here.
      if (!ledger.processUuid) continue;
      const tuiStartedAt = starts.get(tuiPid);
      const previous = this.daemonLink?.ledger === ledger && this.daemonLink.tuiPid === tuiPid &&
        this.daemonLink.tuiStartedAt === tuiStartedAt &&
        this.daemonLink.processUuid === ledger.processUuid ? this.daemonLink : null;
      const fixed = previous ? new Map([[tuiPid, previous.connectionId]]) :
        daemonStartedAtMs !== undefined
          ? await recoverDaemonConnections(daemonPid, daemonStartedAtMs, clients, ledger, now)
          : undefined;
      // Connection messages from a TUI that hosts its own app-server are
      // in this same database, but can never own a managed daemon's span.
      const connects = inProcess.size
        ? new Map([...ledger.connectedAtMs].filter(([pid]) => !inProcess.has(pid))) : ledger.connectedAtMs;
      const pairs = mapConnectionsToClients(clients, ledger.connections, connects, now, fixed, { daemonStartedAtMs });
      ledger.pairOwners(clients, pairs);
      const connectionId = pairs.get(tuiPid);
      if (connectionId === undefined) continue;
      if (match) return 'ambiguous';
      match = {
        tuiPid, tuiStartedAt, connectionId, threadId: previous?.threadId ?? null,
        reconnected: tuiStartedAt !== undefined && daemonStartedAtMs !== undefined && tuiStartedAt < daemonStartedAtMs - 2000,
        sinceMs, processUuid: ledger.processUuid, ledger, tree, ownershipRevision: ledger.revision,
        retainedConnections: new Set(pairs.values()),
      };
    }
    return incomplete ? 'unavailable' : match ?? 'unpaired';
  }

  private async findInProcessConnection(
    tree: ProcessTreeSnapshot, tuiPid: string, dbPath: string, now: number, tuiStartedAt: number | undefined
  ): Promise<DaemonLink | 'ambiguous' | 'unavailable' | null> {
    const previous = this.daemonLink?.tuiPid === tuiPid && this.daemonLink.ledger.daemonPid === tuiPid &&
      this.daemonLink.tuiStartedAt === tuiStartedAt && this.daemonLink.ledger.dbPath === dbPath ? this.daemonLink : null;
    const sinceMs = tuiStartedAt ?? ((this.targetStartTime?.getTime() ?? now - THREAD_CANDIDATE_WINDOW_MS) - 2000);
    const scope = `in-process-${tuiPid}`;
    const ledger = await refreshDaemonLedger(dbPath, tuiPid, sinceMs, now, scope, previous?.ledger, undefined, tuiStartedAt);
    if (!ledger) return previous ? 'unavailable' : null;
    // The native TUI has one in-process client. Ambiguity cannot authorize a
    // clear: keep the existing binding until ownership can be proved.
    const connections = [...ledger.connections].filter(([, connection]) => connection.client === 'codex-tui');
    if (connections.length !== 1) return connections.length > 1 ? 'ambiguous' : null;
    const connectionId = connections[0][0];
    const threadId = previous?.ledger === ledger && previous.processUuid === ledger.processUuid ? previous.threadId : null;
    return { tuiPid, tuiStartedAt, connectionId, threadId, sinceMs, processUuid: ledger.processUuid,
      ledger, tree, ownershipRevision: ledger.revision, retainedConnections: new Set([connectionId]) };
  }

  private enterFreshSession(key: string): null {
    if (key !== this.freshSessionKey || this.currentSession) {
      if (this.currentSession) this.previousSessionId = this.currentSession.sessionId;
      this.freshSessionKey = key;
      this.currentSession = null;
      this.currentThreadId = null;
      this.boundViaProcess = true;
      // Also invalidates asynchronous parser results in the owner callback.
      this.onSessionChange?.(null);
    }
    return null;
  }

  private async connectionBinding(link: DaemonLink): Promise<PaneThreadBinding> {
    const ledger = link.ledger;
    // Take the cursor with this connection's evidence, before any async
    // metadata lookup. Another reader may advance the shared ledger meanwhile.
    const rowId = ledger.lastRowId;
    const events = [...(ledger.connections.get(link.connectionId)?.events ?? [])].reverse();
    const turnsAtRead = [...ledger.turns];
    // A thread/fork request may create an in-memory side conversation while
    // the main task keeps running on this connection (Codex 0.163). Only a
    // persisted fork can replace it. Walk this connection's own history so
    // a cold HUD also recovers instead of retaining an already-wrong thread.
    let selection: typeof events[number] | undefined;
    for (const event of events) {
      if (!event.threadId) { selection = event; break; }
      const [candidate] = await this.annotateCandidates([
        { threadId: event.threadId, lastTs: event.atMs },
      ]);
      if (candidate.isSubagent ||
        ((event.method === 'thread/fork' || event.forked) && candidate.rank < THREAD_RANK_ROLLOUT)) {
        continue;
      }
      selection = event;
      break;
    }

    // A cold HUD may see an old empty thread/start after Codex pruned the
    // later resume/turn request. A newer user turn in a persisted root of
    // this in-process TUI can recover that selection. Compare creation time
    // so delayed old-turn output cannot undo /clear.
    if (ledger.scope !== 'daemon') {
      const selectedAt = selection?.atMs ?? 0;
      const turns = turnsAtRead.filter(([, at]) => at > selectedAt).sort((a, b) => b[1] - a[1]);
      for (const [threadId, at] of turns) {
        const [candidate] = await this.annotateCandidates([{ threadId, lastTs: at }]);
        if (candidate.isSubagent || candidate.rank < THREAD_RANK_ROLLOUT) continue;
        link.threadId = threadId;
        link.selection = { rowId, threadId };
        return { threadId, keepCurrent: true, daemonClient: true };
      }
    }

    if (selection?.threadId === null) {
      link.threadId = null;
      const freshKey = `${link.processUuid}:${link.connectionId}:${selection.requestId}`;
      link.selection = { rowId, threadId: null, freshKey };
      return { threadId: null, keepCurrent: false, daemonClient: true, freshKey };
    }
    // Rows of a long-idle connection may have rotated out of the logs.
    let threadId = selection?.threadId ?? (events.length === 0 ? link.threadId : null);
    // A long turn can prune its thread/start while the initial resume of an
    // older thread survives in that thread's own log bucket. On installations
    // with native writer locks, an unloaded root cannot still own this pane.
    if (process.platform === 'darwin' && link.reconnected && threadId && isThreadId(threadId)) {
      const locks = path.join(getCodexHome(), 'thread-writer-locks');
      if (fs.existsSync(path.join(locks, '.coordination.lock')) && !fs.existsSync(path.join(locks, threadId + '.lock'))) {
        threadId = null;
      }
    }
    link.threadId = threadId;
    link.selection = { rowId, threadId };
    return { threadId, keepCurrent: Boolean(threadId), daemonClient: true };
  }

  /**
   * Pane pid is stable for the lifetime of the pane; avoid re-spawning tmux.
   */
  private async getPanePid(mainPaneId: string): Promise<string | null> {
    if (this.cachedPanePid) {
      try {
        process.kill(Number(this.cachedPanePid), 0);
        return this.cachedPanePid;
      } catch {
        this.cachedPanePid = null;
      }
    }

    const panePid = await getPaneProcessId(mainPaneId);
    if (panePid) {
      this.cachedPanePid = panePid;
    }
    return panePid;
  }

  /**
   * Attach rank/subagent facts to candidates, refreshing the cache as needed.
   */
  private async annotateCandidates(
    candidates: ThreadCandidate[]
  ): Promise<AnnotatedThread[]> {
    const now = Date.now();
    const needsFetch: string[] = [];

    for (const candidate of candidates) {
      const cached = this.threadFactsCache.get(candidate.threadId);
      if (!cached) {
        needsFetch.push(candidate.threadId);
        continue;
      }
      const isFinal = cached.rank >= THREAD_RANK_ROLLOUT || cached.isSubagent;
      if (now - cached.fetchedAt > (isFinal ? THREAD_FACTS_TTL_MS : THREAD_FACTS_NEGATIVE_TTL_MS)) {
        needsFetch.push(candidate.threadId);
      }
    }

    if (needsFetch.length > 0) {
      const stateDbs = getStateDatabaseCandidates();
      const revision = databaseRevisions(stateDbs);
      const fetched = await queryThreadFactsFromState(needsFetch, stateDbs);
      this.stateRevision = fetched !== null ? revision : null;
      if (fetched !== null) {
        for (const threadId of needsFetch) {
          const stateFacts = fetched.get(threadId);
          if (stateFacts) {
            this.threadFactsCache.set(threadId, stateFacts);
            continue;
          }

          // Not in the state DB (yet): an existing rollout file still marks a
          // real session on installs without a state DB or before its row lands.
          const rollout = findRecentRolloutBySessionId(threadId, 2);
          this.threadFactsCache.set(threadId, {
            rank: rollout ? THREAD_RANK_ROLLOUT : THREAD_RANK_LOG_ONLY,
            isSubagent: false,
            rolloutPath: rollout?.path ?? null,
            fetchedAt: now,
          });
        }
      }
      // On transient state-DB failure keep whatever facts we had.
    }

    return candidates.map((candidate) => {
      const facts = this.threadFactsCache.get(candidate.threadId);
      return {
        threadId: candidate.threadId,
        lastTs: candidate.lastTs,
        rank: facts?.rank ?? THREAD_RANK_LOG_ONLY,
        isSubagent: facts?.isSubagent ?? false,
      };
    });
  }

  /**
   * Sticky thread selection: prefer established sessions, never let internal
   * helper threads steal the binding, and only switch on a sustained lead
   * (a real /new or /resume, not interleaved concurrent logging).
   */
  private chooseThread(threads: AnnotatedThread[]): string | null {
    const usable = threads.filter((thread) => !thread.isSubagent);
    if (usable.length === 0) {
      return null;
    }

    // Established sessions (rollout file or state row) by recent activity.
    // Activity decides between established sessions — a /new session holds
    // only a rollout file at first and must still be able to take over.
    // Do not age these out relative to log-only helpers: a quiet user session
    // remains authoritative on cold start too. Candidate discovery already
    // bounds log history by the pane's launch time and the process tree.
    const establishedByActivity = usable
      .filter((thread) => thread.rank >= THREAD_RANK_ROLLOUT)
      .sort((left, right) => right.lastTs - left.lastTs || right.rank - left.rank);
    const newestActive = [...usable].sort(
      (left, right) => right.lastTs - left.lastTs
    )[0];

    const boundId = this.boundViaProcess ? this.currentThreadId : null;
    if (!boundId) {
      // Initial binding: prefer an established session over log-only noise.
      return (establishedByActivity[0] ?? newestActive)?.threadId ?? null;
    }

    const bound = usable.find((thread) => thread.threadId === boundId);
    const challenger = establishedByActivity.find(
      (thread) => thread.threadId !== boundId
    );

    if (!bound) {
      // Bound thread went quiet beyond the window; only follow real sessions.
      return challenger?.threadId ?? null;
    }

    if (bound.rank === THREAD_RANK_LOG_ONLY) {
      // Tentative binding: upgrade to any established session, otherwise
      // follow the newest log-only thread.
      return (challenger ?? newestActive)?.threadId ?? bound.threadId;
    }

    if (challenger && challenger.lastTs - bound.lastTs >= THREAD_SWITCH_MARGIN_MS) {
      return challenger.threadId;
    }

    return bound.threadId;
  }

  /**
   * Get the current session
   */
  getDiagnostics() {
    const sessionId = this.currentSession?.sessionId ?? null;
    const selected = this.daemonLink?.selection;
    const link = selected && selected.threadId === sessionId && (sessionId || (selected.freshKey &&
      selected.freshKey === this.freshSessionKey)) ? this.daemonLink : null;
    return {sessionId, paneId:this.currentPaneId,
      awaitingSessionId: this.isAwaitingSessionId(),
      waitingReason: sessionId || this.freshSessionKey ? undefined : this.bindingWaitReason,
      source: this.freshSessionKey ? 'session-ready' : !this.currentSession ? 'unbound' : this.daemonLink
        ? (this.daemonLink.ledger.scope === 'daemon' ? 'daemon-connection' : 'in-process-connection') :
        this.boundViaProcess ? 'process' : this.acceptedSnapshotThreadId===this.currentSession.sessionId ? 'pane-snapshot' : 'cwd-fallback',
      daemonConnectionId:link?.connectionId, daemonProcessUuid: link?.processUuid,
      daemonStartedAt: link?.ledger.ownerStartedAt, tuiStartedAt: link?.tuiStartedAt,
      tuiPid: link ? Number(link.tuiPid) : undefined,
      daemonLogPath: link?.ledger.realPath, daemonLogRowId: link?.selection?.rowId,
      lastCheckAt:this.lastCheckAt || null,
      lastResolveAt:this.lastFullResolveAt || null, error:this.lastCheckError};
  }

  getCurrentSession(): SessionFile | null {
    return this.currentSession;
  }

  private resolveNextSession(
    next: SessionFile | null,
    currentExists: boolean
  ): SessionFile | null {
    if (next) {
      if (!this.currentSession || this.currentSession.path !== next.path) {
        this.currentSession = next;
        this.onSessionChange?.(next);
        return next;
      }

      this.currentSession = next;
      return this.currentSession;
    }

    if (this.currentSession && currentExists) {
      return this.currentSession;
    }

    if (this.currentSession || this.currentThreadId) {
      this.currentSession = null;
      this.onSessionChange?.(null);
    }

    return null;
  }

  private findFallbackSession(): SessionFile | null {
    const active = findActiveRollouts(60, this.targetCwd || undefined, DEFAULT_LOOKBACK_DAYS);
    if (active.length > 0) {
      return active[0] ?? null;
    }

    if (this.targetStartTime) {
      const recent = this.findBestRecentSession();
      if (recent) {
        return recent;
      }
    }

    return this.findBestRecentSession();
  }

  private findBestRecentSession(): SessionFile | null {
    if (!this.targetStartTime) {
      return findMostRecentRollout(DEFAULT_LOOKBACK_DAYS, this.targetCwd || undefined);
    }

    let rollouts = findRolloutsInDays(DEFAULT_LOOKBACK_DAYS);
    if (this.targetCwd) {
      rollouts = rollouts.filter((rollout) => peekRolloutCwd(rollout.path) === this.targetCwd);
    }

    return this.selectBestSession(rollouts);
  }

  private selectBestSession(sessions: SessionFile[]): SessionFile | null {
    if (sessions.length === 0) {
      return null;
    }

    if (!this.targetStartTime) {
      const sorted = sessions.sort((left, right) => right.modifiedAt.getTime() - left.modifiedAt.getTime());
      return sorted[0] ?? null;
    }

    const targetMs = this.targetStartTime.getTime();

    let candidates = sessions.filter(
      (session) => Math.abs(session.timestamp.getTime() - targetMs) <= TARGET_START_TOLERANCE_MS
    );

    if (candidates.length === 0) {
      candidates = sessions;
    }

    candidates.sort((left, right) => {
      const leftDelta = Math.abs(left.timestamp.getTime() - targetMs);
      const rightDelta = Math.abs(right.timestamp.getTime() - targetMs);
      if (leftDelta !== rightDelta) {
        return leftDelta - rightDelta;
      }
      return right.modifiedAt.getTime() - left.modifiedAt.getTime();
    });

    return candidates[0] ?? null;
  }

}
