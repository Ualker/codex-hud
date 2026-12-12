import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-process-starts-'));
const originalEnv = { ...process.env }, originalNow = Date.now;
const bin = path.join(root, 'bin'); fs.mkdirSync(bin);
const count = path.join(root, 'calls');
const timestamp = path.join(root, 'timestamp');
fs.writeFileSync(timestamp, 'Mon Jan 1 00:00:00 2024');
fs.writeFileSync(path.join(bin, 'ps'), `#!/bin/sh
printf x >> "$HUD_TEST_PS_COUNT"
if [ "$1" = -axww ]; then
  printf '%s %s %s codex --config hooks.example=PRIVATE_ARGUMENT\\n' "$HUD_TEST_PS_PID" "$HUD_TEST_PS_PARENT" "$(cat "$HUD_TEST_PS_TIME")"
  printf '%s 1 %s shell\\n' "$HUD_TEST_PS_PARENT" "$(cat "$HUD_TEST_PS_TIME")"
  exit 0
fi
IFS=,
for pid in $4; do printf '%s %s\\n' "$pid" "$(cat "$HUD_TEST_PS_TIME")"; done
`, { mode: 0o755 });
Object.assign(process.env, { HOME: root, CODEX_HOME: root, XDG_STATE_HOME: path.join(root, 'state'), PATH: `${bin}:${process.env.PATH}`, HUD_TEST_PS_COUNT: count, HUD_TEST_PS_TIME: timestamp });
try {
  const { getProcessStartTimesMs } = await import('../../dist/collectors/process-start-times.js');
  const { readProcessTable } = await import('../../dist/collectors/process-probes.js');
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
      const { resolveHudStateFile } = await import('../../dist/utils/state-dir.js');
      const dir = path.dirname(resolveHudStateFile('probe'));
      for (const name of fs.readdirSync(dir)) {
        assert.doesNotMatch(fs.readFileSync(path.join(dir, name), 'utf8'), /PRIVATE_ARGUMENT|hooks\.example/);
      }
    }
  }
  console.log('test-process-start-times: PASS');
} finally {
  Date.now = originalNow;
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  fs.rmSync(root, { recursive: true, force: true });
}
