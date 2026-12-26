import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { rateLimitNotificationScope } from '../../dist/notify.js';
const exec = promisify(execFile);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-notify-many-'));
const module = new URL('../../dist/notify.js', import.meta.url).href;
const run = async (scope, command = 'test') => {
  const { stdout } = await exec(process.execPath, ['--input-type=module', '-e', `
    import { HudNotifier } from ${JSON.stringify(module)};
    const context = {cwd: '/', quotaScope: ${JSON.stringify(scope)}};
    const quiet = {'approval-needed':false,'limit-reached':false,'turn-completed':false,'turn-failed':false,'turn-interrupted':false};
    const notifier = new HudNotifier({command: ${JSON.stringify(command)}, runCommand:async()=>console.log('sent')});
    notifier.observe(quiet, context);
    notifier.observe({...quiet,'limit-reached':true}, context);
  `], { env: { ...process.env, HOME: root, XDG_STATE_HOME: path.join(root, 'state'), CODEX_HUD_LOG_FILE: 'off' } });
  return stdout.trim();
};
try {
  assert.equal((await Promise.all(Array.from({ length: 8 }, () => run('account-a/window-1')))).filter(Boolean).length, 1);
  assert.equal(await run('account-a/window-1'), '', 'restart does not repeat a claimed window');
  assert.equal(await run('account-a/window-2'), 'sent', 'a new window notifies');
  assert.equal(await run('account-b/window-1'), 'sent', 'accounts remain independent');
  assert.equal(await run('account-a/window-1', 'another-destination'), 'sent', 'notification destinations remain independent');
  assert.notEqual(rateLimitNotificationScope('account-a', undefined, 0), rateLimitNotificationScope('account-a', undefined, 86400000), 'windowless claims expire by day');
  const dated = { primary: { resets_at: 100000 } };
  assert.equal(rateLimitNotificationScope('account-a', dated, 0), rateLimitNotificationScope('account-a', dated, 86400000), 'known windows retain their scope across days');

  const jitter = second => rateLimitNotificationScope('account-a', {
    limit_id: 'codex', rate_limit_reached_type: 'five_hour',
    primary: { used_percent: 100, window_minutes: 300, resets_at: 2_000_000_040 + second },
  });
  const race = await Promise.all(Array.from({ length: 8 }, (_, i) => run(jitter(29 + i % 2))));
  assert.equal(race.filter(Boolean).length, 1, 'one delivery even across a rounding boundary');
  assert.equal(await run(jitter(31)), '', 'two seconds of reset jitter survive restart');
  assert.equal(await run(jitter(29 + 18000)), 'sent', 'the next block is independent');

  // Verify stale quota-notify-*.json files older than 7 days are pruned while
  // recent files and unrelated state files are preserved.
  const stateDir = process.platform === 'darwin'
    ? path.join(root, 'Library', 'Application Support', 'codex-hud')
    : path.join(root, 'state', 'codex-hud');
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const staleByAt = path.join(stateDir, 'quota-notify-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.json');
  const staleByMtime = path.join(stateDir, 'quota-notify-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.json');
  const freshFile = path.join(stateDir, 'quota-notify-cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc.json');
  const unrelatedFile = path.join(stateDir, 'other-state.json');
  const eightDaysAgoMs = Date.now() - 8 * 24 * 60 * 60_000;
  const eightDaysAgoSec = eightDaysAgoMs / 1000;
  fs.writeFileSync(staleByAt, JSON.stringify({ at: eightDaysAgoMs }), { mode: 0o600 });
  fs.writeFileSync(staleByMtime, '{}', { mode: 0o600 });
  fs.utimesSync(staleByMtime, eightDaysAgoSec, eightDaysAgoSec);
  fs.writeFileSync(freshFile, JSON.stringify({ at: Date.now() }), { mode: 0o600 });
  fs.writeFileSync(unrelatedFile, JSON.stringify({ keep: true }), { mode: 0o600 });
  assert.equal(await run('account-prune/window-1'), 'sent');
  assert.equal(fs.existsSync(staleByAt), false, 'stale quota-notify file (by at timestamp) is pruned');
  assert.equal(fs.existsSync(staleByMtime), false, 'stale quota-notify file (by mtime) is pruned');
  assert.equal(fs.existsSync(freshFile), true, 'fresh quota-notify file is retained');
  assert.equal(fs.existsSync(unrelatedFile), true, 'unrelated state files are never pruned');

  console.log('test-quota-notify-multiprocess: PASS');
} finally { fs.rmSync(root, { recursive: true, force: true }); }
