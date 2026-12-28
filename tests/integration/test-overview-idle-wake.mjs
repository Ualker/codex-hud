import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Real collectors and timers on a private tmux server: a short idle must not
// hide a fresh turn behind two consecutive five-second cache/cadence gates.
const result = spawnSync(process.execPath, [
  'scripts/benchmark-runtime.mjs', '--mode', 'overview', '--instances', '1', '--seconds', '12',
  '--idle-seconds', '15', '--wake-seconds', '8',
], { cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', timeout: 60_000 });
assert.equal(result.status, 0, result.stderr || String(result.error));
const report = JSON.parse(result.stdout);
assert.equal(report.runs.length, 1);
const [run] = report.runs;
assert.equal(report.mode, 'overview');
assert.equal(run.overviewInstances, run.instances);
assert.equal(run.activeInstances, run.instances);
assert.equal(run.metrics[0].bindingSource, 'in-process-connection');
assert.ok(run.phases.startup.probes.psTable.count > 0);
assert.ok(run.phases.active.durationMs >= 11_500);
assert.ok(run.phases.idle.durationMs >= 14_500);
assert.ok(run.wakeLatencyMs < 2500, `bound row took ${run.wakeLatencyMs}ms to wake`);
assert.equal(run.metrics[0].sqlite.failures, 0);
console.log(`test-overview-idle-wake: PASS (wake=${run.wakeLatencyMs}ms)`);
