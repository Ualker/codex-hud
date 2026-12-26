/** Native SQLite is synchronous: keep statements and read-only handles off the UI thread. */
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import { parentPort } from 'node:worker_threads';
import { statementStats, runSqliteStatement, sqliteErrorCode, SQLITE_BUSY_TIMEOUT_MS } from '../utils/sqlite-probe.js';

interface Database {
  exec(sql: string): void;
  prepare(sql: string): { all(): Record<string, unknown>[] };
  close(): void;
}
let sqlite: { DatabaseSync: new (path: string, options: { readOnly: boolean }) => Database } | null = null;
const emitWarning = process.emitWarning;
try {
  process.emitWarning = (() => {}) as typeof process.emitWarning;
  sqlite = createRequire(import.meta.url)('node:sqlite');
} catch { /* Node 20 uses the async CLI fallback in the parent. */ }
finally { process.emitWarning = emitWarning; }

// A writer can replace the WAL and its shared-memory index while a reader
// still holds the old files open. Ordinary writes keep these identities.
function databaseIdentity(file: string): string {
  return ['', '-wal', '-shm'].map(suffix => {
    const stat = fs.statSync(file + suffix, { bigint: true, throwIfNoEntry: false });
    return stat ? `${stat.dev}:${stat.ino}` : '-';
  }).join('|');
}

const handles = new Map<string, { db: Database; identity: string; initialized: boolean }>();
let deepIdle = false;
const IDLE_CACHE_KIB = 256;
function close(file: string): void {
  try { handles.get(file)?.db.close(); } catch { /* Broken handle. */ }
  handles.delete(file);
}
function database(file: string) {
  const identity = databaseIdentity(file);
  const cached = handles.get(file);
  if (cached && cached.identity === identity) return cached;
  close(file);
  if (handles.size >= 4) close(handles.keys().next().value!);
  const db = new sqlite!.DatabaseSync(file, { readOnly: true });
  const handle = { db, identity, initialized: false };
  handles.set(file, handle); // close(file) also owns failed initialization.
  return handle;
}

parentPort!.on('message', (message: { type?: string; idle?: boolean; id: number; file: string; statements: string[] }) => {
  if (message.type === 'idle') {
    if (deepIdle !== message.idle) {
      deepIdle = message.idle === true;
      // The worker processes messages serially. Release the old page caches
      // now. On wake the next read inherits the platform's original defaults.
      for (const file of handles.keys()) close(file);
    }
    return;
  }
  if (message.type === 'resources') {
    const memory = process.memoryUsage();
    // Older supported Node versions cannot separate thread CPU from process CPU.
    const current = process as NodeJS.Process & { threadCpuUsage?: () => NodeJS.CpuUsage };
    let cpuMs: number | undefined;
    try {
      const cpu = current.threadCpuUsage?.();
      if (cpu) cpuMs = (cpu.user + cpu.system) / 1000;
    } catch { /* No thread accounting on this platform. */ }
    parentPort!.postMessage({ type: 'resources', resources: {
      cpuMs,
      sampledAt: Date.now(), heapUsedMiB: memory.heapUsed / 1048576,
      heapTotalMiB: memory.heapTotal / 1048576, externalMiB: memory.external / 1048576,
      arrayBuffersMiB: memory.arrayBuffers / 1048576, handles: handles.size,
      idleCacheKiB: deepIdle ? IDLE_CACHE_KIB : undefined,
    } });
    return;
  }
  const { id, file, statements } = message;
  const before = statementStats();
  let value: string | null = null;
  let stage = 'open';
  let failure;
  try {
    if (sqlite) {
      const handle = database(file);
      const { db } = handle;
      if (!handle.initialized) {
        stage = 'init';
        db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
        // A negative cache_size is a per-connection KiB target.
        if (deepIdle) db.exec(`PRAGMA cache_size = -${IDLE_CACHE_KIB}`);
        handle.initialized = true;
      }
      stage = 'statement';
      const lines: string[] = [];
      for (const sql of statements) {
        for (const row of runSqliteStatement(db, sql)) {
          lines.push(Object.values(row).map(value => value == null ? '' : String(value)).join('\x1f'));
        }
      }
      value = lines.join('\n');
    }
  } catch (error) {
    failure = { stage, code: sqliteErrorCode(error) };
    close(file);
  }
  const after = statementStats();
  parentPort!.postMessage({ id, value, failure, supported: sqlite !== null, diagnostics: {
    ...after,
    slowQueries: Object.fromEntries(Object.entries(after.slowQueries)
      .map(([key, count]) => [key, count - (before.slowQueries[key] ?? 0)])),
    statements: after.statements - before.statements,
    failures: after.failures - before.failures,
    overBudget: after.overBudget - before.overBudget,
  } });
});
