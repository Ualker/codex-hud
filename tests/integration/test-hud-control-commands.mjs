import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { until, withNativeWrapper } from '../helpers/native-wrapper-fixture.mjs';

await withNativeWrapper(async ({ root, checkout, dir, env, tmux, option, snapshot, pane, sessions, control, launch }) => {
  tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'unrelated', 'exec sleep 120');
  const a = await launch(), b = await launch();
  const before = sessions();
  const one = a.observer().pid, two = b.observer().pid;
  const unchanged = () => {
    assert.deepEqual(sessions(), before);
    assert.equal(a.observer().pid, one);
    assert.equal(b.observer().pid, two);
    a.assertIntact();
    b.assertIntact();
  };

  // Sibling sessions share a working directory and a Codex data home.
  for (const command of ['--kill', '--panel', '--details', '--reload']) {
    assert.match(control([command], env, 1), /Multiple sessions/);
    for (const invalid of [a.session.slice(0, -1), '%990712', 'unrelated', 'codex-hud-*']) {
      assert.match(control([command, '--target', invalid], env, 1), /No exact codex-hud/);
    }
    assert.match(control([command, '--target', a.main, '--target=' + b.session], env, 1), /only be specified once/);
    assert.match(control([command, '--target'], env, 1), /requires a session name/);
  }
  for (const command of ['--switch', '--toggle-mode', '--cycle-details']) {
    assert.match(control([command], env, 1), /--panel or --details/);
  }
  assert.match(control(['--migrate'], env, 1), /--target/);
  for (const flag of ['--all', '--all-dirs', '--outdated']) {
    assert.match(control(['--migrate', flag], env, 1), /does not support/);
  }
  // A prebuilt checkout can have no cache directory, even with a live observer.
  const cache = path.join(checkout, '.cache');
  if (fs.existsSync(cache)) fs.renameSync(cache, path.join(root, 'previous-cache'));
  assert.match(control(['--migrate', '--target', b.session, '--dry-run'], env, 1), /Already migrated/);
  assert.equal(fs.existsSync(cache), false, 'a migration preview must not create the cache');
  assert.match(control(['--migrate', '--target', a.main], env, 1), /Already migrated/);
  assert.ok(fs.statSync(path.join(cache, 'statusline.lock')).isFile());
  for (const flags of [['--all', '--all-dirs'], ['--all-dirs', '--target', a.main], ['--all', '--target', b.main]]) {
    assert.match(control(['--reload', ...flags], env, 1), /cannot be combined/);
  }
  unchanged();

  const here = { ...env, TMUX: pane(a.main, '#{socket_path}') + ',0,0', TMUX_PANE: a.main };
  const preview = (...args) => control(['--reload', '--dry-run', ...args], here);
  const current = preview();
  assert.ok(current.includes(a.session) && !current.includes(b.session));
  assert.ok(preview('--target=' + b.main).includes(b.session));
  assert.ok(preview('--target', b.session).includes(b.session));
  assert.match(preview('--all'), /2 would reload, 0 failed, 0 skipped/);
  unchanged();

  // Neither a recycled PID nor another channel in the same data home may
  // authorize the request. No process-table guess or signal is sufficient.
  const binding = snapshot(a.session, 'bound');
  const replace = (key, value) => tmux('set-option', '-t', a.session, '@codex_hud_' + key, value);
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64');
  replace('bound', encode({ ...binding, ownerStartedAt: binding.ownerStartedAt - 5000 }));
  assert.match(control(['--reload', '--dry-run'], here, 1), /Observer process generation changed/);
  replace('bound', encode(binding));
  const channel = target => pane(target, '#{@codex_hud_channel}');
  const aChannel = channel(a.main);
  tmux('set-option', '-p', '-t', a.main, '@codex_hud_channel', channel(b.main));
  assert.match(control(['--kill'], here, 1), /Cannot verify/);
  assert.match(control(['--reload', '--dry-run'], here, 1), /did not confirm/);
  tmux('set-option', '-p', '-t', a.main, '@codex_hud_channel', aChannel);
  unchanged();

  // Repeated abnormal termination is supervised. A new generation must
  // advertise a fresh channel before control requests can succeed again.
  process.kill(one, 'SIGKILL');
  await until(() => {
    const live = a.diagnostics();
    return live?.pid !== one && live?.binding.awaitingSessionId && channel(a.main) &&
      channel(a.main) !== aChannel && snapshot(a.session, 'bound')?.ownerPid === live.pid;
  }, 'observer did not recover after a crash');
  assert.equal(fs.existsSync('/tmp/codex-hud-panels-' + process.getuid() + '/' + aChannel + '.sock'), false);
  a.assertIntact();
  assert.ok(preview().includes(a.session));
  assert.equal(b.observer().pid, two);

  // Change the generation between the successful socket proof and tmux's
  // guarded kill command. Mutate this fixture's channel in the command queue.
  const raceBin = dir('race');
  const currentChannel = channel(a.main);
  fs.writeFileSync(path.join(raceBin, 'tmux'), `#!/bin/sh
PATH="\${PATH#*:}"
export PATH
if [ "$1" = if-shell ] && printf %s "$*" | grep -q kill-session; then
  tmux set-option -p -t "$VICTIM" @codex_hud_channel 0123456789abcdef0123456789abcdef
fi
exec tmux "$@"
`, { mode: 0o755 });
  const race = { ...here, VICTIM: a.main, PATH: raceBin + path.delimiter + env.PATH };
  assert.match(control(['--kill'], race, 1), /Could not close the original session/);
  assert.equal(channel(a.main), '0123456789abcdef0123456789abcdef');
  tmux('set-option', '-p', '-t', a.main, '@codex_hud_channel', currentChannel);
  a.assertIntact();
  assert.match(control(['--kill'], here), /Killed session/);
  assert.deepEqual(sessions(), before.filter(s => s !== a.session));
  b.assertIntact();

  // A pane respawn keeps its tmux ID and session options. It does not
  // inherit the right to receive a popup, a replacement observer or a kill.
  const marker = path.join(root, 'repurposed');
  tmux('respawn-pane', '-k', '-t', b.main, 'touch ' + marker + ' && exec sleep 120');
  await until(() => fs.existsSync(marker), 'repurposed pane did not start');
  const pid = pane(b.main, '#{pane_pid}');
  for (const command of ['--panel', '--details', '--reload', '--kill']) {
    assert.match(control([command, '--target', b.main], env, 1), /No native HUD|No fresh observer|Cannot verify/);
    assert.equal(pane(b.main, '#{pane_pid}'), pid);
  }
  assert.ok(sessions().includes('unrelated'));
});
console.log('test-hud-control-commands: PASS (resolution, generation, supervised recovery and safe kill)');
