import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { Worker, isMainThread, parentPort } from 'node:worker_threads';
import { once } from 'node:events';

if (!isMainThread) {
  // Each worker has its own module state. Exercise the non-/proc collector
  // even on Linux CI, with a private ps fixture and a shared state directory.
  const read = fs.readFileSync;
  fs.readFileSync = (file, ...args) => file === '/proc/stat' ? '' : read(file, ...args);
  syncBuiltinESMExports();
  const { getProcessStartTimesMs } = await import('../../dist/collectors/process-start-times.js');
  const { getProbeDiagnostics } = await import('../../dist/utils/probe-latency.js');
  parentPort.on('message', async ({ pids, now }) => {
    Date.now = () => now;
    const births = await getProcessStartTimesMs(pids);
    parentPort.postMessage({ births: [...births], probes: getProbeDiagnostics().ps?.count ?? 0 });
  });
  parentPort.postMessage('ready');
} else {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-ps-share-'));
  const env = { ...process.env, HOME: root, CODEX_HOME: root, XDG_STATE_HOME: root,
    PATH: root + path.delimiter + process.env.PATH };
  fs.writeFileSync(path.join(root, 'ps'), `#!/bin/sh
test "$LC_ALL" = C && test "$2" = pid=,lstart= || exit 1
sleep 0.06
IFS= read -r observed < "$HOME/time" || exit 1
IFS=,
for pid in $4; do printf '%s %s\\n' "$pid" "$observed"; done
`, { mode: 0o755 });
  const workers = Array.from({ length: 7 }, () => new Worker(new URL(import.meta.url), { env }));
  try {
    await Promise.all(workers.map(worker => once(worker, 'message')));
    const pids = [String(process.pid), String(process.ppid)];
    const start = Date.now();
    async function wave(now, timestamp, query) {
      fs.writeFileSync(path.join(root, 'time'), timestamp + '\n');
      const results = await Promise.all(workers.map(async (worker, i) => {
        const requested = query(i);
        worker.postMessage({ now, pids: requested });
        const [{ births, probes }] = await once(worker, 'message');
        assert.deepEqual(births.sort(), requested.map(pid => [pid, Date.parse(timestamp)]).sort());
        return probes;
      }));
      return results.reduce((sum, count) => sum + count);
    }
    const cold = await wave(start, 'Mon Jan 1 00:00:00 2024', () => pids);
    const hot = await wave(start + 500, 'Mon Jan 1 00:00:00 2024', () => pids);
    const renewed = await wave(start + 751, 'Tue Jan 2 00:00:00 2024', i => [pids[i % 2]]);
    assert.deepEqual([cold, hot, renewed], [1, 1, 2], 'each wave should have only one fresh process probe');
    console.log(`test-ps-start-sharing: PASS (7 independent readers, ${renewed} ps calls)`);
  } finally {
    await Promise.all(workers.map(worker => worker.terminate()));
    fs.rmSync(root, { recursive: true, force: true });
  }
}
