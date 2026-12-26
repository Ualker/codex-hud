import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { promisify } from 'node:util';

// Exercise the Darwin path on Linux too, with a controllable ps clock.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-start-groups-'));
const platform = Object.getOwnPropertyDescriptor(process, 'platform');
const original = { exec: childProcess.execFile, kill: process.kill, now: Date.now, env: process.env };
const start = Date.now();
const timestamp = 'Mon Jan 1 00:00:00 2024';
const ids = Array.from({ length: 25 }, (_, i) => String(100001 + i));
const calls = [];
let active = 0, peak = 0, elapsed = 0, exited, exhaust = false;
try {
  process.env = { ...process.env, HOME: root, CODEX_HOME: root, XDG_STATE_HOME: root };
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  Object.defineProperty(performance, 'now', { configurable: true, value: () => elapsed });
  Date.now = () => start + elapsed;
  process.kill = (pid, signal) => signal === 0 && ids.includes(String(pid));
  childProcess.execFile = () => { throw new Error('expected async ps'); };
  childProcess.execFile[promisify.custom] = async (file, args, options) => {
    const pids = args[3].split(',');
    calls.push({ file, pids, deadline: elapsed + options.timeout });
    peak = Math.max(peak, ++active);
    await tick();
    active--;
    elapsed += exhaust ? 8000 : 10;
    if (exhaust || pids.includes(exited)) throw new Error('ps exited');
    return { stdout: pids.map(pid => pid + ' ' + timestamp).join('\n') };
  };
  syncBuiltinESMExports();
  const { getProcessStartTimesMs } = await import('../../dist/collectors/process-start-times.js');
  const { getProbeDiagnostics } = await import('../../dist/utils/probe-latency.js');

  const request = async (name, size) => {
    process.env.CODEX_SESSIONS_PATH = path.join(root, name);
    calls.length = peak = 0;
    const before = getProbeDiagnostics().psStart?.count ?? 0;
    const births = await getProcessStartTimesMs(ids.slice(0, size));
    assert.equal(getProbeDiagnostics().psStart.count - before, calls.length, 'count every subprocess, including failures');
    return births;
  };
  for (const size of [3, 25]) {
    assert.equal((await request('bulk-' + size, size)).size, size);
    assert.deepEqual(calls.map(call => call.pids), [ids.slice(0, size)], 'outside the measured range use one ps');
  }

  exited = ids[2];
  const deadline = elapsed + 8000;
  const group = ids.slice(0, 24);
  const surviving = await request('exit', group.length);
  assert.equal(peak, 4, 'at most four concurrent ps processes');
  assert.deepEqual(calls, group.map(pid => ({ file: 'ps', pids: [pid], deadline })),
    'each PID gets exactly one attempt under the original shared deadline');
  assert.deepEqual(surviving, new Map(group.filter(pid => pid !== exited).map(pid => [pid, Date.parse(timestamp)])),
    'a disappearing process cannot discard peers or stop later work');

  exited = undefined;
  elapsed += 751;
  assert.equal((await request('exit', 4)).size, 4);
  assert.deepEqual(calls.map(call => call.pids), ids.slice(0, 4).map(pid => [pid]),
    'a small active group must not spawn a separate ps for every stale participant');
  elapsed += 751;
  assert.equal((await request('exit', 2)).size, 2);
  assert.deepEqual(calls.map(call => call.pids), [ids.slice(0, 2)],
    'a pair of live targets must not trigger 24 separate probes for stale participants');
  elapsed += 751;
  calls.length = 0;
  const overlapping = await Promise.all([0, 1, 2].map(i => getProcessStartTimesMs(ids.slice(i, i + 2))));
  assert.deepEqual(overlapping.map(births => births.size), [2, 2, 2]);
  assert.deepEqual(calls.flatMap(call => call.pids).sort(), ids.slice(0, 4),
    'overlapping requests share the four demanded PID observations without querying the other twenty');

  await request('lifetime', 4);
  elapsed += 730;
  await getProcessStartTimesMs([ids[3]]);
  assert.equal(calls.length, 4, 'the last result is still fresh');
  await getProcessStartTimesMs([ids[0]]);
  assert.deepEqual(calls.slice(4).map(call => call.pids), [[ids[0]]],
    'the first result expired while the later ones were still fresh');

  exhaust = true;
  assert.equal((await request('timeout', 8)).size, 0);
  assert.equal(calls.length, 4, 'do not launch queued work after the deadline');
  console.log('test-process-start-groups: PASS');
} finally {
  childProcess.execFile = original.exec;
  syncBuiltinESMExports();
  Object.defineProperty(process, 'platform', platform);
  delete performance.now;
  process.kill = original.kill;
  Date.now = original.now;
  process.env = original.env;
  fs.rmSync(root, { recursive: true, force: true });
}
