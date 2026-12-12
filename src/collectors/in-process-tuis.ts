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
  const before = readSqliteRevision(dbPath);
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

  for (const [group, afterId] of [[history, undefined], [pending, cursor]] as const) {
    if (!group.length || !tail.id) continue;
    const cold = afterId === undefined;
    const processFilter = group.map(pid => `(${logProcessWhere(pid, starts.get(pid))})`).join(' OR ');
    const oldest = Math.min(...group.map(pid => Math.floor((starts.get(pid) ?? 0) / 1000)));
    const range = cold
      ? `ts >= ${Math.max(since, oldest)} AND thread_id IS NOT NULL`
      : `id > ${afterId} AND (thread_id IS NULL OR ts >= ${since})`;
    const where = `${range} AND id <= ${tail.id} AND (${processFilter}) AND ${SERVER_EVIDENCE}`;
    const sql = (index: string) => `SELECT DISTINCT substr(process_uuid, 5, instr(substr(process_uuid, 5), ':') - 1)
      FROM logs ${index} WHERE ${where}`;
    let output = await querySqlite(dbPath, [sql(cold ? 'INDEXED BY idx_logs_ts' : 'NOT INDEXED')], 'metadata');
    if (output === null && cold) output = await querySqlite(dbPath, [sql('')], 'metadata');
    if (output === null) return null;
    for (const pid of output.split('\n')) if (group.includes(pid)) confirmed.add(pid);
  }

  const after = readSqliteRevision(dbPath);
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
