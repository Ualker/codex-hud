import { createHash } from 'crypto';
import { logHudError } from './hud-log.js';

interface Database {
  prepare(sql: string): { all(): Record<string, unknown>[] };
}

// Short writer/checkpoint locks are normal. Both read-only backends wait
// off the UI thread; persistent locks still surface as failed queries.
export const SQLITE_BUSY_TIMEOUT_MS = 100;
const BUDGET_MS = 50;
const loggedAt = new Map<string, number>();
// Keep this vocabulary finite. Neither SQL text nor literal-derived keys
// belong in live diagnostics shared with tmux.
export function statementKind(sql: string): string {
  if (/\bFROM\s+logs\b/i.test(sql)) {
    if (sql.includes('/* processRecent */')) return 'processRecent';
    if (sql.includes('/* ledgerTail */')) return 'ledgerTail';
    if (/\bDISTINCT\s+substr\(process_uuid/i.test(sql)) {
      return /\bNOT INDEXED\b/i.test(sql) ? 'processDelta' : 'processHistory';
    }
    return /\bMAX\(id\)/i.test(sql) ? 'logTail' : 'logs';
  }
  return /\bFROM\s+threads\b/i.test(sql) ? 'threads' : 'other';
}
const slowQueries: Record<string, number> = {};
const diagnostics = { statements: 0, failures: 0, overBudget: 0, maxMs: 0, lastErrorCode: '' };

export function sqliteErrorCode(error: unknown): string {
  const failure = error as { code?: unknown; errcode?: unknown; killed?: boolean } | null;
  if (failure?.killed) return 'ETIMEDOUT';
  if (typeof failure?.code === 'number' && Number.isSafeInteger(failure.code)) return 'EXIT_' + failure.code;
  const code = typeof failure?.code === 'string' && /^[A-Z_0-9]{1,64}$/.test(failure.code)
    ? failure.code : 'UNKNOWN';
  return typeof failure?.errcode === 'number' && Number.isSafeInteger(failure.errcode) ? code + ':' + failure.errcode : code;
}

/** Measure native synchronous work; log plans only for slow, read-only statements. */
export function runSqliteStatement(db: Database, sql: string, now: () => number = performance.now.bind(performance)): Record<string, unknown>[] {
  const started = now();
  let rows = 0;
  try {
    const result = db.prepare(sql).all();
    rows = result.length;
    return result;
  } catch (error) {
    diagnostics.failures++;
    diagnostics.lastErrorCode = sqliteErrorCode(error);
    throw error;
  } finally {
    const ms = Math.max(0, now() - started);
    diagnostics.statements++;
    diagnostics.maxMs = Math.max(diagnostics.maxMs, ms);
    if (ms >= BUDGET_MS) {
      diagnostics.overBudget++;
      const kind = statementKind(sql);
      slowQueries[kind] = (slowQueries[kind] ?? 0) + 1;
      // Only the digest and query plan go to diagnostics, never SQL literals
      // (which can contain cwd, thread ids and process command text).
      const query = createHash('sha256').update(sql).digest('hex').slice(0, 12);
      const wallTime = Date.now();
      if (wallTime - (loggedAt.get(query) ?? 0) >= 60_000) {
        if (loggedAt.size >= 64) loggedAt.clear();
        loggedAt.set(query, wallTime);
        let plan: string[] = [];
        if (/^\s*(?:SELECT|WITH)\b/i.test(sql)) {
          try { plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().slice(0, 8)
            .map(row => String(row.detail ?? '').replace(/[\r\n\t]/g, ' ').slice(0, 240)); }
          catch { /* Plan support must not change the query's result or error. */ }
        }
        logHudError('sqlite-slow', JSON.stringify({ query, ms: Math.round(ms), budgetMs: BUDGET_MS, rows, plan }));
      }
    }
  }
}

export function statementStats() { return { ...diagnostics, slowQueries: { ...slowQueries } }; }
type StatementStats = ReturnType<typeof statementStats>;

const byStage = { open: 0, init: 0, statement: 0, cli: 0, timeout: 0, worker: 0 };
type Failure = { stage: keyof typeof byStage; code: string };
const access = { attempts: 0, failures: 0, cacheHits: 0, coalesced: 0 };
let lastFailure: (Failure & { at: number }) | undefined;
let lastRecoveryAt: number | undefined;
// Success in state.sqlite must not hide an outage in logs.sqlite. File
// names stay process-local and the map only retains unresolved failures.
const unresolved = new Map<string, number>();

export function recordSqliteReuse(kind: 'cacheHits' | 'coalesced'): void {
  access[kind]++;
}

/** Count each backend request once, including failures before prepare().
 * A failed statement already appears in the worker's statement delta. */
export function recordSqliteAccess(file: string, failure?: Failure, native?: StatementStats): void {
  access.attempts++;
  if (failure) {
    access.failures++;
    byStage[failure.stage]++;
    lastFailure = { ...failure, at: Date.now() };
    if (!unresolved.has(file) && unresolved.size >= 8) unresolved.delete(unresolved.keys().next().value!);
    unresolved.set(file, (unresolved.get(file) ?? 0) + 1);
  } else {
    // A worker that exited with no queued request has no database owner.
    // Its replacement's first successful query confirms recovery.
    const workerRecovered = unresolved.delete('');
    if (unresolved.delete(file) || workerRecovered) lastRecoveryAt = Date.now();
  }
  if (native || failure) mergeSqliteDiagnostics({
    statements: 0, overBudget: 0, maxMs: 0, slowQueries: {}, ...native,
    failures: failure ? 1 : 0, lastErrorCode: failure?.code ?? '',
  });
}

export function getSqliteDiagnostics() {
  return { ...statementStats(), access: {
    ...access, byStage: { ...byStage }, consecutiveFailures: Math.max(0, ...unresolved.values()),
    lastFailure, lastRecoveryAt,
  } };
}

// Keep only nonempty seconds. Worker counters reset on retirement, so
// account for deltas in the renderer, which survives worker replacement.
function bucket(at: number) {
  return { at, statements: 0, failures: 0, overBudget: 0, slowQueries: {} as Record<string, number> };
}
const recent: ReturnType<typeof bucket>[] = [];
function trim(now: number): void {
  while (recent.length && recent[0].at <= now - 60) recent.shift();
}

export function recentSqliteActivity() {
  trim(Math.floor(performance.now() / 1000));
  const total = bucket(0);
  for (const entry of recent) {
    total.statements += entry.statements;
    total.failures += entry.failures;
    total.overBudget += entry.overBudget;
    for (const [kind, count] of Object.entries(entry.slowQueries)) {
      total.slowQueries[kind] = (total.slowQueries[kind] ?? 0) + count;
    }
  }
  return { statements: total.statements, failures: total.failures, overBudget: total.overBudget, slowQueries: total.slowQueries };
}

/** Aggregate worker deltas without losing doctor/runtime metrics on the main thread. */
export function mergeSqliteDiagnostics(delta: StatementStats): void {
  const now = Math.floor(performance.now() / 1000);
  if (recent.at(-1)?.at !== now) {
    trim(now);
    recent.push(bucket(now));
  }
  const current = recent.at(-1)!;
  current.statements += delta.statements;
  current.overBudget += delta.overBudget;
  current.failures += delta.failures;
  for (const [kind, count] of Object.entries(delta.slowQueries)) {
    if (!count) continue;
    current.slowQueries[kind] = (current.slowQueries[kind] ?? 0) + count;
    slowQueries[kind] = (slowQueries[kind] ?? 0) + count;
  }
  diagnostics.statements += delta.statements;
  diagnostics.failures += delta.failures;
  diagnostics.overBudget += delta.overBudget;
  diagnostics.maxMs = Math.max(diagnostics.maxMs, delta.maxMs);
  if (delta.failures) diagnostics.lastErrorCode = delta.lastErrorCode;
}
