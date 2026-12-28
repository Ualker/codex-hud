import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { control as request } from '../../dist/panel/endpoint.js';
import { until, withNativeWrapper } from '../helpers/native-wrapper-fixture.mjs';

// An already-running pane shell cannot start another child. Exercise the
// alternate supervisor parent with a real tmux server and the same observer.
await withNativeWrapper(async ({ tmux, pane, launch, control, env }) => {
  tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'unrelated', 'exec sleep 120');
  const a = await launch();
  const main = a.main;
  const read = key => pane(main, '#{@codex_hud_' + key + '}');
  const token = randomBytes(16).toString('hex');
  const bind = value => tmux('set-option', '-p', '-t', main, '@codex_hud_job', value);
  const pid = pane(main, '#{pane_pid}');
  const server = Number(pane(main, '#{pid}'));
  const original = a.diagnostics().pid;
  await request(read('channel'), 'stop', main, original);
  await until(() => !read('supervisor') && !read('channel'), 'old observer still owns the pane');
  bind(token);
  tmux('run-shell', '-b', '-t', main,
    'exec /bin/bash #{q:@codex_hud_root}/bin/codex-hud-observer --adopt ' + main + ' ' + pid + ' ' + token);
  await until(() => {
    const d = a.diagnostics();
    return d?.pid !== original && d?.binding?.awaitingSessionId && d?.job?.token === token &&
      d.job.server === server && !!read('channel');
  }, 'tmux job did not publish a verified observer');
  a.assertIntact();
  const observer = a.diagnostics().pid;
  const supervisor = read('supervisor');
  const strict = ['--doctor', '--strict', '--json'];
  assert.equal(JSON.parse(control(strict)).strict.ok, true);
  bind('a'.repeat(32));
  assert.equal(JSON.parse(control(strict, env, 1)).strict.ok, false);
  assert.match(control(['--reload', '--target', main], env, 1), /No fresh observer/);
  assert.equal(a.diagnostics().pid, observer);
  bind(token);
  const inherited = pane(main, '#{status-right}');
  tmux('set-option', '-p', '-t', main, '@codex_hud_compact', 'HUD CTX -');
  tmux('set-option', '-t', main, 'status-right', '#{@codex_hud_compact}');
  assert.match(control(['--reload', '--target', main]), /Reloaded observer/);
  assert.equal(pane(main, '#{status-right}'), inherited);
  assert.equal(read('compact'), '');
  assert.equal(read('job'), token);
  assert.equal(read('supervisor'), supervisor);
  assert.notEqual(a.diagnostics().pid, observer);
  assert.equal(JSON.parse(control(strict)).strict.ok, true);
  a.assertIntact();
  tmux('set-option', '-p', '-t', main, '@codex_hud_compact', 'HUD CTX -');
  tmux('set-option', '-t', main, 'status-right', 'personal');
  await request(read('channel'), 'stop', main, a.diagnostics().pid);
  await until(() => !read('job') && !read('supervisor') && !read('channel'), 'job registration survived stop');
  assert.equal(pane(main, '#{status-right}'), 'personal');
  assert.equal(read('compact'), '');
  process.kill(a.codex.pid, 0);
});
console.log('test-adopted-observer: PASS (tmux owner, token, strict diagnostics, reload and retirement)');
