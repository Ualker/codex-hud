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
  assert.ok(run.metrics.every(metric => metric.stdoutWrites === 0), 'observers only paint into a leased panel');
  assert.ok(run.metrics.every(metric => metric.panelOpenMs > 0 && metric.panelBytes > 0));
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
for (const metric of ['stdoutWrites', 'panelBytes', 'paintedRows']) {
  const phases = Object.values(run.phases).reduce((total, phase) => total + phase[metric], 0);
  assert.equal(phases, run.metrics.reduce((total, item) => total + item.idlePhase[metric], 0));
  if (metric !== 'stdoutWrites') assert.ok(phases > 0, 'a visible panel must render');
}

const native = benchmark('--instances', '2', '--idle-seconds', '1', '--wake-seconds', '8');
assert.equal(native.report.mode, 'native');
assert.equal(native.run.overviewInstances, 0, 'panels stay closed in the steady workload');
assert.equal(native.run.phases.idle.provider.stdoutWrites, 0);
assert.equal(native.run.phases.idle.panelBytes, 0);
assert.equal(native.run.phases.active.panelBytes, 0);
assert.equal(native.run.phases.active.paintedRows, 0);
assert.equal(native.run.phases.idle.paintedRows, 0);
assert.equal(native.run.phases.idle.skippedFrames, 0);
assert.ok(native.run.phases.active.provider.stdoutWrites > 0);
assert.ok(native.run.phases.panels.panelBytes > 0);
assert.ok(native.run.phases.panels.paintedRows > 0);
for (const provider of [false, true]) {
  const phase = name => provider ? native.run.phases[name].provider : native.run.phases[name];
  assert.ok(phase('panels').mainHeapUsedEndMiB > 0);
  for (const field of ['rss', 'mainHeapUsed']) {
    const change = phase('idle')[field + 'EndMiB'] - phase('panels')[field + 'EndMiB'];
    assert.ok(Math.abs(change - phase('idle')[field + 'ChangeMiB']) < 0.02, field);
  }
}
assert.ok(native.run.provider.cpuMs > 0 && native.run.provider.rssMiB > 0);
for (const sample of [native.run.footer.startup, native.run.footer.switch, native.run.footer.wake]) {
  assert.ok(sample.frames > 0 && sample.firstResponseMs > 0);
  assert.ok(sample.completeMs >= sample.routedMs && sample.routedMs >= sample.firstResponseMs);
  assert.ok(sample.unroutedFrames <= sample.incompleteFrames);
  assert.ok(sample.incompleteFrames < sample.frames);
}
assert.equal(native.run.footer.startup.threads, 2);
assert.equal(native.run.footer.switch.threads, 1);
assert.equal(native.run.footer.wake.threads, 2);
assert.equal(native.run.footer.active.incompleteFrames, 0);
assert.ok(native.run.footer.active.p95Ms >= native.run.footer.active.medianMs);
assert.ok(native.run.wakeLatencyMs <= 8000);

const offline = JSON.parse(execFileSync(process.execPath, ['scripts/benchmark-hud.mjs',
  '--iterations', '5', '--file-mib', '1'], { cwd: root, timeout: 30_000 }));
assert.equal(offline.schemaVersion, 2);
assert.deepEqual(offline.native.filter(m => m.mode === 'working').map(m => m.width), [48, 80, 114, 139]);
assert.ok(offline.native.every(row => row.bytes > 0 && row.msPerFrame > 0));
assert.ok(offline.render.every(row => row.panelWrites === 1));
assert.equal(offline.logs.readers, 4);
assert.ok(offline.logs.bytes > 1024 * 1024);
console.log('test-benchmark-scenarios: PASS');
