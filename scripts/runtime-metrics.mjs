// Preloaded only by benchmark-runtime.mjs, never by a normal HUD launch.
import fs from 'node:fs';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { promisify } from 'node:util';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { getProbeDiagnostics } from '../dist/utils/probe-latency.js';
import { getSqliteDiagnostics } from '../dist/utils/sqlite-probe.js';

const started = performance.now();
const initialCpu = process.cpuUsage();
const eventLoop = monitorEventLoopDelay({ resolution: 10 });
eventLoop.enable();
const phaseLoop = monitorEventLoopDelay({ resolution: 10 });
phaseLoop.enable();
const subprocesses = {};
let stdoutWrites = 0;
let popupWrites = 0;
const rename = fs.renameSync;
fs.renameSync = function(from, to) {
  const result = rename(from, to);
  if (typeof to === 'string' && to.includes('/details/') && to.endsWith('.json')) popupWrites++;
  return result;
};
let renderStats;
let peakRss = 0;
let peakHeap = 0;
let peakExternal = 0;
const samples = [];
let lastSampleAt = -Infinity;
// Exercise real OS PIDs, parents, start times and termination. Only this
// private benchmark sees the simulated process roles as Codex invocations.
const label = process.env.HUD_BENCH_PROCESS_LABEL;
function fixtureCommands(file, args, stdout) {
  if (!label || file !== 'ps' || !args.includes('-axww')) return stdout;
  return stdout.replaceAll(label + '-tui', 'codex')
    .replaceAll(label + '-daemon', 'codex app-server --listen unix:// --managed-daemon');
}
for (const name of ['execFile', 'execFileSync', 'spawn', 'spawnSync']) {
  const original = childProcess[name];
  childProcess[name] = function(command, ...args) {
    const kind = String(command).split('/').at(-1);
    subprocesses[kind] = (subprocesses[kind] ?? 0) + 1;
    return original.call(this, command, ...args);
  };
  // execFile's custom promisifier returns { stdout, stderr }. A transparent
  // counter must preserve that contract or every async collector fails.
  if (name === 'execFile') childProcess[name][promisify.custom] = (file, args, options) =>
    new Promise((resolve, reject) => childProcess.execFile(file, args, options, (error, stdout, stderr) => {
      if (error) { Object.assign(error, { stdout, stderr }); reject(error); }
      else resolve({ stdout: fixtureCommands(file, args, stdout), stderr });
    }));
}
syncBuiltinESMExports();
// The collector captures promisify(execFile) at module load. Install the
// counter first so CLI fallback queries also appear in subprocess totals.
const sqliteRuntime = await import('../dist/collectors/sqlite.js');
const { getInProcessTuiDiagnostics } = await import('../dist/collectors/in-process-tuis.js');
const { getLedgerTailDiagnostics } = await import('../dist/collectors/ledger-tail.js');
const write = process.stdout.write;
process.stdout.write = function(...args) { stdoutWrites++; return write.apply(this, args); };
function flush(checkpoint = false) {
  const memory = process.memoryUsage();
  const rss = memory.rss;
  const sqliteWorker = sqliteRuntime.getSqliteWorkerResources?.(true);
  peakRss = Math.max(peakRss, rss);
  peakHeap = Math.max(peakHeap, memory.heapUsed);
  peakExternal = Math.max(peakExternal, memory.external);
  if (performance.now() - lastSampleAt >= 5000) {
    lastSampleAt = performance.now();
    samples.push({ elapsedMs: performance.now() - started, rssMiB: rss / 1048576,
      mainHeapUsedMiB: memory.heapUsed / 1048576, mainHeapTotalMiB: memory.heapTotal / 1048576,
      mainExternalMiB: memory.external / 1048576, sqliteWorker });
  } else if (!checkpoint) return;
  // Keep a recent crash snapshot. Rewriting the entire growing history
  // every 500 ms makes benchmark I/O quadratic on long idle runs.
  const cpu = process.cpuUsage(initialCpu);
  let fileDescriptors;
  try { fileDescriptors = fs.readdirSync('/dev/fd').length; } catch { /* Platform optional. */ }
  const metrics = {
    pid: process.pid, elapsedMs: performance.now() - started,
    cpuMs: (cpu.user + cpu.system) / 1000,
    rssMiB: rss / 1048576, peakRssMiB: peakRss / 1048576,
    mainHeapUsedMiB: memory.heapUsed / 1048576, mainExternalMiB: memory.external / 1048576,
    mainHeapTotalMiB: memory.heapTotal / 1048576,
    mainArrayBuffersMiB: memory.arrayBuffers / 1048576,
    mainPeakHeapMiB: peakHeap / 1048576, mainPeakExternalMiB: peakExternal / 1048576,
    sqliteWorker, samples: checkpoint ? samples : samples.slice(-1),
    eventLoopP95Ms: eventLoop.percentile(95) / 1e6, eventLoopMaxMs: eventLoop.max / 1e6,
    stdoutWrites, popupWrites, ...renderStats?.(), fileDescriptors, subprocesses,
    probes: getProbeDiagnostics(), sqlite: getSqliteDiagnostics(),
    processHistory: getInProcessTuiDiagnostics(), ledgerTail: getLedgerTailDiagnostics(),
  };
  const file = process.env.HUD_BENCH_METRICS;
  fs.writeFileSync(file + '.tmp', JSON.stringify(metrics));
  fs.renameSync(file + '.tmp', file);
  return metrics;
}
// The controller samples all HUDs at the same phase boundary. Keep the
// lifetime histogram intact for comparison with the original benchmark.
process.on('message', async message => {
  if (message !== 'checkpoint') return;
  // Import only after observer startup has loaded the pane's own settings.
  // Closed panel sockets alone cannot prove the renderer skipped painting.
  if (!renderStats && process.argv[2] === '--observe') {
    renderStats = (await import('../dist/utils/refresh-metrics.js')).getRenderStats;
  }
  const metrics = flush(true);
  process.send({ ...metrics, phaseP95Ms: phaseLoop.percentile(95) / 1e6, phaseMaxMs: phaseLoop.max / 1e6 });
  phaseLoop.reset();
});
process.channel?.unref();
setInterval(flush, 500).unref();
process.once('exit', () => flush(true));
