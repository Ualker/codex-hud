/**
 * Session finder for locating active/recent Codex session rollout files
 * Searches ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl
 */

import * as fs from 'fs';
import * as path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { getCodexHome, getSessionsDir } from '../utils/codex-path.js';
import { readTextSync } from '../utils/regular-file.js';
import { tmuxServer } from '../utils/tmux-server.js';
import { getPaneProcessId, readProcessTable } from './process-probes.js';
import { sanitizeDisplayText } from '../utils/display-text.js';
import { querySqlite, readSqliteRevision } from './sqlite.js';
import { refreshDaemonLedger, shareDaemonLedger, readReconnectHistory, type DatabaseLedger } from './database-ledger.js';
import {
  findInProcessTuis, findThreadlessLogs, hasConflictingTuiProcesses, logHistory, needsInProcessTuiRecheck,
} from './in-process-tuis.js';
import { ledgerWindow } from './ledger-tail.js';
import { getProcessStartTimesMs } from './process-start-times.js';
import { readTuiConnectTimes } from './tui-connect-logs.js';
import {
  extractCodexRuntimeHookState,
  isCodexProcessCommand,
  readCodexInvocation,
} from './runtime-hooks.js';
import { isProcessAlive } from './codex-liveness.js';
import {
  isInteractiveCodexCommand,
  isManagedDaemonCommand,
  isRecoveredOwner,
  mapConnectionsToClients,
  mapReconnectedClients,
  START_SLACK_MS,
  type DaemonClient,
  type ThreadEvent,
} from './codex-daemon.js';
import { DEEP_IDLE_AFTER_MS } from '../utils/idle-policy.js';
import type { BindingHistoryEntry, SessionInfo } from '../types.js';
import {
  DEFAULT_LOOKBACK_DAYS, customSessionsRoot, findActiveRollouts, findMostRecentRollout, findRolloutBySessionId,
  findRolloutsInDays, isSubagentSessionSource, normalizePath, parseRolloutFilename, peekRolloutCwd,
  peekRolloutMetadata, scopedRolloutPath, type SessionFile,
} from './rollout-discovery.js';
export { peekRolloutMetadata, findMostRecentRollout, findActiveRollouts, findRolloutBySessionId, type SessionFile } from './rollout-discovery.js';
import { databaseCandidates, stateColumns } from './state-databases.js';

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
const CATCHING_UP = 'Catching up on connection history';
const WAITING_FOR_TUI_BIRTH = 'Waiting for TUI start time to verify connection ownership';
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

interface SnapshotOwner { pane: string; server: string | null }
interface CachedSnapshot { version: string; owner: SnapshotOwner | null }

function snapshotVersion(stat: fs.BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function readSnapshotOwner(file: string, version: string, cache: Map<string, CachedSnapshot>): SnapshotOwner | null {
  const cached = cache.get(file);
  if (cached?.version === version) return cached.owner;
  const body = readTextSync(file);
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

function findRolloutInRoot(
  rootDir: string,
  sessionId: string,
  sinceMs?: number
): SessionFile | null {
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
        entry.isFile() && entry.name.includes(sessionId) &&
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

  return newest;
}

function buildSessionFile(filePath: string, expectedThreadId?: string): SessionFile | null {
  const parsed = parseRolloutFilename(path.basename(filePath));
  const metadata = parsed && peekRolloutMetadata(filePath);
  if (!parsed || metadata?.sessionId !== (expectedThreadId ?? parsed.sessionId)) {
    return null;
  }

  try {
    const stats = fs.statSync(filePath);
    return {
      path: filePath,
      sessionId: expectedThreadId ?? parsed.sessionId,
      source: metadata.source,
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
  const active = findRolloutInRoot(getSessionsDir(), threadId, sinceMs);
  if (active || customSessionsRoot()) return active;
  return findRolloutInRoot(path.join(getCodexHome(), ARCHIVED_SESSIONS_SUBDIR), threadId, sinceMs);
}

async function findSessionByThreadId(
  sessionId: string,
  targetCwd: string | null,
  knownRolloutPath?: string | null, knownLogDatabase?: string
): Promise<SessionFile | null> {
  if (knownRolloutPath) {
    // An authoritative path must not silently fall back to a superseded file.
    const file = scopedRolloutPath(knownRolloutPath, customSessionsRoot());
    if (file) return buildSessionFile(file, sessionId);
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

// A successful lookup can still read the previous thread for several
// seconds while Codex batches its logs. Only accept a later event from
// this daemon, within the rows the binding actually processed. A bounded
// primary-key range keeps this check cheap on a busy multi-account host.
export async function daemonCaughtUp(binding: ReturnType<SessionFinder['getDiagnostics']>, since: number) {
  const { daemonLogPath: file, daemonLogRowId: cursor, daemonProcessUuid: owner, lastCheckAt } = binding;
  if (!file || !owner || !cursor || !Number.isSafeInteger(cursor) || cursor < 1 ||
      !lastCheckAt || lastCheckAt <= since || !Number.isSafeInteger(since)) return false;
  const sql = `SELECT 1 FROM logs WHERE id BETWEEN ${Math.max(1, cursor - 511)} AND ${cursor}
    AND process_uuid = '${escapeSqlString(owner)}'
    AND ts * 1000 + COALESCE(ts_nanos, 0) / 1000000.0 BETWEEN ${since} AND ${lastCheckAt}
    LIMIT 1`;
  return (await querySqlite(file, [sql])) === '1';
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
  resumeIds?: Map<string, string | null>;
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
  const resumeIds = new Map<string, string | null>();
  for (const pid of tuiPids) {
    const id = readCodexInvocation(commandsByPid.get(pid)!)?.resumeId;
    if (id !== undefined) resumeIds.set(pid, id);
  }

  const result: string[] = [];
  const codexPids: string[] = [];
  const seen = new Set<string>();
  const queue = [rootPid];

  // Traverse generously so build jobs / parallel test workers under the shell
  // cannot crowd out the Codex process before BFS reaches it.
  while (queue.length > 0 && seen.size < 256) {
    const pid = queue.shift();
    if (!pid || seen.has(pid) || excluded.has(pid)) {
      continue;
    }

    seen.add(pid);
    const cmd = commandsByPid.get(pid) ?? '';
    if (isCodexProcessCommand(cmd)) {
      codexPids.push(pid);
      if (!result.includes(pid)) result.push(pid);
    } else if (result.length < 32) {
      result.push(pid);
    }
    queue.push(...(childrenByParent.get(pid) ?? []));
  }

  const currentServerPid = tmuxServer(process.env.TMUX)?.match(/,(\d+)$/)?.[1];
  return {
    processIds: result,
    commands: result
      .map((pid) => commandsByPid.get(pid))
      .filter((command): command is string => Boolean(command)),
    codexPids,
    daemonPids,
    multipleTmuxServers: !!currentServerPid && tmuxServers.has(currentServerPid) && tmuxServers.size > 1,
    tuiPids,
    resumeIds,
  };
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

  const candidates = databaseCandidates('logs');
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

interface ThreadPage {
  rows: ThreadCandidate[];
  next?: () => Promise<ThreadPage | null>;
}

/** Choose the live log database before walking older pages. An exhausted
 * writer must never let the next page come from an unrelated copy. */
async function findThreadCandidatesForProcesses(
  processIds: string[], sinceMs: number, ownerPid: string, databases: readonly string[]
): Promise<ThreadPage | null> {
  const prioritized = processIds.includes(ownerPid) ? [ownerPid, ...processIds] : processIds;
  const validProcessIds = [...new Set(prioritized)].filter(pid => /^\d+$/.test(pid)).slice(0, 32);
  if (!validProcessIds.length) return { rows: [] };
  const processFilter = validProcessIds.map(pid => `process_uuid LIKE 'pid:${pid}:%'`).join(' OR ');
  const sinceSeconds = Math.max(0, Math.floor(sinceMs / 1000));
  // The TUI's agents overview includes other panes' threads.
  const filter = `ts >= ${sinceSeconds} AND (${processFilter})
    AND target NOT LIKE 'codex_tui::app::agents_overview%'`;
  // Take one complete timestamp from a real row. MAX(ts) and MAX(ts_nanos)
  // can otherwise come from different seconds. Keep nanoseconds inside SQL
  // and only export milliseconds, within the numeric range of JS sqlite.
  const latest = 'MAX(ts * 1000000000 + COALESCE(ts_nanos, 0))';
  async function read(dbPath: string, offset = 0): Promise<ThreadPage | null> {
    // Materializing the time range avoids a full scan of the thread index.
    // SQLite before 3.35 does not understand AS MATERIALIZED.
    const sql = (materialized: boolean) => `
${materialized ? `WITH recent_logs AS MATERIALIZED (
  SELECT rowid AS log_row, thread_id, ts, ts_nanos FROM logs WHERE ${filter}
)` : ''}
SELECT thread_id, ${latest} / 1000000 AS last_ms
FROM ${materialized ? 'recent_logs' : 'logs'}
WHERE ${materialized ? '' : filter + ' AND '}thread_id IS NOT NULL AND thread_id != ''
GROUP BY thread_id
ORDER BY ${latest} DESC, MAX(${materialized ? 'log_row' : 'rowid'}) DESC
LIMIT ${MAX_THREAD_CANDIDATES} OFFSET ${offset}`.trim();
    const output = await querySqlite(dbPath, [sql(true)], 'metadata') ??
      await querySqlite(dbPath, [sql(false)], 'metadata');
    if (output === null) return null;
    const lines = output ? output.split('\n') : [];
    const rows: ThreadCandidate[] = [];
    for (const line of lines) {
      const [threadId, lastMs] = line.split('\x1f');
      const lastTs = Number(lastMs);
      if (threadId && isThreadId(threadId) && Number.isFinite(lastTs)) rows.push({ threadId, lastTs });
    }
    return { rows, next: lines.length === MAX_THREAD_CANDIDATES ? () => read(dbPath, offset + lines.length) : undefined };
  }

  let sawSuccessfulQuery = false;
  const matches: { dbPath: string; page: ThreadPage }[] = [];
  for (const dbPath of databases) {
    const page = await read(dbPath);
    if (!page) continue;
    sawSuccessfulQuery = true;
    if (page.rows.length || page.next) matches.push({ dbPath, page });
  }
  if (!matches.length) return sawSuccessfulQuery ? { rows: [] } : null;
  if (matches.length === 1) return matches[0].page;
  const index = await uniqueOpenDatabase(matches.map(({ dbPath }) => ({
    daemonPid: ownerPid, dbPath, dbIdentity: readSqliteRevision(dbPath)?.identity,
  })));
  return matches[index]?.page ?? null;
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
  stateVersion?: string;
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
): Promise<{ facts: Map<string, ThreadFacts>; complete: boolean }> {
  const facts = new Map<string, ThreadFacts>();
  if (!threadIds.length || !stateDbs.length) return { facts, complete: true };
  const idList = threadIds.map((id) => `'${escapeSqlString(id)}'`).join(', ');
  const root = customSessionsRoot();
  let complete = true;
  for (const dbPath of stateDbs) {
    const columns = await stateColumns(dbPath);
    if (!columns) { complete = false; continue; }
    const statements: string[] = [];
    if (columns.has('thread.id') && (columns.has('thread.rollout_path') || columns.has('thread.thread_source'))) {
      const file = columns.has('thread.rollout_path') ? 'rollout_path' : "''";
      const source = columns.has('thread.thread_source') ? 'thread_source' : "''";
      statements.push(`SELECT 'thread' AS kind, id, ${file} AS path, ${source} AS source FROM threads WHERE id IN (${idList})`);
    }
    if (columns.has('edge.child_thread_id')) {
      statements.push(`SELECT 'edge' AS kind, child_thread_id FROM thread_spawn_edges WHERE child_thread_id IN (${idList})`);
    }
    if (!statements.length) continue;
    const output = await querySqlite(dbPath, statements, 'metadata');
    if (output === null) {
      complete = false;
      continue;
    }

    const now = Date.now();
    for (const line of output.split('\n')) {
      if (!line) {
        continue;
      }
      const [kind, threadId, rolloutPath, source] = line.split('\x1f');
      if (!threadId) {
        continue;
      }
      const existing = facts.get(threadId) ?? {
        rank: THREAD_RANK_CONFIRMED,
        isSubagent: false,
        rolloutPath: null,
        fetchedAt: now,
      };
      // A newer schema can be empty or only partially populated. Keep the
      // first in-scope path, but a spawn edge in any schema rules out a root.
      if (kind === 'edge' || source === 'subagent') existing.isSubagent = true;
      if (kind === 'thread' && !existing.rolloutPath) {
        const file = scopedRolloutPath(rolloutPath, root);
        if (!file && root && rolloutPath && !existing.isSubagent) continue;
        existing.rolloutPath = file;
      }
      facts.set(threadId, existing);
    }
  }
  return { facts, complete };
}

/** A statusline snapshot already identifies the displayed thread. Resolve its
 * actual file, including resumed sessions, without guessing from cwd or mtime. */
export async function findDisplayedRollout(threadId: string): Promise<SessionFile | null> {
  if (!isThreadId(threadId)) return null;
  const { facts } = await queryThreadFactsFromState([threadId], databaseCandidates('state'));
  const indexed = facts.get(threadId)?.rolloutPath;
  const root = getSessionsDir();
  // Fresh threads can appear on disk before their state index row commits.
  if (!indexed) return findRolloutBySessionId(threadId, 1, root);
  const file = scopedRolloutPath(indexed, root);
  return file ? buildSessionFile(file, threadId) : null;
}

function isLogBackedSession(session: SessionFile | null): boolean {
  return Boolean(session?.metadata && session.path.startsWith(LOG_SESSION_PATH_PREFIX));
}

/** Only positive evidence should evict a binding during a partial write. */
function rolloutConflictsWith(session: SessionFile): boolean {
  const root = customSessionsRoot();
  if (root && !scopedRolloutPath(session.path, root)) return true;
  const metadata = peekRolloutMetadata(session.path);
  return !!metadata?.sessionId &&
    (metadata.sessionId !== session.sessionId || isSubagentSessionSource(metadata.source));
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

interface PendingOwnership {
  pids: string[];
  logs: Map<string, { version: string; identity: string; watermark: number }>;
}

/** An unrelated append in a busy sibling must not trigger another full ps.
 * Only skip a contiguous, positively checked tail. Restores, unknown commits,
 * new databases and fresh connection evidence always go through discovery. */
async function ownershipChanged(pending: PendingOwnership): Promise<boolean> {
  const files = databaseCandidates('logs');
  if (files.length !== pending.logs.size || !pending.pids.every(isProcessAlive)) return true;
  for (const file of files) {
    const last = pending.logs.get(file);
    const revision = readSqliteRevision(file);
    if (!last || !revision?.version || revision.identity !== last.identity) return true;
    if (revision.version === last.version) continue;
    const window = await ledgerWindow(file, revision.version, last.watermark, pending.pids, true);
    if (!window?.skip || window.watermark <= last.watermark) return true;
    last.version = revision.version;
    last.watermark = window.watermark;
  }
  return false;
}

interface PaneThreadBinding {
  threadId: string | null;
  keepCurrent: boolean;
  freshKey?: string;
  waitingReason?: string;
  catchingUp?: boolean;
  pendingOwnership?: PendingOwnership;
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
  inferred?: boolean;
  evidence?: 'connect-line' | 'reconnect' | 'startup-timing' | 'unverified-start';
  connectionId: number;
  threadId: string | null;
  selection?: { rowId: number; threadId: string | null; freshKey?: string };
  processUuid: string | null;
  sinceMs: number;
}

// In-process TUIs can also surface a helper through process history, turn
// recovery or a shell snapshot after the main request span has rotated out.
function isTemporaryThread(link: DaemonLink | null, threadId: string): boolean {
  return link?.ledger.connections.get(link.connectionId)?.temporaryThreadIds?.includes(threadId) ?? false;
}

// A long turn can prune its thread/start while an older resume survives.
// Native writer locks can rule out a retired root, never select its replacement.
function threadWasUnloaded(ledger: DatabaseLedger, threadId: string): boolean {
  if (ledger.scope !== 'daemon' || !isThreadId(threadId)) return false;
  const locks = path.join(getCodexHome(), 'thread-writer-locks');
  return !fs.existsSync(path.join(locks, threadId + '.lock')) && fs.existsSync(path.join(locks, '.coordination.lock'));
}

/** A /side fork can survive pruning of the main selection, including in
 * process and shell-snapshot fallback paths. A persisted fork is selectable. */
function isUnpersistedFork(link: DaemonLink | null, threadId: string, rank: number): boolean {
  if (!link || rank >= THREAD_RANK_ROLLOUT) return false;
  const events = link.ledger.connections.get(link.connectionId)?.events ?? [];
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.threadId === threadId) return event.method === 'thread/fork' || event.forked === true;
  }
  return false;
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
  private catchingUp = false;
  private pendingOwnership?: PendingOwnership;
  private lastCheckAt = 0;
  private currentSession: SessionFile | null = null;
  private publishedBinding: string | null = null;
  private bindingHistory: readonly BindingHistoryEntry[] = [];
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
  private singleCandidate?: { revision: string; pids: string; sinceMs: number; row: ThreadCandidate };
  private quiet = false;
  private daemonLink: DaemonLink | null = null;
  private readonly pagedLedgers = new Map<string, DatabaseLedger>();
  private otherLogsRevision: string | null = null;
  private observedLogs: string[] = [];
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
    // An append can accompany a historical correction. The periodic proof
    // must still run after writes stop, including in deep idle.
    if (paneChanged || this.catchingUp || needsInProcessTuiRecheck(this.observedLogs, now)) force = true;
    const pending = this.pendingOwnership;
    if (pending && (force || await ownershipChanged(pending))) {
      this.pendingOwnership = undefined;
      this.fullResolveIntervalMs = FULL_RESOLVE_INTERVAL_MS;
      force = true;
    }
    let currentExists = !paneChanged && !!current;

    if (current && currentExists && !isLogBackedSession(current)) {
      try {
        const stats = fs.statSync(current.path);
        currentExists = stats.isFile();
        current.modifiedAt = stats.mtime;
        current.size = stats.size;
      } catch {
        currentExists = false;
      }
      if (currentExists && (force || now - this.lastFullResolveAt >= this.fullResolveIntervalMs) && rolloutConflictsWith(current)) {
        // An atomic rewrite can keep the pathname and replace session_meta.
        // Revoke the old binding before any possibly failing async probes.
        this.threadFactsCache.delete(current.sessionId);
        this.currentThreadId = null;
        this.resolveNextSession(null, false);
        currentExists = false;
        force = true;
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
        // Active daemon checks immediately need the same clients again for
        // pairing. Claim them together so staggered HUDs share that one set
        // and BSD ps does not first walk the system for just two PIDs.
        const pids = process.platform === 'darwin' && !this.quiet && link.ledger.scope === 'daemon'
          ? [...link.tree.daemonPids, ...link.tree.tuiPids] : [link.tuiPid, link.ledger.daemonPid];
        const births = await getProcessStartTimesMs(pids);
        alive = (link.tuiStartedAt === undefined || births.get(link.tuiPid) === link.tuiStartedAt) &&
          (link.ledger.ownerStartedAt === undefined || births.get(link.ledger.daemonPid) === link.ledger.ownerStartedAt);
      }
      if (!alive) {
        this.retireConnection();
        link = null;
        currentExists = false;
        force = true;
      }
    }
    if (link) {
      const ledger = await refreshDaemonLedger(
        link.ledger.dbPath, link.ledger.daemonPid, link.sinceMs, now, link.ledger.scope, link.ledger
      );
      const replaced = ledger ? ledger !== link.ledger || ledger.processUuid !== link.processUuid
        : !fs.existsSync(link.ledger.dbPath);
      if (replaced || ledger?.catchingUp) {
        // A partial scan can only retain a binding from the same process
        // and database generation. Never use a retired link below.
        if (replaced) {
          this.retireConnection();
          currentExists = false;
          force = true;
        }
        if (ledger?.catchingUp) {
          this.catchingUp = true;
          this.bindingWaitReason = CATCHING_UP;
          return this.currentSession;
        }
      } else if (ledger && link.evidence === 'reconnect' &&
        !ledger.connections.get(link.connectionId)?.owner) {
        // A second resume of the same root disproves this connection.
        // Do not show a subsequent /new from it while discovery catches up.
        this.bindingWaitReason = 'Multiple connections match this pane';
        this.clearSelection();
        currentExists = false;
        force = true;
      } else if (current && isTemporaryThread(link, current.sessionId)) {
        // A late request or peer snapshot can disprove a tentative binding.
        // Re-resolve now, even if no replacement thread is known yet.
        currentExists = false;
        force = true;
      } else if (ledger && link.inferred &&
        (ledger.revision === null || ledger.lastEvidenceRowId > (link.selection?.rowId ?? 0) ||
          (link.tuiStartedAt === undefined && link.ownershipRevision !== ledger.revision))) {
        // Fresh evidence may settle an inferred connection for another TUI.
        // Check ownership before reading this connection's next selection.
        force = true;
      } else if (ledger && !force) {
        if (this.quiet && link.tuiStartedAt !== undefined && current && currentExists && !isLogBackedSession(current) &&
          link.ownershipRevision !== null && link.ownershipRevision === ledger.revision &&
          !threadWasUnloaded(ledger, current.sessionId)) {
          if (now - this.lastFullResolveAt < this.fullResolveIntervalMs) return current;
          if (await this.idleBindingStillCurrent(link, now)) {
            shareDaemonLedger(ledger, now, link.retainedConnections);
            this.lastFullResolveAt = now;
            return this.applyResolveBackoff(current, current.path);
          }
        }
        const binding = await this.connectionBinding(link);
        if (binding.waitingReason && (current || this.freshSessionKey)) {
          this.bindingWaitReason = binding.waitingReason;
          return this.clearSelection();
        }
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
    this.catchingUp = binding.catchingUp === true;
    if (!this.catchingUp) this.pagedLedgers.clear();
    const previousWait = this.pendingOwnership;
    this.pendingOwnership = binding.pendingOwnership;
    if (binding.pendingOwnership) {
      // A proved client without a unique owner cannot use any fallback.
      // Avoid repeated full ps scans while log revisions and PIDs are stable.
      const stable = previousWait && previousWait.pids.join(',') === binding.pendingOwnership.pids.join(',') &&
        this.bindingWaitReason === binding.waitingReason;
      this.fullResolveIntervalMs = stable
        ? Math.min(FULL_RESOLVE_INTERVAL_MAX_MS, Math.round(this.fullResolveIntervalMs * FULL_RESOLVE_BACKOFF_FACTOR))
        : FULL_RESOLVE_INTERVAL_MS;
      this.bindingWaitReason = binding.waitingReason;
      return this.clearSelection();
    }
    this.bindingWaitReason = binding.waitingReason;
    if (this.catchingUp) return this.currentSession;
    if (binding.freshKey) return this.enterFreshSession(binding.freshKey);
    if (binding.threadId) {
      this.boundViaProcess = true;
      return this.applyResolveBackoff(
        await this.bindThread(binding.threadId, currentExists),
        previousPath
      );
    }
    if (this.freshSessionKey) {
      if (binding.waitingReason || (binding.daemonClient && !binding.keepCurrent)) return this.clearSelection();
      return null;
    }
    if (current && this.threadFactsCache.get(current.sessionId)?.isSubagent) currentExists = false;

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
    if (!threadId || isTemporaryThread(this.daemonLink, threadId)) {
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

  /** Only a proven, stable connection earns a slower process scan. The
   * incremental lifecycle poll and forced evidence checks never back off. */
  setIdleFor(ms: number): void {
    const established = this.daemonLink?.tuiStartedAt !== undefined && this.currentSession &&
      !isLogBackedSession(this.currentSession) && !this.catchingUp && !this.pendingOwnership && !this.lastCheckError;
    const quiet = established && !this.daemonLink?.inferred ? ms : 0;
    const limit = quiet >= DEEP_IDLE_AFTER_MS ? FULL_RESOLVE_INTERVAL_DEEP_IDLE_MAX_MS :
      quiet >= 300_000 ? 45_000 : quiet >= 120_000 ? 30_000 : quiet >= 30_000 ? 18_000 : FULL_RESOLVE_INTERVAL_MAX_MS;
    if (limit > this.fullResolveIntervalMaxMs && established && this.fullResolveIntervalMs >= FULL_RESOLVE_INTERVAL_MAX_MS) {
      this.fullResolveIntervalMs = limit;
    }
    this.quiet = limit > FULL_RESOLVE_INTERVAL_MAX_MS;
    this.fullResolveIntervalMaxMs = limit;
    this.fullResolveIntervalMs = Math.min(this.fullResolveIntervalMs, limit);
  }

  private async idleBindingStillCurrent(link: DaemonLink, now: number): Promise<boolean> {
    // Even with silent logs, a resumed thread can move in the state database
    // and the pane can acquire a different process. Keep checking both on
    // the full-resolve clock, without starting SQLite just to reread them.
    const revision = this.currentThreadId && this.threadFactsCache.get(this.currentThreadId)?.stateVersion;
    if (!revision || revision !== databaseRevisions(databaseCandidates('state'))) {
      this.threadFactsCache.clear();
      return false;
    }
    const others = databaseCandidates('logs').filter(file => file !== link.ledger.dbPath).sort();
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
   * of waiting out the facts TTL and poll interval. Return true when the
   * event already requested a forced check, so the caller need not repeat it.
   */
  async noteRolloutAppeared(rolloutPath: string): Promise<boolean> {
    // Appends to an established rollout do not upgrade its binding evidence.
    if (this.currentSession?.path === rolloutPath && !isLogBackedSession(this.currentSession)) {
      if (!rolloutConflictsWith(this.currentSession)) return false;
    } else {
      const parsed = parseRolloutFilename(path.basename(rolloutPath));
      if (!parsed) return false;
      // The exact pane snapshot can disappear before the first user message
      // creates its rollout. Keep that thread eligible alongside the bound ID.
      const known = parsed.sessionId === this.acceptedSnapshotThreadId || parsed.sessionId === this.currentThreadId;
      const facts = this.threadFactsCache.get(parsed.sessionId);
      if (!known && (!facts || facts.rank >= THREAD_RANK_ROLLOUT || facts.isSubagent)) return false;
      this.threadFactsCache.delete(parsed.sessionId);
    }
    await this.check(true);
    return true;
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
    this.catchingUp = false;
    this.pagedLedgers.clear();
    this.pendingOwnership = undefined;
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
    this.observedLogs = [];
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
      // A sibling can exit while the pane and its daemon stay alive. A dead
      // PID has no birth time and would force a full historical lookup. Keep
      // its old connect line in the ledger to disqualify ambiguous owners.
      const tree = cached.snapshot;
      if (tree.daemonPids.length) {
        const tuiPids = tree.tuiPids.filter(isProcessAlive);
        if (tuiPids.length !== tree.tuiPids.length) cached.snapshot = { ...tree, tuiPids };
      }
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
    const current = this.currentSession;
    const facts = this.threadFactsCache.get(threadId);
    const rejectSelection = () => {
      if (this.currentThreadId === threadId) this.currentThreadId = null;
      return this.resolveNextSession(null, currentExists && current?.sessionId !== threadId);
    };
    if (facts?.isSubagent || isUnpersistedFork(this.daemonLink, threadId, facts?.rank ?? THREAD_RANK_LOG_ONLY)) {
      return rejectSelection();
    }
    this.freshSessionKey = null;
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

    let next: SessionFile | null = null;
    if (current && isLogBackedSession(current) && current.sessionId === threadId) {
      // annotateCandidates has already probed recent files. Reuse its
      // negative until the short TTL expires or a watcher invalidates it.
      const file = facts?.rolloutPath && scopedRolloutPath(facts.rolloutPath, customSessionsRoot());
      const rollout = file ? buildSessionFile(file, threadId) : facts ? null : findRecentRolloutBySessionId(threadId, 2);
      next = rollout ?? (await buildLogBackedSession(threadId, this.targetCwd, logs)) ?? current;
    } else {
      next = await findSessionByThreadId(threadId, this.targetCwd, facts?.rolloutPath ?? null, logs);
    }

    // A snapshot or an older archived rollout can bypass recent-file ranking.
    if (isSubagentSessionSource(next?.source)) {
      if (facts) facts.isSubagent = true;
      return rejectSelection();
    }
    if (current && current.sessionId !== threadId) this.previousSessionId = current.sessionId;
    const previousThreadId = this.currentThreadId;
    this.currentThreadId = threadId;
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
    this.observedLogs = [];
    const panePid = await this.getPanePid(mainPaneId);
    if (!panePid) {
      this.runtimeHookOverrides = [];
      this.runtimeHooksEnabled = null;
      return { threadId: null, keepCurrent: this.boundViaProcess };
    }

    const databases = databaseCandidates('logs');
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
      this.observedLogs = databases;
      const connection = await this.resolvePaneConnection(processTree, tui, databases, now);
      if (connection) return connection;
    }

    const sinceMs = Math.max(
      now - THREAD_CANDIDATE_WINDOW_MS,
      (this.targetStartTime?.getTime() ?? 0) - 60_000
    );
    const processIds = processTree?.processIds ?? [panePid];
    const ownerPid = tui ?? panePid;
    let candidates = await this.recentProcessThreads(processIds, sinceMs, ownerPid, databases);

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
      candidates && !candidates.rows.length && !candidates.next && !this.boundViaProcess &&
      !this.historicalPaneProbeDone && launchMs !== undefined &&
      Number.isFinite(launchMs) && historicalSince < sinceMs
    ) {
      const historical = await findThreadCandidatesForProcesses(processIds, historicalSince, ownerPid, databases);
      if (historical !== null) {
        this.historicalPaneProbeDone = true;
        candidates = historical;
      }
    }

    // A busy fan-out can fill the entire first page with subagents.
    // Keep the first tentative match only if no established root is found.
    let tentative: string | null = null;
    while (candidates) {
      const annotated = await this.annotateCandidates(
        candidates.rows.filter(row => !isTemporaryThread(this.daemonLink, row.threadId))
      );
      const chosen = this.chooseThread(annotated.filter(row => !isUnpersistedFork(this.daemonLink, row.threadId, row.rank)));
      if (chosen && annotated.some(row => row.threadId === chosen && row.rank >= THREAD_RANK_ROLLOUT)) {
        return { threadId: chosen, keepCurrent: this.boundViaProcess };
      }
      tentative ??= chosen;
      if (!candidates.next) break;
      candidates = await candidates.next();
    }
    return { threadId: tentative, keepCurrent: this.boundViaProcess };
  }

  // The legacy process path has no connection ledger. A single match
  // cannot change rank as the time window advances. Revalidate the PID set
  // and the entire database version first. Ambiguous or multi-database
  // selections always need fresh ranking and open-handle evidence.
  private async recentProcessThreads(
    processIds: string[], sinceMs: number, ownerPid: string, databases: string[]
  ): Promise<ThreadPage | null> {
    const revision = databases.length === 1 ? databaseRevisions(databases) : null;
    const pids = processIds.join(',');
    const last = this.singleCandidate;
    if (last && revision === last.revision && pids === last.pids && sinceMs >= last.sinceMs &&
        last.row.lastTs >= Math.floor(sinceMs / 1000) * 1000) return { rows: [last.row] };
    const page = await findThreadCandidatesForProcesses(processIds, sinceMs, ownerPid, databases);
    this.singleCandidate = revision && page?.rows.length === 1 && !page.next && revision === databaseRevisions(databases)
      ? { revision, pids, sinceMs, row: page.rows[0] } : undefined;
    return page;
  }

  private retireConnection(): void {
    this.daemonLink = null;
    this.processTree = null;
    this.boundViaProcess = false;
    this.threadFactsCache.clear();
    this.clearSelection();
  }

  /** Ready and unbound both have a null session. Leaving a ready prompt
   * still needs to revoke its published binding and clear the overview. */
  private clearSelection(): null {
    const changed = this.currentSession !== null || this.freshSessionKey !== null;
    this.currentSession = null;
    this.currentThreadId = null;
    this.freshSessionKey = null;
    if (changed) this.publishSessionChange();
    return null;
  }

  private async resolvePaneConnection(
    tree: ProcessTreeSnapshot, tui: string, databases: string[], now: number
  ): Promise<PaneThreadBinding | null> {
    let previous = this.daemonLink;
    const known = previous?.ledger.dbPath;
    const paths = known && databases.includes(known) ? [known, ...databases.filter(file => file !== known)] : databases;
    // Record revisions before discovery so a write racing this pass is checked
    // next time. A stable, proven connection only needs its own ledger.
    const versions = new Map(paths.length > 1 || !previous
      ? paths.map(file => [file, readSqliteRevision(file)?.version ?? null]) : []);
    const otherRevision = (file: string) => databaseRevisions(paths.filter(candidate => candidate !== file).sort(), versions);
    const waiting = (waitingReason: string, unavailable = false): PaneThreadBinding => {
      this.daemonLink = null;
      const logs: PendingOwnership['logs'] = new Map();
      if (!unavailable) for (const file of databases) {
        const revision = readSqliteRevision(file);
        if (!revision?.version || versions.get(file) !== revision.version) break;
        const tail = logHistory(file, revision.identity);
        if (!tail) break;
        logs.set(file, { version: revision.version, identity: revision.identity, watermark: tail.watermark });
      }
      return { threadId: null, keepCurrent: false, daemonClient: true, waitingReason,
        pendingOwnership: logs.size === databases.length ? { logs, pids: [tui, ...tree.daemonPids] } : undefined };
    };
    let unpaired = false, unavailable = false;
    let checkedTuiProcesses = false;
    const matches: DaemonLink[] = [];
    // Only a shared daemon needs to classify other panes. Use the same
    // process generations for mode detection and pairing in every database.
    const tuiPids = tree.daemonPids.length ? tree.tuiPids : [tui];
    const starts = await getProcessStartTimesMs([...tree.daemonPids, ...tuiPids]);
    for (const file of paths) {
      const inProcess = await findInProcessTuis(tuiPids, file, starts, now - THREAD_CANDIDATE_WINDOW_MS);
      if (!inProcess) {
        unavailable = true;
        continue;
      }
      // A restore may remove all evidence of this client. In that case
      // discovery never asks for another ledger, so revoke the old one now.
      if (previous?.ledger.dbPath === file && previous.ledger.historyReplaced()) {
        this.retireConnection();
        previous = null;
      }
      if (inProcess.has(tui) && !starts.has(tui) && !checkedTuiProcesses) {
        const since = Math.min(this.targetStartTime?.getTime() ?? now, now - THREAD_CANDIDATE_WINDOW_MS);
        const conflict = await hasConflictingTuiProcesses(paths, tui, since - START_SLACK_MS);
        if (conflict === null) return waiting('Connection logs unavailable', true);
        if (conflict) return waiting(WAITING_FOR_TUI_BIRTH, true);
        checkedTuiProcesses = true;
      }
      if (!tree.daemonPids.length && !inProcess.has(tui)) {
        // The connect line can land after ps, before the next app-server
        // probe. A snapshot is already unsafe, even without a visible daemon.
        const connected = await findThreadlessLogs(file, [tui], starts, 'connect');
        if (connected === null) unavailable = true;
        else if (connected.has(tui) ||
          (await readTuiConnectTimes([{ pid: tui, startMs: starts.get(tui) ?? NaN }])).has(tui)) unpaired = true;
        continue;
      }
      const result = inProcess.has(tui)
        ? await this.findInProcessConnection(tree, tui, file, now, starts.get(tui))
        : await this.findDaemonConnection(tree, tui, inProcess, file, now, starts);
      if (result === 'catching-up') {
        return { threadId: null, keepCurrent: true, daemonClient: true, catchingUp: true, waitingReason: CATCHING_UP };
      }
      if (result === 'ambiguous') {
        return waiting('Multiple connections match this pane');
      }
      if (result === 'unpaired') unpaired = true;
      else if (result === 'unavailable') unavailable = true;
      else if (result) {
        matches.push(result);
        if (previous && file === known && result.tree === previous.tree && result.ledger === previous.ledger &&
          this.otherLogsRevision !== null && this.otherLogsRevision === otherRevision(file) &&
          !needsInProcessTuiRecheck(paths)) break;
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
          : unavailable ? 'Connection logs unavailable'
          : !starts.has(tui) ? WAITING_FOR_TUI_BIRTH
          : 'Waiting for confirmed connection ownership';
        return waiting(waitingReason, unavailable);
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

  // Keep scans that crossed a page budget until discovery completes. An
  // earlier schema can otherwise evict the writer from the four-entry cache
  // on every pass. refreshDaemonLedger still validates identity and history.
  private continueScan(ledger: DatabaseLedger): 'catching-up' {
    this.pagedLedgers.set(`${ledger.dbPath}\n${ledger.daemonPid}`, ledger);
    return 'catching-up';
  }

  private pendingScan(dbPath: string, pid: string, birth: number | undefined): DatabaseLedger | undefined {
    const ledger = this.pagedLedgers.get(`${dbPath}\n${pid}`);
    return ledger?.ownerStartedAt === birth ? ledger : undefined;
  }

  private async findDaemonConnection(
    tree: ProcessTreeSnapshot, tuiPid: string, inProcess: ReadonlySet<string>, dbPath: string, now: number,
    starts: ReadonlyMap<string, number>
  ): Promise<DaemonLink | 'ambiguous' | 'unpaired' | 'unavailable' | 'catching-up'> {
    const clients: DaemonClient[] = tree.tuiPids
      .filter((pid) => !inProcess.has(pid))
      .map((pid) => ({ pid, startMs: starts.get(pid) ?? Number.NaN, resumeId: tree.resumeIds?.get(pid) }));
    const frames = new Map<string, NonNullable<DaemonClient['resumeFrame']>>();
    const fileConnects = await readTuiConnectTimes(clients, frames);
    for (const client of clients) if (client.resumeId === null) client.resumeFrame = frames.get(client.pid);
    let match: DaemonLink | null = null;
    let incomplete = false;
    for (const daemonPid of tree.daemonPids) {
      const daemonStartedAtMs = starts.get(daemonPid);
      const sinceMs = daemonStartedAtMs ?? now - DEFAULT_LOOKBACK_DAYS * THREAD_CANDIDATE_WINDOW_MS;
      const ledger = await refreshDaemonLedger(dbPath, daemonPid, sinceMs, now, 'daemon',
        this.pendingScan(dbPath, daemonPid, daemonStartedAtMs) ?? this.daemonLink?.ledger, clients, daemonStartedAtMs);
      if (!ledger) {
        incomplete = true;
        continue;
      }
      if (ledger.catchingUp) return this.continueScan(ledger);
      // ps is machine-wide. A daemon in another home has no request spans here.
      if (!ledger.processUuid) continue;
      // A surviving TUI's startup belongs to the previous daemon. It
      // cannot authorize a new connection with a reused connection ID.
      for (const [pid, at] of fileConnects) {
        if (at >= sinceMs) ledger.recordConnect(pid, at);
      }
      const tuiStartedAt = starts.get(tuiPid);
      const previous = this.daemonLink?.ledger === ledger && this.daemonLink.tuiPid === tuiPid &&
        this.daemonLink.tuiStartedAt === tuiStartedAt &&
        this.daemonLink.processUuid === ledger.processUuid ? this.daemonLink : null;
      let fixed: Map<string, number> | undefined;
      if (previous && !previous.inferred && ledger.connections.get(previous.connectionId)?.owner) {
        fixed = new Map([[tuiPid, previous.connectionId]]);
      } else if (daemonStartedAtMs !== undefined) {
        const history = await readReconnectHistory(ledger, clients, now, fileConnects);
        if (history === 'catching-up') return this.continueScan(ledger);
        if (history) {
          fixed = await mapReconnectedClients(clients, ledger.connections, [...history.previous.values()], daemonStartedAtMs,
            events => this.selectConnectionEvent(events), history.transcripts);
        }
      }
      // Connection messages from a TUI that hosts its own app-server are
      // in this same database, but can never own a managed daemon's span.
      const connects = inProcess.size
        ? new Map([...ledger.connectedAtMs].filter(([pid]) => !inProcess.has(pid))) : ledger.connectedAtMs;
      const inferred = new Set<string>();
      const pairs = mapConnectionsToClients(clients, ledger.connections, connects, now, fixed, { daemonStartedAtMs, inferred });
      ledger.pairOwners(clients, pairs, inferred);
      const connectionId = pairs.get(tuiPid);
      if (connectionId === undefined) continue;
      if (match) return 'ambiguous';
      match = {
        tuiPid, tuiStartedAt, connectionId, inferred: inferred.has(tuiPid),
        evidence: inferred.has(tuiPid) ? (tuiStartedAt === undefined ? 'unverified-start' : 'startup-timing')
          : isRecoveredOwner(ledger.connections.get(connectionId)!, daemonStartedAtMs, connects) ? 'reconnect' : 'connect-line',
        threadId: previous?.connectionId === connectionId ? previous.threadId : null,
        sinceMs, processUuid: ledger.processUuid, ledger, tree, ownershipRevision: ledger.revision,
        retainedConnections: new Set(pairs.values()),
      };
    }
    return incomplete ? 'unavailable' : match ?? 'unpaired';
  }

  private async findInProcessConnection(
    tree: ProcessTreeSnapshot, tuiPid: string, dbPath: string, now: number, tuiStartedAt: number | undefined
  ): Promise<DaemonLink | 'ambiguous' | 'unavailable' | 'catching-up' | null> {
    const previous = this.daemonLink?.tuiPid === tuiPid && this.daemonLink.ledger.daemonPid === tuiPid &&
      this.daemonLink.tuiStartedAt === tuiStartedAt && this.daemonLink.ledger.dbPath === dbPath ? this.daemonLink : null;
    const sinceMs = tuiStartedAt ?? ((this.targetStartTime?.getTime() ?? now - THREAD_CANDIDATE_WINDOW_MS) - START_SLACK_MS);
    const scope = `in-process-${tuiPid}`;
    const ledger = await refreshDaemonLedger(dbPath, tuiPid, sinceMs, now, scope,
      this.pendingScan(dbPath, tuiPid, tuiStartedAt) ?? previous?.ledger, undefined, tuiStartedAt);
    if (!ledger) return previous ? 'unavailable' : null;
    if (ledger.catchingUp) return this.continueScan(ledger);
    // The native TUI has one in-process client. Ambiguity cannot authorize a
    // clear: keep the existing binding until ownership can be proved.
    const connections = [...ledger.connections].filter(([, connection]) => connection.client === 'codex-tui');
    if (connections.length !== 1) return connections.length > 1 ? 'ambiguous' : null;
    const connectionId = connections[0][0];
    const threadId = previous?.ledger === ledger && previous.processUuid === ledger.processUuid ? previous.threadId : null;
    return { tuiPid, tuiStartedAt, connectionId, threadId, sinceMs, processUuid: ledger.processUuid,
      ...(tuiStartedAt === undefined ? { inferred: true, evidence: 'unverified-start' as const } : {}),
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
      this.publishSessionChange();
    }
    return null;
  }

  // A /side fork can be the last request on both live and retired connections.
  // Only a persisted fork can replace the main task. An empty /new is a real
  // selection and must stop the walk even before its ID arrives.
  private async selectConnectionEvent(events: readonly ThreadEvent[]): Promise<ThreadEvent | undefined> {
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i];
      if (!event.threadId) return event;
      const [candidate] = await this.annotateCandidates([
        { threadId: event.threadId, lastTs: event.atMs },
      ]);
      if (candidate.isSubagent ||
        ((event.method === 'thread/fork' || event.forked) && candidate.rank < THREAD_RANK_ROLLOUT)) {
        continue;
      }
      return event;
    }
  }

  private async connectionBinding(link: DaemonLink): Promise<PaneThreadBinding> {
    const ledger = link.ledger;
    // Take the cursor with this connection's evidence, before any async
    // metadata lookup. Another reader may advance the shared ledger meanwhile.
    const rowId = ledger.lastRowId;
    const events = ledger.connections.get(link.connectionId)?.events ?? [];
    const turnsAtRead = [...ledger.turns];
    const selection = await this.selectConnectionEvent(events);

    // A cold HUD may see an old empty thread/start after Codex pruned the
    // later resume/turn request. A newer user turn in a persisted root of
    // this in-process TUI can recover that selection. Compare creation time
    // so delayed old-turn output cannot undo /clear.
    if (ledger.scope !== 'daemon') {
      const selectedAt = selection?.atMs ?? 0;
      const turns = turnsAtRead.filter(([id, at]) => at > selectedAt && !isTemporaryThread(link, id))
        .sort((a, b) => b[1] - a[1]);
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
    if (threadId && (isTemporaryThread(link, threadId) || this.threadFactsCache.get(threadId)?.isSubagent)) threadId = null;
    if (threadId && threadWasUnloaded(ledger, threadId)) {
      link.threadId = null;
      link.selection = { rowId, threadId: null };
      return { threadId: null, keepCurrent: false, daemonClient: true, waitingReason: 'Waiting for a loaded session on this connection' };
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
    let version: string | null | undefined;

    for (const candidate of candidates) {
      const cached = this.threadFactsCache.get(candidate.threadId);
      if (!cached) {
        needsFetch.push(candidate.threadId);
        continue;
      }
      const isFinal = cached.rolloutPath || cached.isSubagent;
      if (now - cached.fetchedAt > (isFinal ? THREAD_FACTS_TTL_MS : THREAD_FACTS_NEGATIVE_TTL_MS)) {
        // The facts TTL and the worker retirement delay are both 30 s.
        // A periodic lookup of an unchanged row would recreate the worker
        // every cycle, even before the ten-minute deep-idle threshold.
        if (cached.rank === THREAD_RANK_CONFIRMED && cached.stateVersion && cached.rolloutPath && fs.existsSync(cached.rolloutPath)) {
          if (version === undefined) version = databaseRevisions(databaseCandidates('state'));
          if (version === cached.stateVersion) continue;
        }
        needsFetch.push(candidate.threadId);
      }
    }

    if (needsFetch.length > 0) {
      const stateDbs = databaseCandidates('state');
      const revision = databaseRevisions(stateDbs);
      const { facts: fetched, complete } = await queryThreadFactsFromState(needsFetch, stateDbs);
      const stateVersion = complete && revision && revision === databaseRevisions(stateDbs) ? revision : undefined;
      for (const threadId of needsFetch) {
        // Preserve known facts on transient SQL failure. A new thread can
        // still have a typed child source before its state or edge is visible.
        const prior = this.threadFactsCache.get(threadId);
        if (!complete && prior && (!fetched.has(threadId) || prior.isSubagent)) continue;
        const facts = fetched.get(threadId) ?? {
          rank: THREAD_RANK_LOG_ONLY, isSubagent: false, rolloutPath: null, fetchedAt: now,
        };
        // A lookup for a different thread cannot renew this binding's proof.
        facts.stateVersion = stateVersion;
        if (facts.rolloutPath) {
          const metadata = peekRolloutMetadata(facts.rolloutPath);
          if (metadata?.sessionId === threadId && isSubagentSessionSource(metadata.source)) facts.isSubagent = true;
        } else if (!facts.isSubagent) {
          const rollout = findRecentRolloutBySessionId(threadId, 2);
          if (rollout) {
            facts.rank = Math.max(facts.rank, THREAD_RANK_ROLLOUT);
            facts.isSubagent = isSubagentSessionSource(rollout.source);
            facts.rolloutPath = rollout.path;
          }
        }
        this.threadFactsCache.set(threadId, facts);
      }
    }

    // A long-lived pane can resume many different threads. Retain the
    // current candidates and binding, then discard old facts in FIFO order.
    if (this.threadFactsCache.size > 128) {
      const active = new Set(candidates.map(candidate => candidate.threadId));
      for (const id of this.threadFactsCache.keys()) {
        if (!active.has(id) && id !== this.currentThreadId) this.threadFactsCache.delete(id);
        if (this.threadFactsCache.size <= 128) break;
      }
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

  /** Record only published selections. A log-only thread gaining a rollout
   * changes the parser's input, but is still the same thread. Never expose
   * a raw fresh-session key, file path or unvalidated ID to the inspector. */
  private publishSessionChange(): void {
    const key = this.currentSession?.sessionId ?? this.freshSessionKey;
    if (key !== this.publishedBinding) {
      const { sessionId, source, evidence, waitingReason } = this.getDiagnostics();
      const from = this.bindingHistory[0]?.to ?? 'unbound';
      const to = sessionId?.length === 36 && isThreadId(sessionId) ? sessionId.slice(-8) : source;
      const reason = waitingReason ?? evidence ?? source;
      this.bindingHistory = [{ at: Date.now(), from, to, reason }, ...this.bindingHistory.slice(0, 3)];
      this.publishedBinding = key;
    }
    this.onSessionChange?.(this.currentSession);
  }

  getDiagnostics() {
    const sessionId = this.currentSession?.sessionId ?? null;
    const selected = this.daemonLink?.selection;
    const link = selected && selected.threadId === sessionId && (sessionId || (selected.freshKey &&
      selected.freshKey === this.freshSessionKey)) ? this.daemonLink : null;
    const snapshot = !this.boundViaProcess && sessionId && this.acceptedSnapshotThreadId === sessionId;
    const reliability: 'verified' | 'inferred' | 'pending' =
      this.catchingUp || this.lastCheckError || (!sessionId && !this.freshSessionKey) ? 'pending'
        : (link && !link.inferred) || (snapshot && this.acceptedScopedSnapshot) ? 'verified' : 'inferred';
    return {
      sessionId, paneId: this.currentPaneId, reliability, history: this.bindingHistory,
      awaitingSessionId: this.isAwaitingSessionId(),
      waitingReason: this.catchingUp ? CATCHING_UP : sessionId || this.freshSessionKey ? undefined : this.bindingWaitReason,
      source: this.freshSessionKey ? 'session-ready' : !sessionId ? 'unbound' : link
        ? (link.ledger.scope === 'daemon' ? 'daemon-connection' : 'in-process-connection') :
        this.boundViaProcess ? 'process' : snapshot ? 'pane-snapshot' : 'cwd-fallback',
      evidence: link?.evidence, daemonConnectionId: link?.connectionId, daemonProcessUuid: link?.processUuid,
      daemonStartedAt: link?.ledger.ownerStartedAt, tuiStartedAt: link?.tuiStartedAt,
      tuiPid: link ? Number(link.tuiPid) : undefined,
      daemonLogPath: link?.ledger.realPath, daemonLogRowId: link?.selection?.rowId,
      lastCheckAt: this.lastCheckAt || null,
      lastResolveAt: this.lastFullResolveAt || null, error: this.lastCheckError,
    };
  }

  getCurrentSession(): SessionFile | null {
    return this.currentSession;
  }

  private resolveNextSession(
    next: SessionFile | null,
    currentExists: boolean
  ): SessionFile | null {
    if (next) {
      if (!this.currentSession || this.currentSession.path !== next.path || this.currentSession.sessionId !== next.sessionId) {
        this.currentSession = next;
        this.publishSessionChange();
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
      this.publishSessionChange();
    }

    return null;
  }

  private findFallbackSession(): SessionFile | null {
    const active = findActiveRollouts(60, this.targetCwd || undefined, DEFAULT_LOOKBACK_DAYS);
    if (active.length > 0) {
      return active[0] ?? null;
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
