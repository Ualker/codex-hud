import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { canonicalSessionMeta, writeRolloutFile } from '../helpers/agent-rollout-fixture.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-quota-pools-'));
process.env.HOME = root;
process.env.CODEX_HOME = path.join(root, '.codex');
process.env.XDG_STATE_HOME = path.join(root, 'state');
delete process.env.TMUX;
delete process.env.CODEX_SESSIONS_PATH;
const { AccountQuota } = await import('../../dist/collectors/account-quota.js');
const { panelQuota } = await import('../../dist/observer/footer.js');
const { findLatestAccountRateLimits, selectRateLimits } = await import('../../dist/collectors/account-limits.js');
const { latestWindowObservedAt } = await import('../../dist/collectors/rate-limit-windows.js');
const { RolloutParser } = await import('../../dist/collectors/rollout.js');
const now = Date.now();
const at = minutesAgo => new Date(now - minutesAgo * 60_000);
const limits = (pool, percent) => ({
  limit_id: pool,
  primary: { used_percent: percent, window_minutes: 300, resets_at: Math.floor(now / 1000) + 3600 },
});
const record = (minutesAgo, pool, used) => ({
  timestamp: at(minutesAgo).toISOString(), type: 'event_msg',
  payload: { type: 'token_count', rate_limits: limits(pool, used) },
});
const day = new Date(now);
const relativeDir = path.join(String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, '0'), String(day.getDate()).padStart(2, '0'));
function writeThread(index, readings) {
  const id = `11111111-1111-7111-8111-${String(index).padStart(12, '0')}`;
  const file = writeRolloutFile(process.env.CODEX_HOME, {
    sessionId: id, relativeDir, records: [canonicalSessionMeta({ id, cwd: root }), ...readings],
  });
  const modified = new Date(readings.at(-1).timestamp);
  fs.utimesSync(file, modified, modified);
  return file;
}

try {
  // /resume can confirm a new thread well before it writes its first quota.
  // Even an unscoped rescan would find the previous, exhausted pool here.
  const old = writeThread(99, [record(1, 'alternate', 100)]);
  const switching = new AccountQuota('switching', () => old);
  const native = { at: now, quota: { pool: 'codex', windows: [{ name: '5h', left: 64 }, { name: '7d', left: 42 }] } };
  switching.bind('A');
  switching.read(limits('alternate', 70), at(90));
  await switching.refresh();
  assert.equal(switching.read().reading.limits.primary.used_percent, 100);
  switching.bind(undefined);
  assert.equal(switching.read().reading, undefined, 'an unresolved binding cannot display the old pool');
  assert.equal(switching.hasAttempted(), false);
  switching.bind('A');
  assert.equal(switching.read().reading.limits.primary.used_percent, 100, 'reconnecting to A preserves its cache');
  switching.bind('B');
  assert.equal(switching.read().reading, undefined);
  await switching.refresh(true);
  assert.equal(switching.read().reading, undefined, 'a blind rescan must not reselect the previous pool');
  assert.equal(switching.read(null, null, { ...native, quota: { pool: 'single', windows: [] } }).reading, undefined);
  // A credit record on its own cannot identify a matching window pool.
  fs.appendFileSync(old, JSON.stringify({ timestamp: at(0).toISOString(), type: 'event_msg', payload: {
    type: 'token_count', rate_limits: { limit_id: 'premium', credits: { has_credits: false } },
  } }) + '\n');
  assert.equal(switching.read(null, null, native).reading, undefined);
  await switching.refresh();
  const fresh = switching.read(null, null, native);
  assert.equal(fresh.reading, undefined);
  assert.equal(fresh.projections, undefined);
  const view = panelQuota({ rateLimits: fresh.reading?.limits }, native);
  assert.equal(view.rateLimitsSource, 'native footer');
  assert.equal(view.rateLimits.primary.used_percent, 36);
  assert.equal(view.rateLimits.secondary.used_percent, 58);
  const entered = switching.read(limits('alternate', 35), at(0), native);
  assert.equal(entered.reading.limits.primary.used_percent, 35, 'an explicit log decides the pool, even after a native hint');
  await switching.refresh();
  fs.unlinkSync(old);

  // Switch while the account scan is in flight. A late result must not
  // replace the new binding or seed a shared cache for the next reader.
  const delayed = writeThread(90, [record(3, 'race', 50)]);
  const pending = new AccountQuota('race', () => delayed);
  pending.bind('A');
  pending.read(limits('race', 20), at(5));
  const scanning = pending.refresh();
  pending.bind('B');
  await scanning;
  assert.equal(pending.read().reading, undefined);
  fs.appendFileSync(delayed, JSON.stringify(record(2, 'race', 85)) + '\n');
  const peer = new AccountQuota('race', () => delayed);
  peer.read(limits('race', 20), at(5));
  await peer.refresh();
  assert.equal(peer.read().reading.limits.primary.used_percent, 85, 'late scan did not publish stale shared data');
  fs.unlinkSync(delayed);

  {
    // Two windows can sample the same pool concurrently after a slow read.
    // Hold the first read past the follower's wait, then finish it last.
    const overlap = writeThread(91, [record(3, 'codex', 91)]);
    const load = () => new AccountQuota('overlap', () => overlap).refresh();
    const openOriginal = fsp.open;
    let notified, release, captured = false;
    const blocked = new Promise(resolve => { notified = resolve; });
    const hold = new Promise(resolve => { release = resolve; });
    fsp.open = async (file, ...args) => {
      const handle = await openOriginal(file, ...args);
      if (!captured && path.basename(file) === path.basename(overlap)) {
        captured = true;
        const read = handle.read.bind(handle);
        handle.read = async (...params) => {
          const result = await read(...params);
          notified();
          await hold;
          return result;
        };
      }
      return handle;
    };
    syncBuiltinESMExports();
    const slow = load();
    try {
      await blocked;
      fs.appendFileSync(overlap, JSON.stringify(record(1, 'codex', 17)) + '\n');
      const newer = await load();
      assert.equal(newer.limits.primary.used_percent, 17);
    } finally {
      release();
      fsp.open = openOriginal;
      syncBuiltinESMExports();
    }
    const late = await slow, shared = await load();
    assert.deepEqual([late.limits.primary.used_percent, shared.limits.primary.used_percent], [17, 17],
      'a late quota result cannot replace the newer reading in either cache');
    fs.unlinkSync(overlap);
  }

  const bound = writeThread(0, [record(120, 'codex', 10)]);
  writeThread(1, [record(60, 'codex', 98), record(55, 'alternate', 15)]);
  // The first 32 files all belong to another pool. Neither its newest
  // timestamp nor the default unscoped tail-read budget can hide our pool.
  const otherFiles = Array.from({ length: 32 }, (_, i) => writeThread(i + 2, [record((32 - i) / 10, 'alternate', 20)]));
  assert.equal((await findLatestAccountRateLimits()).limits.limit_id, 'alternate');
  const quota = new AccountQuota('test', () => bound);
  quota.bind('parent');
  await quota.refresh();
  assert.equal(quota.read().reading, undefined, 'an unscoped startup scan cannot infer a non-default pool');
  const initial = limits('codex', 10);
  quota.read(initial, at(120));
  await quota.refresh();
  const a = quota.read(initial, at(120));
  assert.equal(a.reading.limits.primary.used_percent, 98);
  assert.equal(a.reading.source, 'account logs');
  assert.ok(a.projections?.[300], 'both observations in the bound pool establish its own trend');
  let rereads = 0;
  const originalOpen = fsp.open;
  try {
    fsp.open = (file, ...args) => {
      if (String(file).endsWith('.jsonl')) rereads++;
      return originalOpen(file, ...args);
    };
    syncBuiltinESMExports();
    assert.equal((await findLatestAccountRateLimits([bound], 'codex')).limits.primary.used_percent, 98);
    assert.equal(rereads, 0, 'a warm same-pool lookup skips all unchanged tails');
  } finally {
    fsp.open = originalOpen;
    syncBuiltinESMExports();
  }

  // Switching pools gets a separate account cache and forecast, even when
  // both pools have exactly the same window length and reset timestamp.
  const alternate = limits('alternate', 20);
  quota.read(alternate, at(2));
  await quota.refresh();
  const b = quota.read(alternate, at(2));
  assert.equal(b.reading.limits.primary.used_percent, 20);
  assert.equal(b.projections, undefined);

  const otherHud = new AccountQuota('test', () => bound);
  otherHud.read(initial, at(120));
  await otherHud.refresh();
  const shared = otherHud.read(initial, at(120));
  assert.equal(shared.reading.limits.primary.used_percent, 98);
  assert.deepEqual(shared.projections, a.projections);
  quota.bind('next');
  assert.equal(quota.read(null, null, native).reading, undefined);
  await quota.refresh();
  assert.equal(quota.read(null, null, native).reading.limits.primary.used_percent, 98,
    'a verified pool can still use a matching account observation');
  assert.equal(quota.read(null, null, { ...native, at: now - 31000 }).reading, undefined,
    'an expired hint cannot vouch for a pool');
  assert.equal(quota.read(null, null, native).reading.limits.primary.used_percent, 98);
  fs.appendFileSync(otherFiles[0], JSON.stringify(record(0, 'codex', 99)) + '\n');
  assert.equal((await findLatestAccountRateLimits([bound], 'codex')).limits.primary.used_percent, 99,
    'an append makes a previously unrelated file eligible immediately');
  // A recent credit event cannot make its pane's older windows outrank
  // fresher readings in other files, including beyond the first scan batch.
  const partial = (age, rate_limits) => ({
    timestamp: at(age).toISOString(), type: 'event_msg', payload: { type: 'rate_limit', rate_limits },
  });
  const weekly = used_percent => ({ used_percent, window_minutes: 10080, resets_at: Math.floor(now / 1000) + 259200 });
  const stale = writeThread(40, [
    partial(120, { ...limits('retain', 15), secondary: weekly(30) }),
    partial(1, { limit_id: 'premium', primary: null, secondary: null, credits: { has_credits: false, balance: '0' } }),
  ]);
  writeThread(41, [record(5, 'retain', 100)]);
  writeThread(42, [partial(4, { limit_id: 'retain', primary: null, secondary: weekly(55) })]);
  const latest = await findLatestAccountRateLimits([stale], 'retain');
  assert.deepEqual(latest.observedAt, at(1));
  assert.equal(latest.limits.credits.balance, '0');
  assert.equal(latest.limits.primary.used_percent, 100);
  assert.equal(latest.limits.primary.windowObservedAtMs, at(5).getTime());
  assert.equal(latest.limits.secondary.used_percent, 55);
  assert.deepEqual(latestWindowObservedAt(latest.limits, latest.observedAt), at(4));
  const parser = new RolloutParser();
  parser.setRolloutPath(stale);
  const session = await parser.parse();
  const account = { limits: limits('retain', 100), observedAt: at(5) };
  const selected = selectRateLimits(session.rateLimits, session.rateLimitsAt, account);
  assert.equal(selected.limits.primary.used_percent, 100);
  assert.equal(selected.limits.secondary.windowObservedAtMs, at(120).getTime());
  assert.equal(selected.limits.credits.balance, '0');
  assert.deepEqual(selectRateLimits(account.limits, account.observedAt, {
    limits: session.rateLimits, observedAt: session.rateLimitsAt,
  }).limits, selected.limits);
  for (let index = 0; index < 2; index++) {
    const hud = new AccountQuota('test-retained', () => stale);
    hud.read(session.rateLimits, session.rateLimitsAt);
    await hud.refresh();
    const reading = hud.read(session.rateLimits, session.rateLimitsAt).reading;
    assert.deepEqual(reading.limits, latest.limits, 'shared snapshots preserve the time of each window');
  }
  console.log('test-quota-pools: PASS (pools, partial windows and credit observations across HUDs)');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
