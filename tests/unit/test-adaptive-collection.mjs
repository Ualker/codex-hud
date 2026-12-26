import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { planCadence, DEEP_IDLE_AFTER_MS, PROJECT_DEEP_IDLE_MS, PROJECT_STALE_MS } from '../../dist/utils/idle-policy.js';

const start = Date.now();
const plan = (idle, hasActiveWork = false) => planCadence({
  nowMs: start + idle, lastActivityMs: start, hasActiveWork, bound: true, overviewVisible: false, gitIsRepo: true,
});
assert.equal(plan(0, true).rolloutPollMs, 250);
assert.equal(plan(-1).idleForMs, 0);
assert.equal(plan(-1).rolloutPollMs, 500);
assert.equal(plan(30_000).rolloutPollMs, 1500);
const asleep = plan(DEEP_IDLE_AFTER_MS + 10_000);
assert.equal(asleep.rolloutPollMs, 4000);
assert.ok(PROJECT_STALE_MS >= PROJECT_DEEP_IDLE_MS + asleep.renderMs);
assert.equal(plan(DEEP_IDLE_AFTER_MS, true).rolloutPollMs, 250);

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hud-cadence-')));
Object.assign(process.env, { HOME: home, CODEX_HOME: home, CODEX_SESSIONS_PATH: path.join(home, 'sessions'),
  XDG_STATE_HOME: path.join(home, 'state'), CHOKIDAR_USEPOLLING: '1' });
delete process.env.CHOKIDAR_INTERVAL;
fs.mkdirSync(process.env.CODEX_SESSIONS_PATH);
const { HudFileWatcher } = await import('../../dist/collectors/file-watcher.js');
const { AccountQuota, ACCOUNT_LIMITS_INTERVAL_MS } = await import('../../dist/collectors/account-quota.js');
const watcher = new HudFileWatcher();
const realNow = Date.now;
const events = [];
const file = path.join(process.env.CODEX_SESSIONS_PATH, 'root.jsonl');
async function waitFor(expected) {
  for (let i = 0; events.length === 0 && i < 150; i++) await pause(20);
  assert.deepEqual(events.splice(0), [[file, expected]]);
}
try {
  fs.writeFileSync(file, 'first');
  watcher.onRolloutChange((file, event) => events.push([file, event]));
  watcher.setRolloutPath(file);
  watcher.setRolloutPollMs(asleep.rolloutPollMs);
  assert.equal(watcher.getDiagnostics().pollMs, 4000);
  await pause(100);
  fs.appendFileSync(file, ' more');
  watcher.setRolloutPollMs(25);
  await waitFor('change');
  fs.writeFileSync(file + '.new', 'first more');
  fs.renameSync(file + '.new', file);
  await waitFor('change');
  fs.unlinkSync(file);
  await waitFor('unlink');
  fs.writeFileSync(file, 'new');
  await waitFor('add');
  await watcher.stop();
  process.env.CHOKIDAR_INTERVAL = '217';
  const fixed = new HudFileWatcher();
  fixed.setRolloutPollMs(4000);
  assert.equal(fixed.getDiagnostics().pollMs, 217);
  await fixed.stop();

  // The next tick is measured from the start of the previous scan. A
  // delayed completion must not turn a one-minute quota scan into two.
  let clock = start;
  Date.now = () => clock;
  const id = '01a0e6ac-2c67-7550-aa6a-112ce7bfc2fe';
  const timestamp = new Date(clock).toISOString();
  fs.writeFileSync(file, JSON.stringify({ timestamp, type: 'session_meta',
    payload: { id, timestamp, cwd: home, source: 'cli' } }) + '\n');
  function append(percent) {
    fs.appendFileSync(file, JSON.stringify({ type: 'event_msg', timestamp: new Date(clock).toISOString(),
      payload: { type: 'token_count', info: { model_context_window: 258400 }, rate_limits: {
        limit_id: 'codex', primary: { used_percent: percent, window_minutes: 300, resets_at: Math.floor(start / 1000) + 10000 },
      } } }) + '\n');
    fs.utimesSync(file, new Date(clock), new Date(clock));
  }
  let reads = 0;
  const quota = new AccountQuota('cadence', () => { reads++; clock += 300; return file; });
  append(13);
  const first = await Promise.all([quota.refresh(), quota.refresh()]);
  assert.equal(first[0]?.limits.primary.used_percent, 13);
  assert.equal(reads, 1);
  clock = start + ACCOUNT_LIMITS_INTERVAL_MS;
  append(42);
  assert.equal((await quota.refresh())?.limits.primary.used_percent, 42);
  assert.equal(reads, 2);
} finally {
  Date.now = realNow;
  await watcher.stop();
  fs.rmSync(home, { recursive: true, force: true });
}
console.log('test-adaptive-collection: PASS');
