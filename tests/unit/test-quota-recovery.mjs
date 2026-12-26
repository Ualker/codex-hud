import assert from 'node:assert/strict';
import fs from 'node:fs';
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
