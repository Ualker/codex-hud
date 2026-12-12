import assert from 'node:assert/strict';
import { RuntimeWatch, readPss, sampleCpu } from '../../dist/utils/runtime-samples.js';
import { summarizeRuntime, formatRuntime } from '../../dist/utils/runtime-summary.js';
import { mergeSqliteDiagnostics, recentSqliteActivity } from '../../dist/utils/sqlite-probe.js';

const cpu = (at, user) => sampleCpu(at, { user, system: 0 });
assert.equal(cpu(0, 0).percentOfCore, null);
assert.equal(cpu(10_000, 100_000).percentOfCore, 1);
assert.equal(cpu(300_000, 200_000).windowMs, 300_000);
assert.equal(cpu(310_000, 250_000).percentOfCore, 0.05, 'drop the high startup CPU outside five minutes');
assert.equal(readPss(-1), undefined);
if (process.platform !== 'linux') assert.equal(readPss(process.pid), undefined);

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
assert.equal(watch.update([a]).pairs, 0);
assert.equal(watch.update([a]).pairs, 0, 'an unchanged publication cannot certify zero activity');
assert.deepEqual(watch.update([b]), { pairs: 1, statements: 4, slow: 2, failures: 0, cpuPairs: 1, cpuMs: 8 });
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
assert.match(output, /Native SQLite last 60s: 6 statements.*processHistory 1/);
assert.match(output, /PSS sum: 8.0 MiB/);
assert.match(output, /CPU sum: 1% of one core/);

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
console.log('test-runtime-samples: PASS');
