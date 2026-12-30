import { openInputSync, readInputSync } from '../utils/regular-file.js';
import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { recordSqliteAccess, recordSqliteReuse, sqliteErrorCode, SQLITE_BUSY_TIMEOUT_MS, statementKind } from '../utils/sqlite-probe.js';
import { startProbe } from '../utils/probe-latency.js';
import { readSharedSnapshot, writeSharedSnapshot } from '../utils/shared-snapshot.js';
import { logHudError } from '../utils/hud-log.js';

const exec = promisify(execFile);
const IS_WINDOWS = process.platform === 'win32';
const TIMEOUT_MS = 8000;
const CACHE_MS = 750;
const WORKER_IDLE_MS = 30_000;
// Quiet panes still check their own connection every two seconds. Once
// they mostly reuse a sibling's checks, release the worker between walks.
const QUIET_WORKER_MS = 8_000;
interface Reply { value: string | null; supported: boolean }
interface Pending { file: string; resolve: (reply: Reply) => void; timer: NodeJS.Timeout }
let worker: Worker | undefined;
// POSIX close() drops locks on the same inode held by any thread in
// this process. Keep header probes open while SQLite may own a WAL map.
// Allow two generations of all four databases and their two sidecars.
const MAX_HEADER_FILES = 4 * 3 * 2;
let headerFiles: Map<string, number> | undefined;
let retiringWorker: Worker | undefined;
let nativeSupported = Number(process.versions.node.split('.')[0]) >= 22;
let sequence = 0;
let deepIdle = false;
let workerStarts = 0;
let retirements = 0;
let lastRetiredQuery = -Infinity;
let frequentReads = false;
let lastRead = -Infinity;
let lastQueryAt: number | undefined;
let lastQueryKind: string | undefined;

export function isSqliteSleeping(): boolean {
  return deepIdle && nativeSupported && !worker && retirements > 0;
}

/** A busy neighbour can keep our log checks active even when our own pane
 * has been quiet for hours. Limit private page caches without delaying checks. */
export function setSqliteDeepIdle(idle: boolean): void {
  if (idle === deepIdle) return;
  deepIdle = idle;
  frequentReads = false;
  if (idle) for (const cache of caches.values()) cache.entries.clear();
  worker?.postMessage({ type: 'idle', idle });
  if (worker && !pending.size) scheduleIdleRelease();
}
const pending = new Map<number, Pending>();

interface WorkerResources {
  cpuMs?: number;
  sampledAt: number;
  heapUsedMiB: number;
  heapTotalMiB: number;
  externalMiB: number;
  arrayBuffersMiB: number;
  handles: number;
}
let workerResources: WorkerResources | undefined;
let idleTimer: NodeJS.Timeout | undefined;
let idleRetirement: Promise<unknown> | undefined;

/** Called only without outstanding queries; a later query starts a fresh worker. */
export async function releaseIdleSqliteWorker(): Promise<void> {
  if (!worker || pending.size > 0) return;
  const idleWorker = worker;
  retirements++;
  lastRetiredQuery = lastRead;
  worker = undefined;
  workerResources = undefined;
  clearTimeout(idleTimer);
  const retirement = idleWorker.terminate();
  idleRetirement = retirement;
  try { await retirement; }
  finally { if (idleRetirement === retirement) idleRetirement = undefined; }
}

function scheduleIdleRelease(): void {
  clearTimeout(idleTimer);
  const ttl = deepIdle && !frequentReads ? QUIET_WORKER_MS : WORKER_IDLE_MS;
  const remaining = Math.max(0, ttl - (performance.now() - lastRead));
  idleTimer = setTimeout(() => { void releaseIdleSqliteWorker(); }, remaining);
  idleTimer.unref();
}

/** Optional resource sampling for diagnostics/benchmarks, never query work. */
export function getSqliteWorkerResources(refresh: boolean = false) {
  if (refresh && worker) worker.postMessage({ type: 'resources' });
  return { active: Boolean(worker), pending: pending.size, starts: workerStarts, retirements,
    reason: !nativeSupported ? 'cli' : pending.size ? 'query' : worker ? 'idle-timeout'
      : retiringWorker || idleRetirement ? 'stopping' : 'stopped',
    lastQueryAt, lastQueryKind,
    cacheEntries: [...caches.values()].reduce((total, cache) => total + cache.entries.size, 0),
    ...(worker ? workerResources : {}) };
}

function failWorker(failedWorker: Worker, stage: 'worker' | 'timeout', code: string): void {
  if (worker !== failedWorker) return;
  // One incident can cancel a queue and then emit both error and exit.
  // Retire ownership before resolving waiters so it is counted only once.
  recordSqliteAccess(pending.values().next().value?.file ?? '', { stage, code });
  logHudError('sqlite-worker', `${stage} ${code}, cancelling ${pending.size} queued reads`);
  worker = undefined;
  workerResources = undefined;
  retiringWorker = failedWorker;
  for (const request of pending.values()) {
    clearTimeout(request.timer);
    request.resolve({ value: null, supported: true });
  }
  pending.clear();
  void failedWorker.terminate().finally(() => {
    if (retiringWorker === failedWorker) retiringWorker = undefined;
  });
}

async function queryWorker(file: string, statements: string[]): Promise<Reply> {
  if (idleRetirement) await idleRetirement;
  clearTimeout(idleTimer);
  // Native work may finish before thread termination takes effect. Never
  // accumulate replacement workers behind a stuck read-only statement.
  if (retiringWorker) return Promise.resolve({ value: null, supported: true });
  if (!worker) {
    // If a shorter idle lease cost us a restart, stay warm for the
    // ordinary interval. A regular 10s probe must not churn workers.
    frequentReads = performance.now() - lastRetiredQuery < WORKER_IDLE_MS;
    // Do not inherit runtime instrumentation/preloads: they belong to the HUD
    // main thread and may otherwise overwrite its diagnostic snapshot.
    const created = new Worker(new URL('./sqlite-worker.js', import.meta.url), { execArgv: [], stdout: true, stderr: true });
    worker = created;
    const files = new Map<string, number>();
    headerFiles = files;
    workerStarts++;
    if (deepIdle) created.postMessage({ type: 'idle', idle: true });
    created.on('message', message => {
      if (message.type === 'resources') {
        if (worker === created) workerResources = message.resources;
        return;
      }
      const request = pending.get(message.id);
      if (!request || worker !== created) return;
      pending.delete(message.id);
      clearTimeout(request.timer);
      if (message.supported) recordSqliteAccess(request.file, message.failure, message.diagnostics);
      request.resolve(message);
      if (pending.size === 0) {
        lastRead = performance.now();
        created.unref();
        if (!message.supported) void releaseIdleSqliteWorker();
        else scheduleIdleRelease();
      }
    });
    created.on('error', error => failWorker(created, 'worker', sqliteErrorCode(error)));
    created.once('exit', code => {
      // terminate() is asynchronous. Only the exit event proves that the
      // thread can no longer be inside SQLite, including timeout recovery.
      if (headerFiles === files) headerFiles = undefined;
      for (const fd of files.values()) {
        try { fs.closeSync(fd); } catch { /* Already closed or invalid fd. */ }
      }
      failWorker(created, 'worker', 'EXIT_' + code);
    });
  }
  const active = worker;
  active.ref();
  return new Promise(resolve => {
    const id = ++sequence;
    const timer = setTimeout(() => {
      failWorker(active, 'timeout', 'ETIMEDOUT');
    }, TIMEOUT_MS);
    pending.set(id, { file, resolve, timer });
    lastQueryAt = Date.now();
    lastQueryKind = statementKind(statements.at(-1) ?? '');
    try { active.postMessage({ id, file, statements }); }
    catch (error) { failWorker(active, 'worker', sqliteErrorCode(error)); }
  });
}

type QueryScope = 'local' | 'metadata';
interface CachedQuery { key: string; at: number; value: string; scope: QueryScope }
function reviveQueries(raw: unknown): CachedQuery[] | null {
  return Array.isArray(raw) && raw.length <= 32 && raw.every(entry => entry &&
    entry.scope === 'metadata' &&
    typeof entry.key === 'string' && typeof entry.value === 'string' && Number.isFinite(entry.at)) ? raw : null;
}
function fileIdentity(stat: fs.BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

function readHeader(file: string, size: number) {
  // On Windows, close() does not drop another thread's SQLite locks and keeping
  // WAL/SHM handles open can block checkpoint truncation.
  const files = IS_WINDOWS ? undefined : headerFiles;
  let fd: number | undefined;
  try {
    const stat = fs.statSync(file, { bigint: true });
    if (!stat.isFile()) return null;
    const identity = fileIdentity(stat);
    const contentVersion = `${identity}:${stat.size}:${stat.mtimeNs}`;
    const version = `${contentVersion}:${stat.ctimeNs}`;
    fd = files?.get(identity);
    if (fd === undefined) {
      // During repeated file rotation, bypass caching rather than closing
      // a descriptor early or retaining unbounded generations of the WAL.
      if (files && files.size >= MAX_HEADER_FILES) {
        return { identity, version, bytes: undefined };
      }
      fd = openInputSync(file);
      // A rename can race open(). Keep an unverified descriptor until
      // worker exit too, but never reuse it as the original inode.
      files?.set(String(fd), fd);
      if (fileIdentity(fs.fstatSync(fd, { bigint: true })) !== identity) return null;
      files?.delete(String(fd));
      files?.set(identity, fd);
    }
    const bytes = Buffer.alloc(size);
    const count = readInputSync(fd, bytes, 0);
    return { identity, version, contentVersion, bytes: bytes.subarray(0, count) };
  } catch { return null; }
  finally { if (!files && fd !== undefined) fs.closeSync(fd); }
}

/** Identity survives commits; version is present only with reliable commit evidence. */
export function readSqliteRevision(file: string): { identity: string; version: string | null; walCommit?: string } | null {
  // Rapid commits on overlayfs can have identical size and timestamps.
  // SQLite's header includes the rollback-journal change counter (offset 24).
  const database = readHeader(file, 32);
  if (!database) return null;
  const identity = database.identity;
  if (database.bytes?.length !== 32) return { identity, version: null };
  const version = `${database.version}:${database.bytes.toString('hex')}`;
  try {
    fs.statSync(`${file}-wal`);
  } catch (error) {
    return { identity, version: (error as NodeJS.ErrnoException).code === 'ENOENT' ? version : null };
  }
  const wal = readHeader(`${file}-wal`, 32);
  // SQLite can keep a zero-length WAL after a checkpoint. No frame is committed.
  if (wal?.bytes?.length === 0) return { identity, version: `${version}|${wal.version}:empty` };
  // The first two 48-byte wal-index headers contain the transaction counter,
  // committed frame and generation salts. Readers' locks follow these headers.
  // A missing or partially updated index is safe to query, but not to cache.
  const index = readHeader(`${file}-shm`, 96);
  if (wal?.bytes?.length !== 32 || index?.bytes?.length !== 96 ||
    !index.bytes.subarray(0, 48).equals(index.bytes.subarray(48))) {
    return { identity, version: null };
  }
  const frames = `${wal.bytes.toString('hex')}|${index.bytes.toString('hex')}`;
  // Keep the general cache conservative. For process history, a passive
  // checkpoint or a Linux reader changing only WAL ctime preserves the
  // committed generation, salts and transaction counter.
  return {
    identity,
    version: `${version}|${wal.version}:${frames}`,
    walCommit: `${identity}|${index.identity}|${wal.contentVersion}:${frames}`,
  };
}

interface QueryCache {
  name: string;
  entries: Map<string, CachedQuery>;
  pending: Map<string, Promise<string | null>>;
  readAt: number;
  writtenAt: number;
}
const caches = new Map<string, QueryCache>();
const digest = (value: string): string => createHash('sha256').update(value).digest('hex');

function cacheFor(file: string): QueryCache {
  let cache = caches.get(file);
  if (!cache) {
    if (caches.size >= 4) caches.delete(caches.keys().next().value!);
    cache = { name: `sqlite-${digest(file).slice(0, 20)}`, entries: new Map(), pending: new Map(), readAt: 0, writtenAt: 0 };
    caches.set(file, cache);
  }
  return cache;
}

function readShared(cache: QueryCache, now: number): void {
  cache.readAt = now;
  for (const entry of readSharedSnapshot(cache.name, CACHE_MS, reviveQueries, now) ?? []) {
    if (now - entry.at <= CACHE_MS && entry.at <= now && entry.at > (cache.entries.get(entry.key)?.at ?? 0)) {
      cache.entries.set(entry.key, entry);
    }
  }
  trimCache(cache, now);
}

function trimCache(cache: QueryCache, now: number): void {
  let size = 0;
  for (const [key, entry] of [...cache.entries].reverse()) {
    size += key.length + entry.value.length;
    if (now - entry.at > CACHE_MS || size > 64_000) cache.entries.delete(key);
  }
  while (cache.entries.size > 32) cache.entries.delete(cache.entries.keys().next().value!);
}

async function execute(file: string, statements: string[]): Promise<string | null> {
  if (nativeSupported) {
    let reply: Reply;
    try { reply = await queryWorker(file, statements); }
    catch (error) {
      recordSqliteAccess(file, { stage: 'worker', code: sqliteErrorCode(error) });
      return null;
    }
    nativeSupported = reply.supported;
    if (nativeSupported) return reply.value;
  }
  try {
    const result = await exec('sqlite3', ['-readonly', '-cmd', `.timeout ${SQLITE_BUSY_TIMEOUT_MS}`, '-separator', '\x1f', file, statements.join(';\n') + ';'], {
      encoding: 'utf8', timeout: TIMEOUT_MS, maxBuffer: 10 * 1024 * 1024, windowsHide: true,
    });
    recordSqliteAccess(file);
    return result.stdout.trimEnd();
  } catch (error) {
    recordSqliteAccess(file, { stage: 'cli', code: sqliteErrorCode(error) });
    return null;
  }
}

/** Results stay in memory unless the caller guarantees metadata-only columns.
 * Raw log bodies may contain prompts, commands and credentials. */
export async function querySqlite(file: string, statements: string[], scope: QueryScope = 'local'): Promise<string | null> {
  const finish = startProbe('sqlite');
  try {
    const now = Date.now();
    const version = readSqliteRevision(file)?.version ?? null;
    if (version === null) return await execute(file, statements);
    const key = digest(JSON.stringify([version, statements, scope]));
    const cache = cacheFor(file);
    let cached = cache.entries.get(key);
    if (scope === 'metadata' && (!cached || now < cached.at || now - cached.at > CACHE_MS)) {
      // A burst of related queries should read the shared file once, not once
      // per statement. Hot local results avoid disk reads altogether.
      if (now < cache.readAt || now - cache.readAt >= 100) readShared(cache, now);
      cached = cache.entries.get(key);
    }
    if (cached && now >= cached.at && now - cached.at <= CACHE_MS) {
      recordSqliteReuse('cacheHits');
      return cached.value;
    }
    const active = cache.pending.get(key);
    if (active) {
      recordSqliteReuse('coalesced');
      return await active;
    }
    const request = execute(file, statements).then(value => {
      // Never cache failures, large ledger answers or reads spanning a write.
      if (value !== null && value.length < 32_000 && readSqliteRevision(file)?.version === version) {
        const at = Date.now();
        cache.entries.delete(key);
        cache.entries.set(key, { key, at, value, scope });
        trimCache(cache, at);
        if (scope === 'metadata' && (at < cache.writtenAt || at - cache.writtenAt >= 100)) {
          readShared(cache, at);
          writeSharedSnapshot(cache.name, [...cache.entries.values()].filter(entry => entry.scope === 'metadata'), at);
          cache.writtenAt = at;
        }
      }
      return value;
    }).finally(() => cache.pending.delete(key));
    cache.pending.set(key, request);
    return await request;
  } finally { finish(); }
}
