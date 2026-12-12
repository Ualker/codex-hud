import { createHash } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { claimSharedRefresh, readSharedSnapshot, writeSharedSnapshot } from '../utils/shared-snapshot.js';
import { querySqlite, readSqliteRevision } from './sqlite.js';

// A TUI hosting its own app-server must never take a managed daemon's
// connection. Only the server emits these spans/targets, even after Codex
// prunes the original thread/start. Client-side thread mentions do not count.
const SERVER_EVIDENCE = `(feedback_log_body LIKE 'app_server.request{%app_server.connection_id=%' OR ` +
  `target IN ('codex_app_server::message_processor', 'codex_app_server::outgoing_message'))`;

function logProcessWhere(pid: string, startedAt: number | undefined): string {
  if (!/^\d+$/.test(pid)) throw new Error('Invalid log process PID');
  return `process_uuid >= 'pid:${pid}:' AND process_uuid < 'pid:${pid};'` +
    (startedAt === undefined ? '' : ` AND ts >= ${Math.floor(startedAt / 1000)}`);
}

export async function hasThreadlessLog(
  dbPath: string, pid: string, startedAt: number | undefined, kind: 'server' | 'connect'
): Promise<boolean | null> {
  const evidence = kind === 'server' ? SERVER_EVIDENCE : "feedback_log_body LIKE 'connected app-server%'";
  const where = `${logProcessWhere(pid, startedAt)} AND thread_id IS NULL AND ${evidence}`;
  // Otherwise SQLite walks idx_logs_thread_id over every thread-less row
  // (7-20ms on Train2); the partial per-process index takes 0.04-2ms.
  const output = await querySqlite(dbPath, [
    `SELECT 1 FROM logs INDEXED BY idx_logs_process_uuid_threadless_ts WHERE ${where} LIMIT 1`,
  ], 'metadata') ?? await querySqlite(dbPath, [`SELECT 1 FROM logs WHERE ${where} LIMIT 1`], 'metadata');
  return output === null ? null : output === '1';
}

const RECENT_IDS = 2048;
const SHARED_MS = 30_000;
const WAIT_MS = 2_000;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

type Reason = 'cold' | 'replacement' | 'rewind' | 'anchorChanged' | 'newPid' | 'newGeneration'
  | 'unknownBirth' | 'expandedWindow' | 'unstableRevision' | 'sameWatermark';
const reasons: Partial<Record<Reason, number>> = {};
const diagnostics = { scans: 0, recent: 0, sharedHits: 0, waits: 0, deltas: 0,
  lastMs: 0, maxMs: 0, lastReason: '' };

export function getInProcessTuiDiagnostics() {
  return { ...diagnostics, reasons: { ...reasons } };
}

interface Tail { id: number; anchor: string }
interface Scan extends Tail {
  identity: string;
  version: string | null;
  since: number;
  processes: Map<string, { start: number | undefined; inProcess: boolean }>;
}

const scans = new Map<string, Scan>();

export function invalidateInProcessTuis(dbPath: string): void {
  scans.delete(dbPath);
}

// Check the old tail and the current maximum in one SQLite snapshot. A
// restore can reuse both the inode and row numbers. Neither probe needs log
// text, and the process UUID stays in memory.
async function readTail(dbPath: string, previous?: Scan): Promise<(Tail & { continuous: boolean }) | null> {
  const output = await querySqlite(dbPath, [
    `SELECT id, ts, ts_nanos, hex(process_uuid) FROM logs
     WHERE id IN (${previous?.id ?? 0}, (SELECT MAX(id) FROM logs)) ORDER BY id`,
  ]);
  if (output === null) return null;
  if (output === '') return { id: 0, anchor: '', continuous: previous?.id === 0 };
  const rows = output.split('\n');
  const anchor = rows.at(-1)!;
  const id = Number(anchor.split('\x1f')[0]);
  if (!Number.isSafeInteger(id) || id < 0) return null;
  const continuous = !!previous && (previous.id === 0 || rows.includes(previous.anchor));
  return { id, anchor, continuous };
}

/**
 * Threadless rows have a process index. Threaded rows only have a time
 * index, so searching for absent evidence used to reread a whole day per
 * resolve. Codex appends by id and prunes older rows: after a successful
 * search, only new rows of either kind can change a negative result.
 */
export async function findInProcessTuis(
  pids: readonly string[], dbPath: string, starts: ReadonlyMap<string, number>, sinceMs: number
): Promise<Set<string> | null> {
  const before = revision(dbPath);
  if (!before) return null;
  const prior = scans.get(dbPath);
  const sameFile = prior?.identity === before.identity ? prior : undefined;
  const unchanged = sameFile && before.version !== null && sameFile.version === before.version;
  const tail = unchanged ? { ...sameFile, continuous: true } : await readTail(dbPath, sameFile);
  if (!tail) return null;

  const since = Math.floor(sinceMs / 1000);
  const previous = tail.continuous ? sameFile : undefined;
  // With a new revision but no new id, an in-place update may have
  // supplied the missing evidence. A clock rollback can widen the window.
  const covered = previous && since >= previous.since;
  const cursor = covered && before.version !== null && tail.id > previous.id ? previous.id : undefined;
  const confirmed = new Set<string>();
  const pending: string[] = [], history: string[] = [];
  for (const pid of pids) {
    const known = previous?.processes.get(pid);
    if (known && starts.get(pid) === known.start) {
      // A live process keeps its mode even after its evidence is pruned.
      if (known.inProcess) { confirmed.add(pid); continue; }
      if (unchanged && covered) continue;
      if (cursor !== undefined) { pending.push(pid); continue; }
    }
    const found = await hasThreadlessLog(dbPath, pid, starts.get(pid), 'server');
    if (found === null) return null;
    if (found) confirmed.add(pid);
    else history.push(pid);
  }

  const context = { dbPath, starts, since, tail, revision: before };
  if (pending.length && cursor !== undefined) {
    diagnostics.deltas++;
    const hits = await search(context, pending, 'delta', cursor, tail.id);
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
  const processes: Scan['processes'] = new Map();
  for (const pid of pids) {
    const start = starts.get(pid);
    const inProcess = confirmed.has(pid);
    // Without an OS birth, a miss covers every incarnation of the PID in
    // this window. A hit cannot prove the identity of a future process.
    if (start !== undefined || !inProcess) processes.set(pid, { start, inProcess });
  }
  if (scans.get(dbPath) === prior) {
    if (!prior && scans.size >= 4) scans.delete(scans.keys().next().value!);
    scans.set(dbPath, {
      identity: before.identity, version: before.version === after.version ? after.version : null,
      id: tail.id, anchor: tail.anchor, since, processes,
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
  tail: Tail & { continuous: boolean };
  revision: { identity: string; version: string | null };
}

function historyReason(ctx: Lookup, prior: Scan | undefined, missing: string[]): Reason {
  if (!prior) return 'cold';
  if (ctx.revision.identity !== prior.identity) return 'replacement';
  if (ctx.tail.id < prior.id) return 'rewind';
  if (!ctx.tail.continuous) return 'anchorChanged';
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
  ctx: Lookup, pids: string[], kind: 'recent' | 'history' | 'delta', lower: number, upper: number
): Promise<string[] | null> {
  const filter = pids.map(pid => `(${logProcessWhere(pid, ctx.starts.get(pid))})`).join(' OR ');
  const range = kind === 'delta'
    ? `(thread_id IS NULL OR ts >= ${ctx.since})`
    : `thread_id IS NOT NULL AND ts >= ${historySince(ctx, pids)}`;
  const marker = kind === 'recent' ? '/* processRecent */ ' : '';
  const sql = (index: string) => `SELECT ${marker}DISTINCT substr(process_uuid, 5, instr(substr(process_uuid, 5), ':') - 1)
    FROM logs ${index} WHERE id > ${lower} AND id <= ${upper} AND ${range} AND (${filter}) AND ${SERVER_EVIDENCE}`;
  const cold = kind === 'history';
  // The historical answer has its own generation-checked snapshot below.
  let output = await querySqlite(ctx.dbPath, [sql(cold ? 'INDEXED BY idx_logs_ts' : 'NOT INDEXED')], cold ? 'local' : 'metadata');
  if (output === null && cold) output = await querySqlite(ctx.dbPath, [sql('')]);
  return output === null ? null : output.split('\n').filter(pid => pids.includes(pid));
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
    digest(JSON.stringify([scope, version, ctx.tail.id, ctx.tail.anchor, since, hits]));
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
