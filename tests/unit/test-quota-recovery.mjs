import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { test, after } from 'node:test';
import { rateLimitAlertKind, retainRateLimitWindows } from '../../dist/collectors/rate-limit-windows.js';
import { HudNotifier } from '../../dist/notify.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-quota-recovery-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
process.env.CODEX_HOME = fs.realpathSync(root);
delete process.env.CODEX_SESSIONS_PATH;
delete process.env.TMUX;
const { findLatestAccountRateLimits, selectRateLimits } = await import('../../dist/collectors/account-limits.js');
const now = Date.now();
const date = new Date(now);
const dir = path.join(process.env.CODEX_HOME, 'sessions', String(date.getFullYear()),
  String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0'));
fs.mkdirSync(dir, { recursive: true });
const primary = { window_minutes: 300, used_percent: 100, resets_at: Math.floor(now / 1000) + 1800 };
const hourly = { limit_id: 'codex', primary, rate_limit_reached_type: 'five_hour' };
const row = (type, payload, timestamp) => JSON.stringify({ type, timestamp, payload }) + '\n';
function writeLog(index, limits, tailLength) {
  const timestamp = new Date(now - 1000 * index).toISOString();
  const id = '00000000-0000-0000-0000-' + String(index).padStart(12, '0');
  const file = path.join(dir, 'rollout-' + timestamp.slice(0, 19).replace(/:/g, '-') + '-' + id + '.jsonl');
  const header = row('session_meta', { id, timestamp, cwd: root, source: 'cli', originator: 'codex-tui' }, timestamp);
  const quota = row('event_msg', { type: 'token_count', rate_limits: limits }, timestamp);
  const fill = n => row('response_item', { type: 'message', role: 'assistant', content: 'x'.repeat(n) }, timestamp);
  fs.writeFileSync(file, header + quota + (tailLength ? fill(tailLength - Buffer.byteLength(quota + fill(0))) : ''));
  const modified = new Date(now - 1000 * index + 50);
  fs.utimesSync(file, modified, modified);
  return file;
}

test('only the corresponding window can release an explicit exhaustion', () => {
  const weekly = { limit_id: 'codex', rate_limit_reached_type: 'weekly' };
  const saved = retainRateLimitWindows({ primary: { ...primary, used_percent: 15 } }, weekly, now, now - 1000);
  const later = primary.resets_at * 1000 + 1;
  assert.equal(rateLimitAlertKind(saved, later), 'reached');
  assert.equal(rateLimitAlertKind({ ...saved, rate_limit_reached_type: 'secondary' }, later), 'reached');
  assert.equal(rateLimitAlertKind(hourly, later), null);
});

test('a missing reset cannot make an old named alert permanent or allow credits to extend it', () => {
  for (const [type, minutes] of [['weekly', 10080], ['five_hour', 300]]) {
    const until = now + minutes * 60000;
    const alert = { limit_id: 'codex', rate_limit_reached_type: type };
    const first = retainRateLimitWindows(null, alert, now);
    const credits = { limit_id: 'premium', credits: { has_credits: true } };
    const later = retainRateLimitWindows(first, credits, until - 1, now);
    for (const limits of [first, later]) {
      assert.equal(rateLimitAlertKind(limits, until - 1), 'reached');
      assert.equal(rateLimitAlertKind(limits, until), null);
    }
    const expired = retainRateLimitWindows(later, credits, until, until - 1);
    assert.equal(expired.rate_limit_reached_type, undefined);
    assert.equal(rateLimitAlertKind(expired, until + 1), null);
    const known = { ...first, primary: { window_minutes: minutes, used_percent: 100, resets_at: until / 1000 + 5 } };
    assert.equal(rateLimitAlertKind(known, until + 1), 'reached', 'a real reset always takes precedence');
    assert.equal(rateLimitAlertKind(known, until + 5000), null);
    const sparse = retainRateLimitWindows({ ...alert,
      secondary: { window_minutes: minutes, resets_at: primary.resets_at } }, credits, now + 1000, now);
    assert.equal(rateLimitAlertKind(sparse, primary.resets_at * 1000), null,
      'retain a known reset even when no percentage was reported');
    const undated = retainRateLimitWindows({ ...alert, rate_limit_reached_type: 'primary',
      primary: { window_minutes: minutes, used_percent: 100 } }, credits, now + 1000, now);
    assert.equal(rateLimitAlertKind(undated, until), null, 'an undated slot still has a known maximum duration');
  }
});

test('a named exhaustion survives independent windows and credit updates even without a window to copy', () => {
  const weekly = { limit_id: 'codex', rate_limit_reached_type: 'weekly' };
  const fiveHours = used => ({ limit_id: 'codex', primary: { ...primary, used_percent: used } });
  const sevenDays = { window_minutes: 10080, used_percent: 3, resets_at: primary.resets_at + 60000 };
  const credits = { limit_id: 'premium', credits: { has_credits: true } };
  for (const initial of [undefined, fiveHours(15)]) {
    let limits = retainRateLimitWindows(initial, weekly, now, now - 1000);
    const updates = [credits, fiveHours(16), { ...credits, credits: { has_credits: false } }, fiveHours(17)];
    for (const [i, update] of updates.entries()) {
      limits = retainRateLimitWindows(limits, update, now + i + 1, now + i);
      assert.equal(limits.limit_id, 'codex');
      assert.equal(limits.rate_limit_reached_type, 'weekly');
      assert.equal(limits.reachedObservedAtMs, now, 'a later unrelated event does not re-date an alert');
      assert.equal(rateLimitAlertKind(limits, now + 10), 'reached');
    }
    assert.equal(rateLimitAlertKind(limits, primary.resets_at * 1000), 'reached');
    assert.equal(rateLimitAlertKind(retainRateLimitWindows(limits, {
      limit_id: 'other', primary: sevenDays,
    }, now + 10, now + 4), now + 10), null, 'a different quota pool must never inherit the alert');
    for (const slot of ['primary', 'secondary']) {
      const cleared = retainRateLimitWindows(limits, { limit_id: 'codex', [slot]: sevenDays }, now + 10, now + 4);
      assert.equal(rateLimitAlertKind(cleared, now + 10), null, 'a fresh weekly reading releases its own alert');
    }
  }
});

test('a retained alert and a late file with one window compare their own observation times', () => {
  const weekly = { limit_id: 'codex', rate_limit_reached_type: 'weekly' };
  const reading = { limit_id: 'codex', secondary: { ...primary, window_minutes: 10080, used_percent: 11 } };
  const credit = { limit_id: 'premium', credits: { has_credits: true } };
  const update = (limits, stamp) => retainRateLimitWindows(limits, credit, now + 1000, stamp);
  const read = (earlier, stamp, later) => selectRateLimits(earlier, new Date(stamp),
    { limits: later, observedAt: new Date(now + 1000) }).limits;
  const retained = update(weekly, now);
  assert.equal(rateLimitAlertKind(read(reading, now - 1, retained), now + 2000), 'reached');
  assert.equal(rateLimitAlertKind(read(reading, now + 1, retained), now + 2000), null);
  const stale = read(weekly, now, update(reading, now - 1));
  assert.equal(rateLimitAlertKind(stale, now + 2000), 'reached');
  assert.equal(rateLimitAlertKind(stale, primary.resets_at * 1000), null);
  assert.equal(rateLimitAlertKind(read(weekly, now, update(reading, now + 1)), now + 2000), null);
});

test('account spend controls require an explicit recovery and expire independently from windows', () => {
  const spend = { ...hourly, spend_control_reached: true };
  const credit = { limit_id: 'premium', credits: { has_credits: true }, spend_control_reached: null };
  const partial = retainRateLimitWindows(spend, credit, now + 1, now);
  assert.equal(rateLimitAlertKind(partial, primary.resets_at * 1000), 'reached');
  const cleared = retainRateLimitWindows(partial, { limit_id: 'codex', spend_control_reached: false }, now + 2, now + 1);
  assert.equal(rateLimitAlertKind(cleared, now + 2), 'reached', 'the five-hour alert remains independent');
  assert.equal(rateLimitAlertKind(cleared, primary.resets_at * 1000), null);
  const lifted = { limit_id: 'codex', spend_control_reached: false };
  const staleBlock = retainRateLimitWindows(spend, credit, now + 3, now);
  const staleRecovery = retainRateLimitWindows(lifted, credit, now + 3, now);
  assert.equal(retainRateLimitWindows(lifted, staleBlock, now + 3, now + 1).spend_control_reached, false,
    'a credit-only update in another file cannot revive a released spending control');
  assert.equal(retainRateLimitWindows(spend, staleRecovery, now + 3, now + 1).spend_control_reached, true);
});

test('merging a stale borrowed window cannot revive an old alert over a newer healthy reading', () => {
  const credit = retainRateLimitWindows(hourly, { limit_id: 'premium', credits: { has_credits: true } }, now, now - 90000);
  const healthy = { limit_id: 'codex', primary: { ...primary, used_percent: 5 } };
  const merge = limits => selectRateLimits(healthy, new Date(now - 5000), { limits, observedAt: date }).limits;
  assert.equal(rateLimitAlertKind(merge(credit), now), null);
  const explicit = retainRateLimitWindows(hourly, { rate_limit_reached_type: 'five_hour' }, now, now - 90000);
  assert.equal(rateLimitAlertKind(merge(explicit), now), 'reached');
});

test('a 256 KiB tail aligned exactly at the record includes the complete quota line', async () => {
  for (const extra of [-1, 0, 1]) {
    const file = writeLog(0, hourly, 256 * 1024 + extra);
    const result = await findLatestAccountRateLimits([file], 'codex');
    assert.equal(result?.limits.primary.used_percent, extra > 0 ? undefined : 100, String(extra));
  }
});

test('a missing slot reuses cold files, but observes old files that change and checks the active file', async () => {
  const files = Array.from({ length: 40 }, (_, i) => writeLog(i, hourly));
  const read = () => findLatestAccountRateLimits([files[39]], 'codex');
  await read();
  const openSync = fs.openSync;
  const opened = [];
  fs.openSync = function (file, ...args) {
    if (files.includes(file)) opened.push(file);
    return openSync(file, ...args);
  };
  syncBuiltinESMExports();
  try {
    await read();
    assert.ok(opened.includes(files[39]));
    assert.ok(opened.length <= 7, 'only the newest batch and the active log need content guards');
    writeLog(36, { limit_id: 'codex', secondary: { ...primary, window_minutes: 10080, used_percent: 33 } });
    assert.equal((await read()).limits.secondary.used_percent, 33);
    assert.equal(await findLatestAccountRateLimits([], 'other'), null);
  } finally {
    fs.openSync = openSync;
    syncBuiltinESMExports();
  }
});

test('a full pair without control reuses cold tails, including when alternating pools', async () => {
  const pools = ['busy-one', 'busy-two'];
  const files = new Set(Array.from({ length: 40 }, (_, i) => writeLog(i, {
    limit_id: pools[i % 2], primary: { ...primary, used_percent: 12 + i },
    secondary: { ...primary, window_minutes: 10080, used_percent: 80 }, spend_control_reached: null,
  })));
  const read = pool => findLatestAccountRateLimits([], pool);
  for (const pool of pools) await read(pool);
  const openSync = fs.openSync, open = fsp.open;
  let guards = 0, tails = 0;
  fs.openSync = function(file, ...args) {
    if (files.has(file)) guards++;
    return openSync(file, ...args);
  };
  fsp.open = function(file, ...args) {
    if (files.has(file)) tails++;
    return open(file, ...args);
  };
  syncBuiltinESMExports();
  try {
    for (const pool of pools) assert.equal((await read(pool)).limits.limit_id, pool);
    assert.equal(tails, 0, 'unchanged per-pool tails should not be reopened');
    assert.ok(guards <= 12, 'only the six newest candidates need content guards per scan');
  } finally {
    fs.openSync = openSync;
    fsp.open = open;
    syncBuiltinESMExports();
  }
});

test('a cold file promoted to active can recover the unchanged page behind a long output', async () => {
  const pool = 'promoted';
  const file = writeLog(25, { ...hourly, limit_id: pool });
  fs.appendFileSync(file, row('response_item', { type: 'function_call_output', call_id: 'a',
    output: 'x'.repeat(300000) }, new Date(now - 25000).toISOString()));
  const modified = new Date(now - 24000);
  fs.utimesSync(file, modified, modified);
  assert.equal(await findLatestAccountRateLimits([], pool), null, 'a cold file has only one page');
  assert.equal((await findLatestAccountRateLimits([file], pool)).limits.primary.used_percent, 100);
});

test('approval A, B, A remembers both identities for the entire cooldown', () => {
  const notifier = new HudNotifier({ command: 'test', runCommand: async () => {} });
  const observe = (approvalId, ms) => notifier.observe({ 'approval-needed': Boolean(approvalId) },
    { cwd: root, sessionId: 's', turnId: 't', approvalId }, now + ms);
  observe(undefined, 0);
  assert.deepEqual(observe('a', 1000), ['approval-needed']);
  assert.deepEqual(observe('b', 2000), ['approval-needed']);
  assert.deepEqual(observe('a', 3000), []);
  observe(undefined, 4000);
  assert.deepEqual(observe('a', 301000), ['approval-needed']);
});

test('an inactive walk slightly over capacity must not evict every warm file', async () => {
  // Reuse one real descriptor target for distinct cache keys. Creating 8,200
  // physical files would test directory throughput instead of cache policy.
  const { peekRolloutMetadata } = await import('../../dist/collectors/rollout-discovery.js');
  const { syncInputStats } = await import('../../dist/utils/regular-file.js');
  const file = writeLog(100, hourly);
  const stat = fs.statSync(file);
  const original = fs.openSync;
  const clock = Date.now;
  const prefix = root + '/cache-probe-';
  fs.openSync = function (key, ...args) {
    return original.call(this, typeof key === 'string' && key.startsWith(prefix) ? file : key, ...args);
  };
  syncBuiltinESMExports();
  try {
    const walk = () => {
      const before = syncInputStats().syncOpens;
      for (let i = 0; i < 8200; i++) {
        const data = peekRolloutMetadata(prefix + i, i < 6 ? undefined : stat);
        assert.ok(data?.sessionId);
      }
      return syncInputStats().syncOpens - before;
    };
    assert.equal(walk(), 16400);
    assert.ok(walk() < 150, 'the second scan should check only the hot and overflow paths');
    const probe = () => peekRolloutMetadata(prefix + 500, stat);
    const before = syncInputStats().syncOpens;
    probe();
    assert.equal(syncInputStats().syncOpens, before, 'inactive guards can reuse the latest stat');
    const later = clock() + 301000;
    Date.now = () => later;
    probe();
    assert.equal(syncInputStats().syncOpens, before + 1, 'unchanged cold files still receive periodic content checks');
  } finally {
    fs.openSync = original;
    Date.now = clock;
    syncBuiltinESMExports();
  }
});

test('all 24 reading orders converge on the latest independent window observations', () => {
  const events = [
    hourly,
    { limit_id: 'codex', secondary: { ...primary, window_minutes: 10080, used_percent: 13 } },
    { limit_id: 'codex', primary: { ...primary, used_percent: 5 } },
    { limit_id: 'premium', credits: { has_credits: true } },
  ].map((limits, i) => ({ observedAt: new Date(now + i * 1000), limits }));
  function* orders(rest) {
    if (!rest.length) yield [];
    for (const i of rest) {
      for (const tail of orders(rest.filter(j => j !== i))) yield [i, ...tail];
    }
  }
  for (const order of orders([0, 1, 2, 3])) {
    const { limits, observedAt } = order.map(i => events[i]).reduce((previous, current) =>
      selectRateLimits(previous.limits, previous.observedAt, current));
    assert.deepEqual([limits.limit_id, limits.primary.used_percent, limits.secondary.used_percent,
      rateLimitAlertKind(limits, now + 5000), observedAt.getTime()],
    ['codex', 5, 13, null, now + 3000], order.join(','));
  }
});

test('a large append cannot erase a known reading, refresh its age or transfer it after replacement', async () => {
  const pool = 'long-output';
  const file = writeLog(51, { ...hourly, limit_id: pool });
  writeLog(52, { limit_id: pool, primary: { ...primary, used_percent: 15 } });
  const read = () => findLatestAccountRateLimits([file], pool);
  const first = await read();
  const append = text => fs.appendFileSync(file, text);
  const output = bytes => row('response_item', {
    type: 'function_call_output', call_id: 'large', output: 'x'.repeat(bytes),
  }, new Date(now).toISOString());
  append(output(800000));
  assert.deepEqual(await read(), first, 'a verified append retains the prior time and alert');
  const later = row('event_msg', { type: 'rate_limit',
    rate_limits: { limit_id: pool, primary: { ...primary, used_percent: 20 } } }, new Date(now).toISOString());
  append(later.slice(0, -1));
  assert.deepEqual(await read(), first, 'a final line without a newline is uncommitted');
  append('\n');
  const fresh = await read();
  assert.equal(fresh.limits.primary.used_percent, 20);
  assert.equal(rateLimitAlertKind(fresh.limits, now), null);
  const replacement = file + '.new';
  fs.writeFileSync(replacement, fs.readFileSync(file, 'utf8').split('\n')[0] + '\n' + output(900000));
  fs.renameSync(replacement, file);
  assert.equal((await read()).limits.primary.used_percent, 15, 'a replacement cannot borrow the original reading');
  const cold = writeLog(50, { ...hourly, limit_id: pool });
  fs.appendFileSync(cold, output(270000));
  assert.equal((await read()).limits.primary.used_percent, 100, 'a single output filling the hot tail gets a bounded lookback');
});

test('an independent control behind a full batch survives until an explicit same-pool release', async () => {
  const pool = 'control';
  const pair = { limit_id: pool, primary: { ...primary, used_percent: 15 },
    secondary: { ...primary, window_minutes: 10080, used_percent: 20 }, spend_control_reached: null };
  for (let i = 60; i < 66; i++) writeLog(i, pair);
  writeLog(67, { limit_id: pool, spend_control_reached: true });
  writeLog(59, { limit_id: 'unrelated', spend_control_reached: false });
  const read = () => findLatestAccountRateLimits([], pool);
  const blocked = await read();
  assert.equal(blocked.limits.limit_id, pool);
  assert.equal(blocked.limits.spend_control_reached, true);
  assert.equal(blocked.limits.spendControlObservedAtMs, now - 67000);
  assert.equal(rateLimitAlertKind(blocked.limits, now), 'reached');
  writeLog(66, { limit_id: pool, spend_control_reached: false });
  const clear = await read();
  assert.equal(clear.limits.spend_control_reached, false);
  assert.equal(clear.limits.spendControlObservedAtMs, now - 66000);
  assert.equal(rateLimitAlertKind(clear.limits, now), null);
});

test('an unfinished giant output and pool switches preserve independent cursors', async () => {
  const a = 'pool-a', b = 'pool-b';
  const file = writeLog(80, { ...hourly, limit_id: a, spend_control_reached: true });
  const read = pool => findLatestAccountRateLimits([file], pool);
  const first = await read(a);
  const append = text => fs.appendFileSync(file, text);
  const stamp = new Date(now).toISOString();
  const release = row('event_msg', { type: 'rate_limit', rate_limits: {
    limit_id: b, primary: { ...primary, used_percent: 12 }, spend_control_reached: false,
  } }, stamp);
  append(release + row('response_item', { type: 'function_call_output',
    call_id: 'big', output: 'x'.repeat(310000) }, stamp).slice(0, -4));
  assert.equal((await read(b)).limits.primary.used_percent, 12);
  assert.deepEqual(await read(a), first);
  append('x'.repeat(400000) + '"}}\n');
  for (const scope of [a, b, a, b]) {
    const result = await read(scope);
    assert.equal(result.limits.limit_id, scope);
    assert.equal(result.limits.spend_control_reached, scope === a);
    assert.equal(rateLimitAlertKind(result.limits, now), scope === a ? 'reached' : null);
  }
  const retained = row('event_msg', { type: 'rate_limit', rate_limits: {
    limit_id: a, primary: { ...primary, used_percent: 32 }, spend_control_reached: false,
  } }, stamp);
  append(retained);
  assert.equal((await read(a)).limits.primary.used_percent, 32);
  assert.equal((await read(b)).limits.primary.used_percent, 12);
  fs.truncateSync(file);
  assert.equal(await read(a), null);
  assert.equal(await read(b), null);
});
