import { createHash } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { claimSharedRefresh, readSharedSnapshot, writeSharedSnapshot } from '../utils/shared-snapshot.js';
import { querySqlite, readSqliteRevision } from './sqlite.js';
import { ledgerEvidence } from './ledger-tail.js';

// A TUI hosting its own app-server must never take a managed daemon's
// connection. Only the server emits these spans/targets, even after Codex
// prunes the original thread/start. Client-side thread mentions do not count.
const SERVER_EVIDENCE = `(feedback_log_body LIKE 'app_server.request{%app_server.connection_id=%' OR ` +
  `target IN ('codex_app_server::message_processor', 'codex_app_server::outgoing_message'))`;
const CONNECT_EVIDENCE = "feedback_log_body LIKE 'connected app-server%'";

function logProcessWhere(pid: string, startedAt: number | undefined): string {
  if (!/^\d+$/.test(pid)) throw new Error('Invalid log process PID');
  return `process_uuid >= 'pid:${pid}:' AND process_uuid < 'pid:${pid};'` +
    (startedAt === undefined ? '' : ` AND ts >= ${Math.floor(startedAt / 1000)}`);
}

export async function findThreadlessLogs(
  dbPath: string, pids: readonly string[], starts: ReadonlyMap<string, number>, kind: 'server' | 'connect'
): Promise<Set<string> | null> {
  const evidence = kind === 'server' ? SERVER_EVIDENCE : CONNECT_EVIDENCE;
  const hits = new Set<string>();
  // Keep the partial-index seek and early exit for each process, with a
  // single worker round trip per batch. Bound CLI argv and UNION size too.
  for (let i = 0; i < pids.length; i += 64) {
    const batch = pids.slice(i, i + 64);
    const sql = (index: string) => batch.map(pid => {
      const where = logProcessWhere(pid, starts.get(pid));
      return `SELECT '${pid}' WHERE EXISTS (SELECT 1 FROM logs ${index} WHERE ${where} AND thread_id IS NULL AND ${evidence})`;
    }).join(' UNION ALL ');
    const output = await querySqlite(dbPath, [sql('INDEXED BY idx_logs_process_uuid_threadless_ts')], 'metadata')
      ?? await querySqlite(dbPath, [sql('')], 'metadata');
    if (output === null) return null;
    if (output) for (const pid of output.split('\n')) hits.add(pid);
  }
  return hits;
}

/** Without a birth time, a prior in-process server can have the same PID as
 * today's managed client. Check their process UUIDs across all live schemas
 * before choosing a mode. A native TUI can emit both kinds of evidence. */
export async function hasConflictingTuiProcesses(
  files: readonly string[], pid: string, sinceMs: number
): Promise<boolean | null> {
  let processUuid: string | undefined;
  for (const file of files) {
    const rows = await querySqlite(file, [`SELECT DISTINCT hex(process_uuid) FROM logs
      WHERE ${logProcessWhere(pid, sinceMs)} AND (${SERVER_EVIDENCE} OR ${CONNECT_EVIDENCE}) LIMIT 2`]);
    if (rows === null) return null;
    if (!rows) continue;
    if (rows.includes('\n') || (processUuid && processUuid !== rows)) return true;
    processUuid = rows;
  }
  return false;
}

const RECENT_IDS = 2048;
const SAMPLE_OFFSETS = [0, 16, 256, RECENT_IDS, 16_384];
const RECHECK_MS = 60_000;
const SHARED_MS = 30_000;
const WAIT_MS = 2_000;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

type Interruption = 'rewind' | 'anchorChanged' | 'anchorMissing';
type Reason = Interruption | 'cold' | 'replacement' | 'negativeRecheck' | 'newPid' | 'newGeneration'
  | 'unknownBirth' | 'expandedWindow' | 'unstableRevision' | 'sameWatermark';
const reasons: Partial<Record<Reason, number>> = {};
const diagnostics = { scans: 0, recent: 0, sharedHits: 0, waits: 0, deltas: 0,
  pruneRecoveries: 0, anchorMissing: 0, anchorChanged: 0, rewind: 0, rechecks: 0,
  lastMs: 0, maxMs: 0, lastReason: '' };

export function getInProcessTuiDiagnostics() {
  return { ...diagnostics, reasons: { ...reasons } };
}

interface Anchor { identity: string; selection: string }
interface Tail { id: number; anchors: Map<number, Anchor> }
interface TailCheck extends Tail { interruption?: Interruption; resumeFrom?: number }
export interface LogHistory {
  generation: number;
  watermark: number;
  fingerprints: Record<string, string>;
}
interface Scan extends Tail {
  identity: string;
  history: LogHistory;
  version: string | null;
  since: number;
  processes: Map<string, { start: number | undefined; inProcess: boolean; uncheckedSince?: number }>;
}

const scans = new Map<string, Scan>();
let nextGeneration = 0;

/** Reuse the bounded primary-key checks for the connection ledger too. */
export function logHistory(dbPath: string, identity: string): LogHistory | undefined {
  const scan = scans.get(dbPath);
  return scan?.identity === identity ? scan.history : undefined;
}

export function invalidateInProcessTuis(dbPath: string): void {
  scans.delete(dbPath);
}

function overdue(since: number | undefined, now: number): boolean {
  return since !== undefined && (now < since || now - since >= RECHECK_MS);
}

/** Include overdue negative evidence in the caller's normal poll, even in deep idle. */
export function needsInProcessTuiRecheck(dbPaths: readonly string[], now = Date.now()): boolean {
  for (const path of dbPaths) {
    const scan = scans.get(path);
    if (!scan) continue;
    for (const { uncheckedSince } of scan.processes.values()) {
      if (overdue(uncheckedSince, now)) return true;
    }
  }
  return false;
}

// One snapshot and a bounded number of primary-key seeks, even when the
// retained log is sparse. Read the previous points as well as the new ones.
const tip = '(SELECT MAX(id) FROM logs)';
const sample = ['(SELECT MIN(id) FROM logs)', ...SAMPLE_OFFSETS.map(offset =>
  offset ? `(SELECT MAX(id) FROM logs WHERE id <= ${tip} - ${offset})` : tip)];

async function readTail(dbPath: string, previous?: Scan): Promise<TailCheck | null> {
  const ids = [...sample, ...(previous?.anchors.keys() ?? [])].join(',');
  const output = await querySqlite(dbPath, [
    `SELECT id, ts, ts_nanos, hex(process_uuid), hex(thread_id), thread_id IS NULL,
       CASE WHEN ${ledgerEvidence} THEN hex(target) || ':' || hex(substr(feedback_log_body, 1, 1500)) ELSE '' END
     FROM logs WHERE id IN (${ids}) ORDER BY id DESC`,
  ]);
  if (output === null) return null;
  const rows = new Map<number, Anchor>();
  for (const row of output ? output.split('\n') : []) {
    const id = Number(row.split('\x1f', 1)[0]);
    if (!Number.isSafeInteger(id) || id < 0) return null;
    // Corrections can replace a preview with a successful resume without
    // changing the PID, timestamp or thread. Retain only bounded digests.
    const end = row.lastIndexOf('\x1f');
    rows.set(id, { identity: digest(row.slice(0, end)), selection: digest(row.slice(end + 1)) });
  }
  const keys = [...rows.keys()];
  const id = keys[0] ?? 0;
  const anchors = new Map<number, Anchor>();
  // Keep only the current points. Old survivors must not accumulate.
  const current = SAMPLE_OFFSETS.map(offset => keys.find(key => key <= id - offset));
  for (const key of [...current, keys.at(-1)]) {
    if (key !== undefined) anchors.set(key, rows.get(key)!);
  }
  const tail = { id, anchors };
  if (!previous?.id) return tail;
  if (id < previous.id) return { ...tail, interruption: 'rewind' };
  const survivors: number[] = [];
  for (const [key, row] of previous.anchors) {
    const current = rows.get(key);
    if (!current) continue;
    if (current.identity !== row.identity || current.selection !== row.selection) {
      return { ...tail, interruption: 'anchorChanged' };
    }
    survivors.push(key);
  }
  if (rows.has(previous.id)) return tail;
  // A pruned tip alone does not prove a reset. Require two consistent
  // points and replay the gap from a nearby survivor, never from a guess.
  const newest = Math.max(...survivors);
  if (survivors.length < 2 || newest < previous.id - RECENT_IDS) {
    return { ...tail, interruption: 'anchorMissing' };
  }
  return { ...tail, resumeFrom: newest };
}

/**
 * Threadless rows have a process index. Threaded rows only have a time
 * index, so searching for absent evidence used to reread a whole day per
 * resolve. Check new rows and sampled old IDs immediately. An UPDATE
 * bundled with an INSERT can affect any other ID, so a negative based on
 * deltas must also be rechecked, even if the database then stays quiet.
 */
export async function findInProcessTuis(
  pids: readonly string[], dbPath: string, starts: ReadonlyMap<string, number>, sinceMs: number
): Promise<Set<string> | null> {
  const before = revision(dbPath);
  if (!before) return null;
  const prior = scans.get(dbPath);
  const sameFile = prior?.identity === before.identity ? prior : undefined;
  const unchanged = sameFile && before.version !== null && sameFile.version === before.version;
  const tail: TailCheck | null = unchanged ? sameFile : await readTail(dbPath, sameFile);
  if (!tail) return null;
  if (tail.interruption) diagnostics[tail.interruption]++;
  if (tail.resumeFrom !== undefined) diagnostics.pruneRecoveries++;

  const since = Math.floor(sinceMs / 1000);
  const previous = tail.interruption ? undefined : sameFile;
  // With a new revision but no new id, an in-place update may have
  // supplied the missing evidence. A clock rollback can widen the window.
  const covered = previous && since >= previous.since;
  const cursor = covered && before.version !== null && tail.id > previous.id
    ? tail.resumeFrom ?? previous.id : undefined;
  const confirmed = new Set<string>();
  const pending: string[] = [], unresolved: string[] = [];
  const now = Date.now();
  const unchecked = new Map<string, number>();
  let recheck = false;
  for (const pid of pids) {
    const known = previous?.processes.get(pid);
    if (known && starts.get(pid) === known.start) {
      // A live process keeps its mode even after its evidence is pruned.
      if (known.inProcess) { confirmed.add(pid); continue; }
      if (covered && (unchanged || cursor !== undefined)) {
        const firstDelta = known.uncheckedSince ?? (unchanged ? undefined : now);
        if (firstDelta === undefined) continue;
        if (!overdue(firstDelta, now)) {
          unchecked.set(pid, firstDelta);
          if (!unchanged) pending.push(pid);
          continue;
        }
        recheck = true;
      }
    }
    unresolved.push(pid);
  }

  const threadless = await findThreadlessLogs(dbPath, unresolved, starts, 'server');
  if (!threadless) return null;
  for (const pid of threadless) confirmed.add(pid);
  const history = unresolved.filter(pid => !threadless.has(pid));
  if (recheck) diagnostics.rechecks++;
  const context = { dbPath, starts, since, tail, revision: before, recheck };
  if (pending.length && cursor !== undefined) {
    diagnostics.deltas++;
    const hits = await search(context, pending, 'delta', cursor, tail.id, previous?.anchors);
    if (!hits) return null;
    for (const pid of hits) confirmed.add(pid);
  }
  if (history.length && tail.id) {
    // Look for recent positive evidence by primary key before paying for
    // the time index. A recent miss is never a complete negative lookup.
    diagnostics.recent++;
    const boundary = Math.max(0, tail.id - RECENT_IDS);
    const recent = await search(context, history, 'recent', boundary, tail.id);
    if (!recent) return null;
    for (const pid of recent) confirmed.add(pid);
    const missing = history.filter(pid => !confirmed.has(pid));
    if (boundary && missing.length) {
      const reason = historyReason(context, prior, missing);
      const older = await searchHistory(context, missing, boundary, reason);
      if (!older) return null;
      for (const pid of older) confirmed.add(pid);
    }
  }

  const after = revision(dbPath);
  if (!after || after.identity !== before.identity) return null;
  const version = before.version === after.version ? after.version : null;
  const processes: Scan['processes'] = new Map();
  for (const pid of pids) {
    const start = starts.get(pid);
    const inProcess = confirmed.has(pid);
    // Without an OS birth, a miss covers every incarnation of the PID in
    // this window. A hit cannot prove the identity of a future process.
    if (start !== undefined || !inProcess) {
      // A write racing a full scan may have changed a row already read.
      const unverified = unchecked.get(pid) ?? (version === null ? now : undefined);
      processes.set(pid, { start, inProcess, uncheckedSince: inProcess ? undefined : unverified });
    }
  }
  if (scans.get(dbPath) === prior) {
    if (!prior && scans.size >= 4) scans.delete(scans.keys().next().value!);
    // Missing samples can be ordinary pruning. Reusing a surviving ID
    // with different metadata proves that an append-only cursor is stale.
    const restored = tail.interruption === 'anchorChanged' || tail.interruption === 'rewind';
    const history = unchanged ? sameFile.history : {
      generation: restored ? ++nextGeneration : sameFile?.history.generation ?? 0,
      watermark: tail.id,
      // Old ledgers can still prove row identity. A newer one additionally
      // proves the selection when the sampled row contains a request.
      fingerprints: Object.fromEntries([...tail.anchors].flatMap(([id, row]) =>
        [[id, row.identity], ['selection:' + id, row.selection]])),
    };
    scans.set(dbPath, {
      identity: before.identity, version, history,
      id: tail.id, anchors: tail.anchors, since, processes,
    });
  }
  return confirmed;
}

function revision(dbPath: string) {
  const current = readSqliteRevision(dbPath);
  if (!current) return null;
  return { identity: current.identity, version: current.walCommit ?? current.version };
}

interface Lookup {
  dbPath: string;
  starts: ReadonlyMap<string, number>;
  since: number;
  tail: TailCheck;
  revision: { identity: string; version: string | null };
  recheck: boolean;
}

function historyReason(ctx: Lookup, prior: Scan | undefined, missing: string[]): Reason {
  if (!prior) return 'cold';
  if (ctx.revision.identity !== prior.identity) return 'replacement';
  if (ctx.tail.interruption) return ctx.tail.interruption;
  if (ctx.recheck) return 'negativeRecheck';
  if (missing.some(pid => !ctx.starts.has(pid))) return 'unknownBirth';
  if (missing.some(pid => !prior.processes.has(pid))) return 'newPid';
  if (missing.some(pid => ctx.starts.get(pid) !== prior.processes.get(pid)?.start)) return 'newGeneration';
  if (ctx.since < prior.since) return 'expandedWindow';
  return ctx.revision.version && prior.version ? 'sameWatermark' : 'unstableRevision';
}

function historySince(ctx: Lookup, pids: string[]): number {
  const oldest = Math.min(...pids.map(pid => Math.floor((ctx.starts.get(pid) ?? 0) / 1000)));
  return Math.max(ctx.since, oldest);
}

async function search(
  ctx: Lookup, pids: string[], kind: 'recent' | 'history' | 'delta', lower: number, upper: number,
  oldPoints?: ReadonlyMap<number, Anchor>
): Promise<string[] | null> {
  const cold = kind === 'history';
  const marker = kind === 'recent' ? '/* processRecent */ ' : '';
  const points = oldPoints ? [...oldPoints.keys()].filter(id => id <= lower) : [];
  const ids = `(id > ${lower} AND id <= ${upper})` + (points.length ? ` OR id IN (${points.join(',')})` : '');
  const matched = new Set<string>();
  const batchSize = 64;
  for (let start = 0; start < pids.length; start += batchSize) {
    const chunk = pids.slice(start, start + batchSize);
    const filter = chunk.map(pid => `(${logProcessWhere(pid, ctx.starts.get(pid))})`).join(' OR ');
    const range = kind === 'delta'
      ? `(thread_id IS NULL OR ts >= ${ctx.since})`
      : `thread_id IS NOT NULL AND ts >= ${historySince(ctx, chunk)}`;
    const sql = (index: string) => `SELECT ${marker}DISTINCT substr(process_uuid, 5, instr(substr(process_uuid, 5), ':') - 1)
      FROM logs ${index} WHERE (${ids}) AND ${range} AND (${filter}) AND ${SERVER_EVIDENCE}`;
    // The historical answer has its own generation-checked snapshot below.
    let output = await querySqlite(ctx.dbPath, [sql(cold ? 'INDEXED BY idx_logs_ts' : 'NOT INDEXED')], cold ? 'local' : 'metadata');
    if (output === null && cold) output = await querySqlite(ctx.dbPath, [sql('')]);
    if (output === null) return null;
    for (const pid of output.split('\n')) {
      if (chunk.includes(pid)) matched.add(pid);
    }
  }
  return [...matched];
}

// The private snapshot describes only the exact sorted PID/birth set that
// needed a history lookup. No path, UUID, PID or log text goes to disk.
interface SharedHistory {
  since: number;
  hits: string;
  checksum: string;
}

async function searchHistory(ctx: Lookup, pids: string[], boundary: number, reason: Reason): Promise<string[] | null> {
  const scan = async () => {
    const started = performance.now();
    diagnostics.scans++;
    diagnostics.lastReason = reason;
    reasons[reason] = (reasons[reason] ?? 0) + 1;
    try { return await search(ctx, pids, 'history', 0, boundary); }
    finally {
      diagnostics.lastMs = Math.round(performance.now() - started);
      diagnostics.maxMs = Math.max(diagnostics.maxMs, diagnostics.lastMs);
    }
  };
  const { identity, version } = ctx.revision;
  if (!version || pids.some(pid => !Number.isFinite(ctx.starts.get(pid)))) return scan();
  pids.sort();
  const since = historySince(ctx, pids);
  const scope = digest(JSON.stringify([ctx.dbPath, identity, pids.map(pid => [pid, ctx.starts.get(pid)])]));
  const key = 'process-history-v1-' + scope.slice(0, 20);
  // Even if a peer's old tail still exists, a later commit may have
  // rewritten a historical row. Never import negatives from that commit.
  const checksum = (since: number, hits: string) =>
    digest(JSON.stringify([scope, version, ctx.tail.id, [...ctx.tail.anchors.values()], since, hits]));
  const read = () => {
    const saved = readSharedSnapshot(key, SHARED_MS, raw => {
      const row = raw as SharedHistory | null;
      if (!row || !Number.isSafeInteger(row.since) || row.since > since ||
        typeof row.hits !== 'string' || row.hits.length !== pids.length || !/^[01]+$/.test(row.hits) ||
        row.checksum !== checksum(row.since, row.hits)) return null;
      // A wider negative also covers this window. A positive might be
      // outside it, so only reuse those with the same effective cutoff.
      if (row.since < since && row.hits.includes('1')) return null;
      return row;
    });
    if (!saved || revision(ctx.dbPath)?.version !== version) return null;
    diagnostics.sharedHits++;
    return pids.filter((_, index) => saved.hits[index] === '1');
  };
  const cached = read();
  if (cached) return cached;
  const deadline = performance.now() + WAIT_MS;
  let release = claimSharedRefresh(key);
  if (release === 'busy') diagnostics.waits++;
  try {
    for (let delay = 10; release === 'busy' && performance.now() < deadline; delay = Math.min(delay * 2, 160)) {
      await pause(delay);
      if (revision(ctx.dbPath)?.version !== version) return scan();
      const result = read();
      if (result) return result;
      release = claimSharedRefresh(key);
    }
    if (release === 'busy') return scan();
    const ready = read();
    if (ready) return ready;
    const hits = await scan();
    if (hits && revision(ctx.dbPath)?.version === version) {
      const bits = pids.map(pid => hits.includes(pid) ? '1' : '0').join('');
      writeSharedSnapshot(key, {
        since, hits: bits, checksum: checksum(since, bits),
      } satisfies SharedHistory);
    }
    return hits;
  } finally {
    if (typeof release === 'function') release();
  }
}
