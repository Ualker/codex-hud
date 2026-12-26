import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const { backend } = JSON.parse(execFileSync(process.execPath, ['scripts/sqlite-backend.mjs', '--json'], { cwd: root }));
function verifySql(phase) {
  assert.ok(phase.probes.sqlite.count > 0);
  assert.ok(phase.sqlAccess > 0);
  assert.equal(phase.sqlFailures, 0);
  if (backend === 'cli') {
    assert.equal(phase.sqlStatements, 0, 'the native statement counter excludes CLI calls');
    assert.ok(phase.subprocesses.sqlite3 > 0, 'CLI fallback must execute real queries');
  } else {
    assert.ok(phase.sqlStatements > 0);
    assert.equal(phase.subprocesses.sqlite3 ?? 0, 0);
  }
}

function benchmark(...args) {
  const result = spawnSync(process.execPath, [
    'scripts/benchmark-runtime.mjs', '--seconds', '5', '--history-mib', '1', '--background-logs', ...args,
  ], { cwd: root, encoding: 'utf8', timeout: 120_000 });
  assert.equal(result.status, 0, result.stderr || String(result.error));
  const report = JSON.parse(result.stdout);
  const [run] = report.runs;
  assert.ok(run.backgroundRows > 0);
  verifySql(run.phases.startup);
  assert.ok(run.phases.active.durationMs >= 4500);
  assert.ok(run.metrics.every(metric => metric.sqlite.failures === 0));
  assert.ok(run.metrics.every(metric => metric.samples.length >= 2), 'the final metric must retain the sample history');
  return { report, run };
}

const quiet = benchmark('--instances', '1', '--mode', 'single', '--active', '0', '--concurrent-start');
assert.equal(quiet.report.concurrentStart, true);
assert.equal(quiet.run.reapedChildCpuMs, undefined, 'optional subprocess CPU sampling is disabled by default');
assert.equal(quiet.run.overviewInstances, 0);
assert.equal(quiet.run.appendBatches, 0);
assert.equal(quiet.run.metrics[0].bindingSource, 'in-process-connection');
assert.equal(quiet.run.phases.startup.sqliteWorker.activeEnd, backend === 'cli' ? 0 : 1);

const { report, run } = benchmark('--instances', '2', '--mode', 'mixed', '--active', '1',
  '--reconnect', '--idle-seconds', '1', '--wake-seconds', '6', '--history-rows', '4096', '--child-cpu');
assert.equal(report.historyRows, 4096);
assert.ok(run.reapedChildCpuMs > 0, 'process binding must run and reap real subprocesses');
assert.ok(run.metrics.every(metric => metric.reapedChildCpuMs >= 0));
const reaped = Object.values(run.phases).reduce((sum, phase) => {
  assert.ok(phase.reapedChildCpuMs >= 0);
  return sum + phase.reapedChildCpuMs;
}, 0);
assert.ok(reaped <= run.reapedChildCpuMs + 0.05, 'rounded phase CPU cannot double count children');
assert.equal(report.daemon, true);
assert.equal(report.concurrentStart, true);
assert.equal(run.overviewInstances, 1);
assert.equal(run.activeInstances, 1);
assert.ok(run.appendBatches > 0);
assert.ok(run.phases.active.sqliteWorker.lastMinuteSamples > 0);
assert.ok(run.phases.active.probes.rolloutPaint.count > 0);
assert.ok(run.phases.startup.processHistory.scans > 0);
assert.deepEqual(run.metrics.map(item => [item.view, item.active]), [['single', true], ['overview', false]]);
assert.ok(run.metrics.every(item => item.bindingSource === 'daemon-connection'));
assert.ok(run.phases.reconnect.durationMs > 0);
verifySql(run.phases.reconnect);
assert.ok(run.wakeLatencyMs <= 6000);
// Startup and restart work must not inflate the steady phase's totals.
const phaseWrites = Object.values(run.phases).reduce((total, phase) => total + phase.stdoutWrites, 0);
assert.equal(phaseWrites, run.metrics.reduce((total, item) => total + item.idlePhase.stdoutWrites, 0));
console.log('test-benchmark-scenarios: PASS');
