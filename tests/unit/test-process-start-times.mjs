import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { setTimeout as wait } from 'node:timers/promises';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-process-starts-'));
const originalEnv = { ...process.env }, originalNow = Date.now;
const bin = path.join(root, 'bin'); fs.mkdirSync(bin);
const count = path.join(root, 'calls');
const timestamp = path.join(root, 'timestamp');
fs.writeFileSync(timestamp, 'Mon Jan 1 00:00:00 2024');
fs.writeFileSync(path.join(bin, 'ps'), `#!/bin/sh
printf x >> "$HUD_TEST_PS_COUNT"
observed=$(cat "$HUD_TEST_PS_TIME")
pause_if_held() {
  gate="$HUD_TEST_PS_COUNT.$1"
  test -f "$gate" || return 0
  : > "$gate.seen"
  while test -f "$gate"; do sleep 0.02; done
}
if [ "$1" = -axww ]; then
  if [ -n "$HUD_TEST_UTF8_PID" ]; then exec /bin/ps -ww -p "$HUD_TEST_UTF8_PID" -o "$3"; fi
  pause_if_held table
  printf '%s %s %s codex --config hooks.example=PRIVATE_ARGUMENT\\n' "$HUD_TEST_PS_PID" "$HUD_TEST_PS_PARENT" "$observed"
  printf '%s 1 %s shell\\n' "$HUD_TEST_PS_PARENT" "$observed"
  exit 0
fi
pause_if_held start
IFS=,
for pid in $4; do printf '%s %s\\n' "$pid" "$observed"; done
`, { mode: 0o755 });
Object.assign(process.env, { HOME: root, CODEX_HOME: root, XDG_STATE_HOME: path.join(root, 'state'), PATH: `${bin}:${process.env.PATH}`, HUD_TEST_PS_COUNT: count, HUD_TEST_PS_TIME: timestamp });
try {
  const { getProcessStartTimesMs } = await import('../../dist/collectors/process-start-times.js');
  const { readProcessTable, readProcStartTimes } = await import('../../dist/collectors/process-probes.js');
  const { getProbeDiagnostics } = await import('../../dist/utils/probe-latency.js');
  const pid = String(process.pid);
  assert.equal((await getProcessStartTimesMs(['bad', ''])).size, 0);
  let now = originalNow(); Date.now = () => now;
  const first = (await getProcessStartTimesMs([pid])).get(pid);
  assert.ok(Number.isFinite(first));
  assert.equal((await getProcessStartTimesMs([pid])).get(pid), first);
  if (process.platform === 'linux') {
    assert.equal(fs.existsSync(count), false, '/proc requires no ps process');
  } else {
    assert.equal(fs.readFileSync(count, 'utf8'), 'x', 'a fresh fact is reused');
    now += 500;
    await getProcessStartTimesMs([pid, String(process.ppid)]);
    assert.equal(fs.readFileSync(count, 'utf8'), 'xx');
    now += 251;
    fs.writeFileSync(timestamp, 'Tue Jan 2 00:00:00 2024');
    assert.notEqual((await getProcessStartTimesMs([pid])).get(pid), first, 'merging another PID must not extend a cached fact deadline');
    assert.equal(fs.readFileSync(count, 'utf8'), 'xxx');
    now += 1000;
    const other = String(process.ppid);
    await Promise.all([getProcessStartTimesMs([pid]), getProcessStartTimesMs([other])]);
    const calls = fs.readFileSync(count, 'utf8');
    assert.equal(calls, 'xxxx', 'distinct PIDs requested in the same turn share one ps invocation');
    assert.equal((await getProcessStartTimesMs([pid, other])).size, 2);
    assert.equal(fs.readFileSync(count, 'utf8'), calls, 'concurrent probes for distinct PIDs preserve both facts');
    if (process.platform === 'darwin') {
      Object.assign(process.env, { HUD_TEST_PS_PID: pid, HUD_TEST_PS_PARENT: other });
      fs.writeFileSync(timestamp, 'Wed Jan 3 00:00:00 2024');
      const [tree, births] = await Promise.all([readProcessTable(), getProcessStartTimesMs([pid])]);
      assert.equal(tree.trim(), `${pid} ${other} codex --config hooks.example=PRIVATE_ARGUMENT\n${other} 1 shell`);
      assert.equal(births.get(pid), Date.parse('Wed Jan 3 00:00:00 2024'),
        'a fresh tree supersedes an earlier cached process generation');
      assert.equal(fs.readFileSync(count, 'utf8'), calls + 'x', 'one full walk also supplies lstart');
      fs.writeFileSync(timestamp, 'Thu Jan 4 00:00:00 2024');
      await readProcessTable();
      assert.equal((await getProcessStartTimesMs([pid])).get(pid), Date.parse('Thu Jan 4 00:00:00 2024'),
        'a forced walk sees a new PID generation immediately');
      const diagnostics = getProbeDiagnostics();
      assert.equal(diagnostics.psTable.count, 2);
      assert.equal(diagnostics.psStart.count, 4);
      assert.equal(diagnostics.ps.count, 6);
      now += 1900;
      fs.writeFileSync(timestamp, 'Fri Jan 5 00:00:00 2024');
      assert.equal((await getProcessStartTimesMs([pid])).get(pid), Date.parse('Thu Jan 4 00:00:00 2024'),
        'a slow startup can still identify this running HUD from its own table walk');
      assert.equal(fs.readFileSync(count, 'utf8'), calls + 'xx', 'no late self-only ps process');
      assert.equal((await getProcessStartTimesMs([other])).get(other), Date.parse('Fri Jan 5 00:00:00 2024'),
        'the exemption does not extend the TTL for another live PID');
      assert.equal(fs.readFileSync(count, 'utf8'), calls + 'xxx');
      async function duringProbe(kind, slow, followUp) {
        now += 751;
        const gate = count + '.' + kind;
        fs.writeFileSync(gate, '');
        const pending = slow();
        let timer;
        try {
          for (let i = 0; i < 200 && !fs.existsSync(gate + '.seen'); i++) await wait(10);
          assert.ok(fs.existsSync(gate + '.seen'));
          await Promise.race([followUp(), new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('a new request waited for an earlier ' + kind)), 3000);
          })]);
        } finally {
          clearTimeout(timer);
          fs.unlinkSync(gate);
        }
        return pending;
      }
      await duringProbe('table', readProcessTable, async () => {
        now += 10;
        fs.writeFileSync(timestamp, 'Sat Jan 6 00:00:00 2024');
        assert.equal((await getProcessStartTimesMs([other])).get(other), Date.parse('Sat Jan 6 00:00:00 2024'));
      });
      assert.equal((await getProcessStartTimesMs([other])).get(other), Date.parse('Sat Jan 6 00:00:00 2024'),
        'the older process table cannot replace an observation made after the walk began');
      let mixed;
      const slow = await duringProbe('start', () => getProcessStartTimesMs([other]), async () => {
        mixed = getProcessStartTimesMs([other, pid]);
        assert.ok((await getProcessStartTimesMs([pid])).has(pid), 'same-tick subsets finish independently');
        fs.writeFileSync(timestamp, 'Sun Jan 7 00:00:00 2024');
        await readProcessTable();
        assert.equal((await getProcessStartTimesMs([other])).get(other), Date.parse('Sun Jan 7 00:00:00 2024'));
      });
      assert.equal(slow.get(other), Date.parse('Sun Jan 7 00:00:00 2024'),
        'an older delayed psStart cannot roll back a newly observed generation');
      assert.equal((await mixed).get(other), slow.get(other));
      now += 751;
      const { claimSharedRefresh, writeSharedSnapshot } = await import('../../dist/utils/shared-snapshot.js');
      const { getCodexDataNamespace } = await import('../../dist/utils/codex-path.js');
      const key = 'process-starts-' + getCodexDataNamespace();
      const release = claimSharedRefresh(key);
      assert.equal(typeof release, 'function');
      const previous = fs.readFileSync(count, 'utf8');
      const pending = getProcessStartTimesMs([other]);
      await new Promise(resolve => setImmediate(resolve));
      const birth = Date.parse('Mon Jan 8 00:00:00 2024');
      writeSharedSnapshot(key, [{ pid: other, birth, checked: now - 25, requested: now - 25 }]);
      release();
      assert.equal((await pending).get(other), birth);
      assert.equal(fs.readFileSync(count, 'utf8'), previous, 'use a fresh observation published while acquiring the lock');
      // Exercise BSD ps itself, restricted to this test's PID. It must
      // preserve checkout names while keeping lstart in English.
      const title = process.title;
      try {
        process.title = '模拟目录/节点';
        Object.assign(process.env, { HUD_TEST_UTF8_PID: pid, LC_ALL: 'zh_CN.UTF-8' });
        assert.deepEqual((await readProcessTable()).trim().split(/\s+/), [pid, other, '模拟目录/节点']);
      } finally { process.title = title; }
      const { resolveHudStateFile } = await import('../../dist/utils/state-dir.js');
      const dir = path.dirname(resolveHudStateFile('probe'));
      for (const name of fs.readdirSync(dir)) {
        assert.doesNotMatch(fs.readFileSync(path.join(dir, name), 'utf8'), /PRIVATE_ARGUMENT|hooks\.example/);
      }
    }
  }
  // Exercise Linux generation checks on macOS too. The command name can
  // include spaces and parentheses and an unrelated process may have exited.
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const open = fs.openSync;
  const seen = [];
  fs.mkdirSync(path.join(root, 'proc/42'), { recursive: true });
  fs.writeFileSync(path.join(root, 'proc/stat'), 'cpu 1 2 3\nbtime 1700000000\n');
  fs.writeFileSync(path.join(root, 'proc/42/stat'), '42 (test ) tool) S ' + '0 '.repeat(18) + '1234 0');
  try {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    fs.openSync = (file, ...args) => {
      if (typeof file !== 'string' || !file.startsWith('/proc/')) return open(file, ...args);
      seen.push(file);
      return open(path.join(root, file), ...args);
    };
    syncBuiltinESMExports();
    const expected = new Map([['42', 1_700_000_012_340]]);
    assert.deepEqual(readProcStartTimes(['42', 'bad', '43']), expected);
    assert.deepEqual(seen, ['/proc/stat', '/proc/42/stat', '/proc/43/stat']);
    assert.deepEqual(await getProcessStartTimesMs(['42', '43']), expected, 'renderer and doctor use identical births');
  } finally {
    fs.openSync = open;
    syncBuiltinESMExports();
    Object.defineProperty(process, 'platform', platform);
  }
  console.log('test-process-start-times: PASS');
} finally {
  Date.now = originalNow;
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  fs.rmSync(root, { recursive: true, force: true });
}
