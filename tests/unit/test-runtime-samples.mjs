import assert from 'node:assert/strict';
import { RuntimeWatch, memorySample, parseRollup, sampleCpu } from '../../dist/utils/runtime-samples.js';
import { summarizeRuntime, formatRuntime, memorySources } from '../../dist/utils/runtime-summary.js';
import { getProbeDiagnostics, resetProbeLatency, startProbe } from '../../dist/utils/probe-latency.js';
import { mergeSqliteDiagnostics, recentSqliteActivity } from '../../dist/utils/sqlite-probe.js';

const cpu = (at, user) => sampleCpu(at, { user, system: 0 });
assert.equal(cpu(0, 0).percentOfCore, null);
assert.equal(cpu(10_000, 100_000).percentOfCore, 1);
assert.equal(cpu(300_000, 200_000).windowMs, 300_000);
assert.equal(cpu(310_000, 250_000).percentOfCore, 0.05, 'drop the high startup CPU outside five minutes');
assert.deepEqual(memorySample(-1, 42), { rssBytes: 42, rssSource: 'node', pssBytes: undefined });
if (process.platform !== 'linux') assert.equal(memorySample(process.pid).pssBytes, undefined);
const kernel = parseRollup('Rss:      102400 kB\nPss:       67584 kB\nPss_Dirty: 1024 kB\n');
assert.deepEqual(kernel, { rssBytes: 100 * 1048576, pssBytes: 66 * 1048576 });
assert.deepEqual(parseRollup('Pss_Anon: 123 kB\nRss: 8 MB\n'), { rssBytes: undefined, pssBytes: undefined });

const sample = (pid, second, n, start = 1) => ({
  pane: '%17', diagnosticsFresh: true, pssBytes: 8 * 1024 * 1024,
  runtime: {
    pid, updatedAt: new Date(second * 1000).toISOString(), startedAt: start,
    resources: { cpu: { totalMs: 2 * n, percentOfCore: 1, windowMs: 45_000 },
      recentSqlite: { statements: 6, failures: 0, overBudget: 1, slowQueries: { processHistory: 1 } } },
    sqlite: { statements: n, failures: 0, overBudget: n / 2 },
    rollout: { pendingBytes: 45, backlogMs: 15000 },
  },
});
const watch = new RuntimeWatch();
const a = sample(41, 1, 10), b = sample(41, 12, 14);
const withKernel = { ...a, ...kernel, rssSource: 'smaps_rollup' };
withKernel.runtime.resources.rssBytes = 48 * 1048576;
const memory = summarizeRuntime([withKernel], '', null);
assert.equal(memory.rssBytes, kernel.rssBytes);
assert.equal(memory.pssBytes, kernel.pssBytes);
assert.equal(memory.kernelSamples, 1);
assert.match(formatRuntime(memory).join(' '), /smaps_rollup/);
assert.equal(memorySources({ memorySamples: 4, kernelSamples: 3 }), 'smaps_rollup 3, Node 1');
assert.equal(memorySources({ memorySamples: 4, kernelSamples: 0 }), 'Node');
const trend = new RuntimeWatch();
trend.update([withKernel]);
assert.deepEqual(trend.update([{ ...b, rssSource: 'smaps_rollup', rssBytes: kernel.rssBytes + 5 }]).memory,
  { samples: 1, delta: 5 });
assert.equal(trend.update([{ ...sample(41, 14, 18), rssSource: 'node', rssBytes: 42 * 1048576 }]).memory, undefined);
const trendSample = (second, mib, pid = 41) => ({ ...sample(pid, second, second + 10), rssSource: 'node', rssBytes: mib * 1048576 });
assert.equal(trend.update([trendSample(25, 45)]).growth, undefined);
assert.match(trend.describe([trendSample(75, 56)]).join(' '), /largest RSS increase %17 \+14\.0 MiB over 61s/);
assert.equal(trend.update([trendSample(80, 130, 99)]).growth, undefined);
assert.equal(trend.update([trendSample(139, 133, 99)]).growth, undefined);
assert.deepEqual(trend.update([trendSample(140, 135, 99)]).growth, { pane: '%17', bytes: 5 * 1048576, windowMs: 60_000 });
assert.equal(watch.update([a]).pairs, 0);
assert.equal(watch.update([a]).pairs, 0, 'an unchanged publication cannot certify zero activity');
assert.deepEqual(watch.update([b]), {
  pairs: 1, sqlPairs: 1, statements: 4, slow: 2, failures: 0, cpuPairs: 1, cpuMs: 8, probes: {},
  busiest: { pane: '%17', percentOfCore: 0.07, windowMs: 11_000 },
});
assert.equal(watch.update([sample(42, 13, 20)]).pairs, 0);
assert.equal(watch.update([sample(42, 14, 24, 2)]).pairs, 0, 'a reused PID starts a new series');
assert.equal(watch.update([sample(42, 15, 2, 2)]).pairs, 0, 'a counter reset starts a new series');
const stale = { ...b, diagnosticsFresh: false };
watch.update([stale]);
assert.equal(watch.update([b]).pairs, 0, 'do not bridge stale samples');

const summary = summarizeRuntime([a, stale], '/fixture', null);
assert.equal(summary.pssBytes, a.pssBytes);
assert.equal(summary.cpu.samples, 1);
assert.equal(summary.longestBacklogMs, 15000);
const output = formatRuntime(summary).join('\n');
assert.match(output, /SQLite last 60s: 6 native statements.*processHistory 1/);
assert.match(output, /PSS sum: 8.0 MiB/);
assert.match(output, /CPU sum: 1% of one core/);
assert.doesNotMatch(output, /SQLite workers|Process history|Ledger tail|SQLite access|p95|max 0ms/,
  'older renderers do not turn missing measurements into zeros');

// A replay must not lower the baseline and count work twice. Without a
// renderer birth timestamp the generation is unknown, even with a PID.
const ordered = new RuntimeWatch();
ordered.update([b]);
assert.equal(ordered.update([a]).pairs, 0);
assert.equal(ordered.update([sample(41, 13, 16)]).statements, 2);
const unknown = sample(41, 14, 18);
delete unknown.runtime.startedAt;
ordered.update([unknown]);
unknown.runtime.updatedAt = new Date(15_000).toISOString();
assert.equal(ordered.update([unknown]).pairs, 0);
assert.equal(ordered.update([b]).pairs, 0);

let clock = 0;
function probe(name, ms) {
  const done = startProbe(name, () => clock);
  clock += ms;
  done();
}
resetProbeLatency();
for (let i = 0; i < 100; i++) probe('tmux', 5);
const measured = (step) => {
  const row = sample(46, 100 + step * 10, 10 + step, '1970-01-01T00:00:01Z');
  row.pane = '%7';
  Object.assign(row.runtime, {
    probes: getProbeDiagnostics(),
    processHistory: { scans: 1 + step, recent: 2, sharedHits: step * 3, waits: 0, deltas: step,
      pruneRecoveries: 4 + step, anchorMissing: 4 + step, anchorChanged: 0, rewind: 0, rechecks: step,
      reasons: { cold: 1, ...(step && { negativeRecheck: step }), constructor: 99, 'bad\nkey': 1 } },
    ledgerTail: { scans: 4 + step, sharedHits: step * 2, skipped: step },
  });
  Object.assign(row.runtime.resources, {
    sqliteWorker: { active: true, starts: 2 + step, retirements: step },
    cpu: { totalMs: 8000 + step * 1000, percentOfCore: 7, windowMs: 60_000 },
  });
  Object.assign(row.runtime.sqlite, { failures: 1 + step * 2,
    access: { attempts: 3 + step * 4, failures: 1 + step * 2, cacheHits: 2 + step, coalesced: step,
      byStage: { open: 1, timeout: step, worker: step } } });
  return row;
};
const before = measured(0);
probe('tmux', 8_100);
probe('rolloutPaint', 37);
const after = measured(1);
const legacy = sample(9, 100, 0);
legacy.runtime.resources.sqliteWorker = { active: false, starts: 3 };
legacy.runtime.probes = { tmux: { count: 6, totalMs: 2000, maxMs: 500 } };
const combined = summarizeRuntime([legacy, after, { ...before, diagnosticsFresh: false }], '/', null);
assert.equal(combined.sqlite.failures, 3, 'stage details are a breakdown of existing failures');
assert.deepEqual(combined.busiest, { pane: '%7', percentOfCore: 7, windowMs: 60_000 });
assert.deepEqual(combined.processHistory.reasons, { cold: 1, negativeRecheck: 1 });
assert.equal(combined.processHistory.samples, 1);
assert.deepEqual(combined.sqliteWorker, { samples: 2, starts: 6, retirementSamples: 1, retirements: 1 });
assert.deepEqual(combined.probes.tmux.distribution, { count: 101, p50UpperMs: 5, p95UpperMs: 5 });
assert.equal(combined.probes.tmux.count, 107, 'all versions still contribute to count and mean');
assert.equal(combined.probes.rolloutPaint.distribution.p95UpperMs, 50);
const text = formatRuntime(combined).join('\n');
assert.match(text, /busiest %7 7%/);
assert.match(text, /timeout 1, worker 1/);
assert.match(text, /Process history: 2 scans .*3 shared hits/);
assert.match(text, /Ledger tail: 5 scans, 2 shared hits/);
assert.match(text, /p95≤5ms \(101\/107\)/);
assert.doesNotMatch(text, /constructor|bad\nkey|undefined/);

const interval = new RuntimeWatch();
interval.update([before]);
const change = interval.update([after]);
assert.equal(change.failures, 2);
assert.deepEqual(change.sqliteAccess.byStage, { timeout: 1, worker: 1 });
assert.deepEqual(change.processHistory.reasons, { negativeRecheck: 1 });
assert.equal(change.processHistory.scans, 1);
assert.equal(change.processHistory.pruneRecoveries, 1);
assert.deepEqual(change.ledgerTail, { samples: 1, scans: 1, sharedHits: 2, skipped: 1 });
assert.deepEqual(change.sqliteWorker, { samples: 1, starts: 1, retirementSamples: 1, retirements: 1 });
assert.deepEqual(change.probes.tmux, { count: 1, totalMs: 8100, distribution: { count: 1, p50UpperMs: null, p95UpperMs: null } });
assert.equal(change.probes.rolloutPaint.count, 1, 'include the first observation after baseline');
assert.deepEqual(change.busiest, { pane: '%7', percentOfCore: 10, windowMs: 10_000 });
const brief = new RuntimeWatch();
assert.deepEqual(brief.describe([before]), []);
assert.match(brief.describe([after]).join(' '), /busiest %7 10%.*1 started, 1 retired.*negativeRecheck 1.*p95>8000ms/);
assert.deepEqual(brief.describe([after]), []);

resetProbeLatency();
probe('tmux', 7900);
const outlier = { pane: '%8', diagnosticsFresh: true, runtime: { probes: getProbeDiagnostics() } };
const weighted = summarizeRuntime([before, outlier], '/', null);
assert.deepEqual(weighted.probes.tmux.distribution, { count: 101, p50UpperMs: 5, p95UpperMs: 5 },
  'merge histograms by observation count instead of averaging percentiles');
outlier.runtime.probes.tmux.bucketsV1 = [1, 2];
assert.equal(summarizeRuntime([outlier], '/', null).probes.tmux.distribution, undefined);

const cpuOnly = new RuntimeWatch();
const withoutSql = row => ({ ...row, runtime: { ...row.runtime, sqlite: undefined } });
cpuOnly.update([withoutSql(a)]);
const deltaText = cpuOnly.describe([withoutSql(b)]).join(' ');
assert.match(deltaText, /8\.0 ms CPU/);
assert.doesNotMatch(deltaText, /SQL|worker|scan/);

const original = globalThis.performance;
try {
  let time = 100;
  globalThis.performance = { now: () => time };
  const merge = kind => mergeSqliteDiagnostics({ statements: 2, failures: 0, overBudget: 1, maxMs: 70,
    lastErrorCode: '', slowQueries: { [kind]: 1 } });
  merge('processHistory');
  time += 10_000;
  merge('logs');
  merge('logs');
  assert.equal(recentSqliteActivity().statements, 6);
  time += 50_000;
  assert.deepEqual(recentSqliteActivity(), { statements: 4, failures: 0, overBudget: 2, slowQueries: { logs: 2 } });
  time += 10_000;
  assert.equal(recentSqliteActivity().statements, 0);
} finally {
  globalThis.performance = original;
}

{
  const { RefreshMetrics, REFRESH_REASONS, collectorDue, COLLECTOR_TICK_MS } = await import('../../dist/utils/refresh-metrics.js');
  const tick = COLLECTOR_TICK_MS;
  assert.equal(collectorDue(tick * 2 - 15, tick, tick), true, 'an early tick must still expire inactive agents');
  assert.equal(collectorDue(tick * 2 - 15, tick, 5 * tick), false, 'preserve idle backoff');
  assert.equal(collectorDue(6 * tick, tick, 5 * tick), true);
  assert.equal(collectorDue(tick - 1, tick, 5 * tick), true, 'recover from wall clock rollback');
  const metrics = new RefreshMetrics();
  const base = performance.now();
  metrics.tick(base + 1000);
  metrics.tick(base + 2250);
  metrics.record('resize');
  metrics.merge();
  assert.equal(metrics.snapshot(base + 3000).maxTickDelayMs, 250);
  assert.equal(metrics.snapshot(base + 63_000).maxTickDelayMs, undefined);
  const snapshots = [1, 2].map(n => {
    const row = sample(55, n * 10, n);
    row.childCpuMs = n * 30;
    row.runtime.resources.refresh = { ...metrics.snapshot(), cadence: n, skippedFrames: 2 * n,
      paintedRows: 4 * n, syncOpens: 10 * n, syncReadBytes: 2048 * n, maxTickDelayMs: 250,
      PRIVATE_VALUE: 'forbidden' };
    row.runtime.resources.sqliteWorker = { active: true, cpuMs: n * 2 };
    row.runtime.cadence = { idleReason: 'recent-activity' };
    return row;
  });
  const report = summarizeRuntime([snapshots[1], { ...snapshots[0], diagnosticsFresh: false }], '/fixture', null);
  assert.equal(report.groups['recent-activity'].count, 1);
  assert.equal(report.groups.working.count, 0);
  assert.equal(report.tickDelay.maxMs, 250);
  assert.equal(report.cpuTotals.childrenMs, 60);
  assert.equal(report.cpuTotals.workerMs, 4);
  assert.equal(report.refresh.resize, 1);
  assert.equal(report.refresh.coalesced, 1);
  assert.ok(REFRESH_REASONS.every(key => key in report.refresh));
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE_VALUE|forbidden/);
  const watcher = new RuntimeWatch();
  watcher.update([snapshots[0]]);
  const diff = watcher.update([snapshots[1]]);
  assert.deepEqual(diff.children, { samples: 1, ms: 30 });
  assert.equal(diff.refresh.syncOpens, 10);
  assert.equal(diff.refresh.skippedFrames, 2);
  assert.equal(diff.refresh.paintedRows, 4);
}
console.log('test-runtime-samples: PASS');
