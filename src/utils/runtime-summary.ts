import { buildState } from '../../scripts/build-identity.mjs';
import { DIAGNOSTIC_PROBES, PROBE_BOUNDS_MS } from './probe-latency.js';
export { buildState };

interface Pane {
  pane?: string;
  diagnosticsFresh: boolean;
  pssBytes?: number;
  runtime: Record<string, unknown> | null;
}

function object(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {};
}

export function measured(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function metric(value: unknown): number {
  return measured(value) ? value : 0;
}

type Runtime = Record<string, unknown>;
interface Observation {
  runtime: Runtime;
  previous?: Runtime;
}

/** Count only measurements available on both sides of an interval. A
 * renderer without this counter group contributes neither a zero nor a hit. */
function counters<Key extends string>(
  rows: Observation[], read: (runtime: Runtime) => unknown, keys: Key[], detail?: 'reasons' | 'byStage'
) {
  const counts = {} as Record<Key, number>;
  const breakdown: Record<string, number> = {};
  let samples = 0;
  for (const { runtime, previous } of rows) {
    const now = object(read(runtime));
    const old = previous && object(read(previous));
    if (!keys.every(key => measured(now[key]) && (!old || measured(old[key]) && now[key] >= old[key]))) continue;
    for (const key of keys) counts[key] = (counts[key] ?? 0) + metric(now[key]) - metric(old?.[key]);
    samples++;
    if (!detail || (old && !old[detail])) continue;
    const prior = old && object(old[detail]);
    for (const [name, n] of Object.entries(object(now[detail]))) {
      if (!/^[a-z][a-zA-Z0-9]{0,31}$/.test(name) || name in Object.prototype || !measured(n)) continue;
      // New reasons are sparse, so their first increment starts at zero.
      const delta = n - metric(prior?.[name]);
      if (delta > 0) breakdown[name] = (breakdown[name] ?? 0) + delta;
    }
  }
  return { samples, counts, breakdown };
}

function buckets(probe: Runtime): number[] | undefined {
  const cells = probe.bucketsV1;
  if (Array.isArray(cells) && cells.length === PROBE_BOUNDS_MS.length + 1 &&
      cells.every(n => Number.isSafeInteger(n) && n >= 0) &&
      cells.reduce((sum, n) => sum + n, 0) === probe.count) return cells;
}

function distribution(cells: number[]) {
  const count = cells.reduce((sum, n) => sum + n, 0);
  if (!count) return;
  const upper = (percent: number) => {
    let remaining = Math.ceil(count * percent / 100);
    for (let i = 0; i < cells.length; i++) {
      remaining -= cells[i];
      if (remaining <= 0) return PROBE_BOUNDS_MS[i] ?? null;
    }
    return null;
  };
  return { count, p50UpperMs: upper(50), p95UpperMs: upper(95) };
}

export interface ProbeSummary {
  count: number;
  totalMs: number;
  maxMs?: number;
  distribution?: ReturnType<typeof distribution>;
}

// Merge the observations, never per-renderer percentiles. A lifetime max
// cannot be subtracted to recover an interval max.
function summarizeProbes(rows: Observation[]) {
  const probes: Record<string, ProbeSummary> = {};
  for (const name of DIAGNOSTIC_PROBES) {
    const cells = Array<number>(PROBE_BOUNDS_MS.length + 1).fill(0);
    const total: ProbeSummary = { count: 0, totalMs: 0 };
    for (const { runtime, previous } of rows) {
      const current = object(object(runtime.probes)[name]);
      const priorProbes = previous && object(previous.probes);
      // The map is sparse until a given probe first runs. A missing map on
      // an older renderer, in contrast, carries no timing evidence at all.
      if (previous && (!previous.probes || typeof previous.probes !== 'object' || Array.isArray(previous.probes))) continue;
      const old = priorProbes && name in priorProbes ? object(priorProbes[name]) : undefined;
      if (!measured(current.count) || !measured(current.totalMs) ||
          (old && (!measured(old.count) || !measured(old.totalMs)))) continue;
      const count = current.count - metric(old?.count);
      const elapsed = current.totalMs - metric(old?.totalMs);
      if (count <= 0 || elapsed < 0) continue;
      total.count += count;
      total.totalMs += elapsed;
      if (!previous && measured(current.maxMs)) total.maxMs = Math.max(total.maxMs ?? 0, current.maxMs);
      const now = buckets(current), prior = old && buckets(old);
      if (!now || old && !prior || now.some((n, i) => n < (prior?.[i] ?? 0))) continue;
      for (let i = 0; i < cells.length; i++) cells[i] += now[i] - (prior?.[i] ?? 0);
    }
    if (!total.count) continue;
    const timing = distribution(cells);
    if (timing) total.distribution = timing;
    probes[name] = total;
  }
  return probes;
}

/** The same counter families describe either startup totals or a watch
 * interval. Omit unavailable families from mixed-version reports. */
export function summarizeActivity(rows: Observation[]) {
  const readWorker = (r: Runtime) => object(r.resources).sqliteWorker;
  const history = counters(rows, r => r.processHistory, ['scans', 'sharedHits', 'recent', 'waits', 'deltas'], 'reasons');
  const recovery = counters(rows, r => r.processHistory,
    ['pruneRecoveries', 'anchorMissing', 'anchorChanged', 'rewind', 'rechecks']);
  const ledger = counters(rows, r => r.ledgerTail, ['scans', 'sharedHits', 'skipped']);
  const starts = counters(rows, readWorker, ['starts']);
  const retired = counters(rows, readWorker, ['retirements']);
  const access = counters(rows, r => object(r.sqlite).access, ['attempts', 'failures', 'cacheHits', 'coalesced'], 'byStage');
  const probes = summarizeProbes(rows);
  return {
    ...(history.samples && { processHistory: { samples: history.samples, ...history.counts, reasons: history.breakdown,
      ...(recovery.samples && { recoverySamples: recovery.samples, ...recovery.counts }) } }),
    ...(ledger.samples && { ledgerTail: { samples: ledger.samples, ...ledger.counts } }),
    ...(starts.samples && { sqliteWorker: { samples: starts.samples, ...starts.counts,
      ...(retired.samples && { retirementSamples: retired.samples, ...retired.counts }) } }),
    ...(access.samples && { sqliteAccess: { samples: access.samples, ...access.counts, byStage: access.breakdown } }),
    probes,
  };
}

export interface BusyPane {
  pane: string;
  percentOfCore: number;
  windowMs: number;
}

export function probeP95(p: ProbeSummary): string {
  const d = p.distribution;
  if (!d) return '';
  const ceiling = d.p95UpperMs === null ? `>${PROBE_BOUNDS_MS.at(-1)}` : `≤${d.p95UpperMs}`;
  return `p95${ceiling}ms` + (d.count < p.count ? ` (${d.count}/${p.count})` : '');
}

/** Only currently owned, recent diagnostics contribute to process counters.
 * Absent measurements on older renderers must not appear to mean zero RSS. */
export function summarizeRuntime(panes: Pane[], root: string, buildId: string | null) {
  const rows: Observation[] = [];
  let busiest: BusyPane | undefined;
  const summary = {
    total: panes.length, fresh: 0, bound: 0, ready: 0, bindingErrors: 0, deepIdle: 0,
    pendingBytes: 0, rssBytes: 0, memorySamples: 0, sqliteWorkers: 0, workerSamples: 0,
    pssBytes: 0, pssSamples: 0, longestBacklogMs: 0,
    recentSqlite: { samples: 0, statements: 0, failures: 0, overBudget: 0, slowQueries: {} as Record<string, number> },
    cpu: { samples: 0, percentOfCore: 0, minWindowMs: Infinity, maxWindowMs: 0 },
    builds: { current: 0, outdated: 0, unknown: 0 },
    collectors: { fresh: 0, pending: 0, stale: 0, error: 0 },
    sqlite: { statements: 0, failures: 0, overBudget: 0, maxMs: 0 },
    sqliteSamples: 0, sqliteMaxSamples: 0,
  };
  for (const { pane, runtime, diagnosticsFresh, pssBytes } of panes) {
    if (!diagnosticsFresh || !runtime) continue;
    rows.push({ runtime });
    summary.fresh++;
    for (const entry of Object.values(object(runtime.collectors))) {
      const status = object(entry).status;
      if (status === 'fresh' || status === 'pending' || status === 'stale' || status === 'error') {
        summary.collectors[status]++;
      }
    }
    summary.builds[buildState(runtime, root, buildId)]++;
    const binding = object(runtime.binding);
    if (binding.error) summary.bindingErrors++;
    else if (binding.sessionId) summary.bound++;
    else if (binding.awaitingSessionId) summary.ready++;
    if (object(runtime.cadence).deepIdle) summary.deepIdle++;
    summary.pendingBytes += metric(object(runtime.rollout).pendingBytes);
    summary.longestBacklogMs = Math.max(summary.longestBacklogMs, metric(object(runtime.rollout).backlogMs));
    const resources = object(runtime.resources);
    if (metric(pssBytes)) {
      summary.pssBytes += metric(pssBytes);
      summary.pssSamples++;
    }
    const cpu = object(resources.cpu);
    if (metric(cpu.windowMs) && measured(cpu.percentOfCore)) {
      summary.cpu.samples++;
      summary.cpu.percentOfCore += metric(cpu.percentOfCore);
      summary.cpu.minWindowMs = Math.min(summary.cpu.minWindowMs, metric(cpu.windowMs));
      summary.cpu.maxWindowMs = Math.max(summary.cpu.maxWindowMs, metric(cpu.windowMs));
      if (pane && /^%\d+$/.test(pane) && cpu.percentOfCore > (busiest?.percentOfCore ?? 0)) {
        busiest = { pane, percentOfCore: cpu.percentOfCore, windowMs: metric(cpu.windowMs) };
      }
    }
    const recent = object(resources.recentSqlite);
    if (measured(recent.statements) && measured(recent.overBudget) && measured(recent.failures)) {
      const total = summary.recentSqlite;
      total.samples++;
      total.statements += metric(recent.statements);
      total.overBudget += metric(recent.overBudget);
      total.failures += metric(recent.failures);
      for (const [kind, count] of Object.entries(object(recent.slowQueries))) {
        if (/^[a-z][a-zA-Z]{0,31}$/.test(kind) && !(kind in Object.prototype) && metric(count)) {
          total.slowQueries[kind] = (total.slowQueries[kind] ?? 0) + metric(count);
        }
      }
    }
    if (metric(resources.rssBytes)) {
      summary.memorySamples++;
      summary.rssBytes += metric(resources.rssBytes);
    }
    const active = object(resources.sqliteWorker).active;
    if (typeof active === 'boolean') summary.workerSamples++;
    if (active === true) summary.sqliteWorkers++;
    const sqlite = object(runtime.sqlite);
    if (!measured(sqlite.statements) || !measured(sqlite.failures) || !measured(sqlite.overBudget)) continue;
    summary.sqliteSamples++;
    summary.sqlite.statements += metric(sqlite.statements);
    summary.sqlite.overBudget += metric(sqlite.overBudget);
    summary.sqlite.failures += metric(sqlite.failures);
    if (measured(sqlite.maxMs)) {
      summary.sqliteMaxSamples++;
      summary.sqlite.maxMs = Math.max(summary.sqlite.maxMs, sqlite.maxMs);
    }
  }
  if (!summary.cpu.samples) summary.cpu.minWindowMs = 0;
  summary.cpu.percentOfCore = Number(summary.cpu.percentOfCore.toFixed(2));
  return { ...summary, ...summarizeActivity(rows), ...(busiest && { busiest }) };
}

export function formatRuntime(summary: ReturnType<typeof summarizeRuntime>): string[] {
  const { total, fresh, bound, ready, bindingErrors, deepIdle, builds, memorySamples, probes, sqlite } = summary;
  const lines = [`Live HUD diagnostics: ${fresh}/${total} fresh`];
  if (fresh) {
    lines.push(
      `  Sessions: ${bound} bound, ${ready} ready, ${bindingErrors} binding errors, ${deepIdle} deep idle`,
      `  Builds: ${builds.current} current, ${builds.outdated} outdated, ${builds.unknown} unknown`,
      `  Rollout backlog: ${summary.pendingBytes} bytes` +
        (summary.longestBacklogMs ? `, oldest ${Math.round(summary.longestBacklogMs / 1000)}s` : ''),
    );
    const coverage = (samples: number) => samples < fresh ? ` (${samples}/${fresh} sampled)` : '';
    const breakdown = (counters: Record<string, number>, limit = 4) => {
      const parts = Object.entries(counters).sort((a, b) => b[1] - a[1]);
      return parts.length ? ` (${parts.slice(0, limit).map(([k, n]) => `${k} ${n}`).join(', ')}${parts.length > limit ? ', …' : ''})` : '';
    };
    if (memorySamples) lines.push(`  RSS sum: ${(summary.rssBytes / 1048576).toFixed(1)} MiB (${memorySamples}/${fresh} sampled, includes shared pages)`);
    if (summary.pssSamples) lines.push(`  PSS sum: ${(summary.pssBytes / 1048576).toFixed(1)} MiB (${summary.pssSamples}/${fresh} sampled)`);
    const { recentSqlite, cpu, busiest, processHistory, ledgerTail, sqliteWorker, sqliteAccess } = summary;
    if (cpu.samples) {
      const min = Math.round(cpu.minWindowMs / 1000), max = Math.round(cpu.maxWindowMs / 1000);
      const window = min === max ? `${max}s` : `${min}–${max}s`;
      lines.push(`  CPU sum: ${cpu.percentOfCore}% of one core (${cpu.samples}/${fresh} sampled, ${window})` +
        (busiest ? `, busiest ${busiest.pane} ${busiest.percentOfCore}%` : ''));
    }
    const workers = [];
    if (summary.workerSamples) workers.push(`${summary.sqliteWorkers} active` + coverage(summary.workerSamples));
    if (sqliteWorker) workers.push(`${sqliteWorker.starts} starts` + coverage(sqliteWorker.samples));
    if (sqliteWorker?.retirementSamples) workers.push(`${sqliteWorker.retirements} retired` + coverage(sqliteWorker.retirementSamples));
    if (workers.length) lines.push(`  SQLite workers: ${workers.join(', ')}`);
    if (recentSqlite.samples) {
      lines.push(`  SQLite last 60s: ${recentSqlite.statements} native statements, ${recentSqlite.failures} failures, ${recentSqlite.overBudget} >=50ms` +
        breakdown(recentSqlite.slowQueries) + coverage(recentSqlite.samples));
    }
    if (summary.sqliteSamples) lines.push(`  SQLite since startup: ${sqlite.statements} native statements, ${sqlite.failures} failures` +
      `, ${sqlite.overBudget} >=50ms` + (sqlite.statements && summary.sqliteMaxSamples ? `, max ${Math.round(sqlite.maxMs)}ms` : '') +
      coverage(summary.sqliteSamples));
    if (sqliteAccess) lines.push(`  SQLite access: ${sqliteAccess.attempts} attempts, ${sqliteAccess.cacheHits} cache hits, ${sqliteAccess.coalesced} coalesced` +
      (Object.keys(sqliteAccess.byStage).length ? `, failures by stage${breakdown(sqliteAccess.byStage, 6)}` : '') + coverage(sqliteAccess.samples));
    if (processHistory) lines.push(`  Process history: ${processHistory.scans} scans` + breakdown(processHistory.reasons) +
      `, ${processHistory.sharedHits} shared hits, ${processHistory.waits} waits, ${processHistory.deltas} deltas` + coverage(processHistory.samples) +
      (processHistory.recoverySamples && (processHistory.pruneRecoveries || processHistory.rechecks)
        ? `, ${processHistory.pruneRecoveries} prune recoveries, ${processHistory.rechecks} rechecks` + coverage(processHistory.recoverySamples) : ''));
    if (ledgerTail) lines.push(`  Ledger tail: ${ledgerTail.scans} scans, ${ledgerTail.sharedHits} shared hits, ${ledgerTail.skipped} skipped` + coverage(ledgerTail.samples));
    const timings = Object.entries(probes).map(([name, p]) => {
      return `${name} ${p.count}x ${Math.round(p.totalMs / p.count)}/${p.maxMs === undefined ? '?' : Math.round(p.maxMs)}` +
        (p.distribution ? ` ${probeP95(p)}` : '');
    });
    if (timings.length) lines.push(`  Probes since startup (count, mean/max ms): ${timings.join(', ')}`);
  }
  if (fresh < total || bindingErrors) lines.push('  Inspect stale panes and binding errors with --doctor --json.');
  if (builds.outdated) lines.push('  Preview outdated HUDs with --reload --all-dirs --outdated --dry-run.');
  return lines;
}
