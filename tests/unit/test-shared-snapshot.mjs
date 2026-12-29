import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import timers from 'node:timers/promises';

// Several HUDs open in one directory each ran the same account-quota scan
// and the same `git status`; whichever refreshes first now shares the answer
// through a per-user file that the others read while it is fresh.

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-shared-'));
const originalHome = process.env.HOME;
const originalXdg = process.env.XDG_STATE_HOME;
process.env.HOME = home;
process.env.XDG_STATE_HOME = path.join(home, 'state');

try {
  const { readSharedSnapshot, writeSharedSnapshot, claimSharedRefresh, collectSharedSnapshot } = await import(
    '../../dist/utils/shared-snapshot.js'
  );
  const { resolveHudStateFile } = await import('../../dist/utils/state-dir.js');
  const stateDir = path.dirname(resolveHudStateFile('probe'));
  const revive = (raw) =>
    typeof raw === 'object' && raw !== null && typeof raw.value === 'number' ? raw : null;

  const t0 = 1_800_000_000_000;
  assert.equal(readSharedSnapshot('probe', 5000, revive, t0), null, 'nothing shared yet');
  const stale = name => {
    const file = path.join(stateDir, name);
    fs.writeFileSync(file, '{}');
    fs.utimesSync(file, 1, 1);
    return file;
  };
  const expired = Array.from({ length: 70 }, (_, i) => stale(`shared-sqlite-${i.toString(16).padStart(20, '0')}.json`));
  expired.push(stale('shared-git-abcdef123456-head.json'), stale('shared-git-abcdef123456-head.json.collecting'));
  for (const suffix of ['.collecting', '.publishing']) {
    expired.push(stale('shared-account-limits-0123456789abcdef-unscoped.json' + suffix));
  }
  expired.push(stale('shared-process-starts-1234567890abcdef.json.collecting'));
  expired.push(stale('shared-process-starts-1234567890abcdef-fedcba0987654321.json.collecting'));
  for (const type of ['ledger-tail', 'process-history']) {
    for (const suffix of ['', '.collecting']) expired.push(stale(`shared-${type}-v1-12345678901234567890.json${suffix}`));
  }
  const keep = [
    stale('shared-daemon-ledger-0123456789abcdef.json'),
    stale('quota-trend-0123456789abcdef-unscoped.json'),
    stale('shared-sqlite-user-notes.json'),
    stale('shared-process-starts-1234567890abcdef.json.bak'),
    path.join(stateDir, 'shared-git-0123456789ab.json'),
    path.join(stateDir, 'shared-overview-history-1234567890abcdef.json'),
  ];
  fs.writeFileSync(keep[4], '{}');
  fs.symlinkSync(keep[0], keep[5]);
  writeSharedSnapshot('probe', { value: 42 }, t0);
  const remaining = () => expired.filter(file => fs.existsSync(file)).length;
  const afterSweep = remaining();
  assert.ok(afterSweep > 0 && afterSweep < expired.length, 'one maintenance pass removes only a bounded batch');
  assert.ok(keep.every(file => fs.existsSync(file)), 'leave ledgers, user files, symlinks and fresh caches alone');
  assert.deepEqual(readSharedSnapshot('probe', 5000, revive, t0 + 1000), { value: 42 });
  assert.equal(
    readSharedSnapshot('probe', 5000, revive, t0 + 6000),
    null,
    'a stale file from a dead HUD is not served'
  );
  assert.equal(
    readSharedSnapshot('probe', 5000, () => null, t0 + 1000),
    null,
    'the reviver can reject a shape it does not trust'
  );
  writeSharedSnapshot('probe', { value: 'not a number' }, t0 + 2000);
  assert.equal(readSharedSnapshot('probe', 5000, revive, t0 + 2500), null);

  // The write is atomic: no temp file is left behind. The state directory
  // follows utils/state-dir.ts (Application Support on macOS, XDG elsewhere).
  assert.equal(remaining(), afterSweep, 'repeated writes do not repeatedly scan or delete files');
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 16 * 60_000;
    writeSharedSnapshot('probe', { value: 42 }, t0);
    assert.equal(remaining(), 0, 'the next batch resumes past earlier, still-live snapshots');
    assert.ok(keep.every(file => fs.existsSync(file)));
  } finally { Date.now = realNow; }
  const release = claimSharedRefresh('probe');
  assert.equal(typeof release, 'function');
  assert.equal(claimSharedRefresh('probe'), 'busy');
  release();
  const crashed = stale('shared-probe.json.collecting');
  assert.equal(claimSharedRefresh('probe'), undefined, 'a crashed leader falls back to local collection');
  assert.equal(fs.existsSync(crashed), false);
  const expiredOwner = claimSharedRefresh('probe');
  fs.utimesSync(crashed, 1, 1);
  assert.equal(claimSharedRefresh('probe'), undefined);
  const successor = claimSharedRefresh('probe');
  expiredOwner();
  expiredOwner();
  assert.equal(claimSharedRefresh('probe'), 'busy', 'a late release must leave the new owner in place');
  successor();

  // A slow tmux scan can finish between two retries. Simulate the actual
  // publication time, not the later instant at which the waiter wakes up.
  const pause = timers.setTimeout;
  // A pane scan may take 2.5 seconds, while followers wait at most 1.26.
  // Newer samples win regardless of the order in which probes complete.
  for (const late of [true, false]) {
    const key = 'overlap-' + late;
    let now = realNow(), finish;
    try {
      Date.now = () => now;
      timers.setTimeout = async ms => { now += ms; };
      syncBuiltinESMExports();
      const first = collectSharedSnapshot(key, 225, revive, () => new Promise(resolve => { finish = resolve; }));
      const next = await collectSharedSnapshot(key, 225, revive, async () => {
        if (!late) {
          finish({ value: 1 });
          assert.equal((await first).value, 1);
        }
        return { value: 2 };
      });
      assert.equal(next.value, 2);
      if (late) {
        now += 100;
        finish({ value: 1 });
        assert.equal((await first).value, 2, 'the local cache must not regress either');
      }
      assert.equal(readSharedSnapshot(key, 225, revive).value, 2);
      now += late ? 126 : 226;
      assert.equal(readSharedSnapshot(key, 225, revive), null, 'an obsolete return cannot renew the publication');
    } finally {
      Date.now = realNow;
      timers.setTimeout = pause;
      syncBuiltinESMExports();
    }
  }
  for (const published of [350, 900, 1200, Infinity]) {
    const key = 'route-' + published;
    const unlock = claimSharedRefresh(key);
    assert.equal(typeof unlock, 'function');
    const start = realNow();
    let elapsed = 0;
    try {
      Date.now = () => start + elapsed;
      timers.setTimeout = async ms => {
        const before = elapsed;
        elapsed += ms;
        if (before < published && elapsed >= published) {
          writeSharedSnapshot(key, { value: 1 }, start + published);
        }
      };
      syncBuiltinESMExports();
      const result = await collectSharedSnapshot(key, 225, revive, async () => ({ value: 2 }));
      if (published === Infinity) {
        assert.equal(result.value, 2, 'unresponsive collector must not block the caller');
        assert.equal(elapsed, 1260, 'bounded wait for a missing publication');
      } else {
        assert.equal(result.value, 1, 'missed a short-lived route published after ' + published + ' ms');
        assert.ok(elapsed - published <= 225, 'never extend the freshness window');
      }
    } finally {
      Date.now = realNow;
      timers.setTimeout = pause;
      syncBuiltinESMExports();
      unlock();
    }
  }

  assert.equal(stateDir, process.platform === 'darwin'
    ? path.join(home, 'Library', 'Application Support', 'codex-hud')
    : path.join(home, 'state', 'codex-hud'));
  const dir = fs.readdirSync(stateDir);
  assert.ok(dir.includes('shared-probe.json'));
  assert.equal(dir.some((name) => name.endsWith('.tmp')), false);
  const file = path.join(stateDir, 'shared-probe.json');
  assert.equal(fs.statSync(stateDir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  fs.chmodSync(file, 0o644);
  readSharedSnapshot('probe', 5000, () => null, t0 + 2500);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'legacy cache permissions are repaired on read');
  const external = path.join(home, 'external.json');
  fs.writeFileSync(external, JSON.stringify({ writtenAt: t0, value: { value: 99 } }));
  fs.symlinkSync(external, path.join(stateDir, 'shared-symlink.json'));
  assert.equal(readSharedSnapshot('symlink', 5000, revive, t0), null);
  assert.equal(readSharedSnapshot('../external', 5000, revive, t0), null);

  console.log('test-shared-snapshot: PASS');
} finally {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalXdg === undefined) delete process.env.XDG_STATE_HOME;
  else process.env.XDG_STATE_HOME = originalXdg;
  fs.rmSync(home, { recursive: true, force: true });
}
