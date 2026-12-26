import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { once } from 'node:events';

if (!isMainThread) {
  // Each worker has its own module state. Exercise the non-/proc collector
  // even on Linux CI, with a private ps fixture and a shared state directory.
  const open = fs.openSync;
  fs.openSync = (file, ...args) => open(file === '/proc/stat' ? path.join(process.env.HOME, 'proc-stat') : file, ...args);
  // Pause a publisher while it owns the shared lock. Other readers should
  // join its probe even if the scheduler stalls it past a few timer ticks.
  const stall = new Int32Array(workerData);
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (String(to).includes('shared-process-starts-') && Atomics.exchange(stall, 0, 0)) {
      Atomics.wait(stall, 0, 0, 120);
    }
    return rename(from, to);
  };
  syncBuiltinESMExports();
  const { getProcessStartTimesMs } = await import('../../dist/collectors/process-start-times.js');
  const { getProbeDiagnostics } = await import('../../dist/utils/probe-latency.js');
  parentPort.on('message', async ({ id, pids, now }) => {
    Date.now = () => now;
    const births = await getProcessStartTimesMs(pids);
    parentPort.postMessage({ id, births: [...births], probes: getProbeDiagnostics().ps?.count ?? 0 });
  });
  parentPort.postMessage('ready');
} else {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-ps-share-'));
  const env = { ...process.env, HOME: root, CODEX_HOME: root, XDG_STATE_HOME: root,
    PATH: root + path.delimiter + process.env.PATH };
  fs.writeFileSync(path.join(root, 'proc-stat'), '');
  fs.writeFileSync(path.join(root, 'ps'), `#!/bin/sh
test "$LC_ALL" = C && test "$2" = pid=,lstart= || exit 1
printf '%s\\n' "$4" >> "$HOME/calls"
if test -f "$HOME/gate"; then
  IFS= read -r held < "$HOME/gate"
  case ",$4," in *",$held,"*) while test -f "$HOME/gate"; do sleep 0.02; done ;; esac
fi
sleep 0.06
IFS= read -r observed < "$HOME/time" || exit 1
IFS=,
for pid in $4; do printf '%s %s\\n' "$pid" "$observed"; done
`, { mode: 0o755 });
  const stall = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  Atomics.store(stall, 0, 1);
  const workers = Array.from({ length: 7 }, () => new Worker(new URL(import.meta.url), { env, workerData: stall.buffer }));
  const clients = [spawn('sleep', ['30']), spawn('sleep', ['30'])];
  try {
    await Promise.all(workers.map(worker => once(worker, 'message')));
    const pids = [String(process.pid), String(process.ppid)];
    const start = Date.now();
    let nextId = 0;
    function read(worker, now, pids) {
      const id = ++nextId;
      return new Promise(resolve => {
        function done(message) {
          if (message.id !== id) return;
          worker.off('message', done);
          resolve(message);
        }
        worker.on('message', done);
        worker.postMessage({ id, now, pids });
      });
    }
    async function wave(now, timestamp, query) {
      fs.writeFileSync(path.join(root, 'time'), timestamp + '\n');
      const results = await Promise.all(workers.map(async (worker, i) => {
        const requested = query(i);
        const { births, probes } = await read(worker, now, requested);
        assert.deepEqual(births.sort(), requested.map(pid => [pid, Date.parse(timestamp)]).sort());
        return probes;
      }));
      return results.reduce((sum, count) => sum + count);
    }
    const cold = await wave(start, 'Mon Jan 1 00:00:00 2024', () => pids);
    assert.equal(Atomics.load(stall, 0), 0, 'the cold publisher held the lock');
    const hot = await wave(start + 500, 'Mon Jan 1 00:00:00 2024', () => pids);
    const renewed = await wave(start + 751, 'Tue Jan 2 00:00:00 2024', i => [pids[i % 2]]);
    assert.deepEqual([cold, hot, renewed], [1, 1, 2], 'each wave should have only one fresh process probe');

    // Block one old PID. On its own reader and an independent reader,
    // overlap that slow request with a brand new PID. The new subsets
    // must finish before we release the old PID.
    const gate = path.join(root, 'gate');
    const calls = path.join(root, 'calls');
    fs.writeFileSync(calls, '');
    fs.writeFileSync(gate, pids[0] + '\n');
    const at = start + 1502;
    const slow = read(workers[0], at, [pids[0]]);
    for (let i = 0; i < 200 && !fs.statSync(calls).size; i++) await wait(10);
    assert.ok(fs.statSync(calls).size, 'the old ps call has started');
    const fresh = clients.map(child => String(child.pid));
    Atomics.store(stall, 0, 1);
    const pairs = fresh.map((pid, i) => read(workers[i], at, [pids[0], pid]));
    const subsets = fresh.map((pid, i) => read(workers[i], at, [pid]));
    let timeout;
    try {
      const answers = await Promise.race([Promise.all(subsets), new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error('a new PID waited on the old ps call')), 3000);
      })]);
      for (const [i, answer] of answers.entries()) assert.deepEqual(answer.births.map(([pid]) => pid), [fresh[i]]);
    } finally {
      clearTimeout(timeout);
      fs.unlinkSync(gate);
    }
    assert.equal((await slow).births.length, 1);
    for (const [i, pair] of (await Promise.all(pairs)).entries()) {
      assert.deepEqual(pair.births.map(([pid]) => pid).sort(), [pids[0], fresh[i]].sort());
    }
    const observed = fs.readFileSync(calls, 'utf8').trim().split(/[,\n]/);
    assert.equal(Atomics.load(stall, 0), 0, 'a writer stalled during overlapping requests');
    for (const pid of [pids[0], ...fresh]) {
      assert.equal(observed.filter(value => value === pid).length, 1, 'each overlapping PID is probed only once');
    }
    const before = fs.readFileSync(calls, 'utf8');
    await wave(at, 'Tue Jan 2 00:00:00 2024', () => [pids[0], ...fresh]);
    assert.equal(fs.readFileSync(calls, 'utf8'), before, 'concurrent publishers retain each other’s results');

    // The Darwin single-PID workers share the same claims as a bulk query.
    // Even seven simultaneous readers must probe each PID exactly once.
    const group = [...pids, ...fresh];
    fs.writeFileSync(calls, '');
    await wave(at + 751, 'Wed Jan 3 00:00:00 2024', () => group);
    const commands = fs.readFileSync(calls, 'utf8').trim().split('\n');
    assert.equal(commands.length, process.platform === 'darwin' ? group.length : 1);
    assert.deepEqual(commands.flatMap(line => line.split(',')).sort(), [...group].sort());
    console.log('test-ps-start-sharing: PASS (7 readers, overlapping probes and fresh PIDs)');
  } finally {
    for (const client of clients) client.kill();
    await Promise.all(workers.map(worker => worker.terminate()));
    fs.rmSync(root, { recursive: true, force: true });
  }
}
