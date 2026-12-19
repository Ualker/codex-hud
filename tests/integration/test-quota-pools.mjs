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
delete process.env.TMUX;
delete process.env.CODEX_SESSIONS_PATH;
const { AccountQuota } = await import('../../dist/collectors/account-quota.js');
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
  const bound = writeThread(0, [record(120, 'codex', 10)]);
  writeThread(1, [record(60, 'codex', 98), record(55, 'alternate', 15)]);
  // The first 32 files all belong to another pool. Neither its newest
  // timestamp nor the default unscoped tail-read budget can hide our pool.
  const otherFiles = Array.from({ length: 32 }, (_, i) => writeThread(i + 2, [record((32 - i) / 10, 'alternate', 20)]));
  assert.equal((await findLatestAccountRateLimits()).limits.limit_id, 'alternate');
  const quota = new AccountQuota('test', () => bound);
  await quota.refresh();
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
