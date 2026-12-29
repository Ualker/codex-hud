import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { gone, until, withNativeWrapper } from '../helpers/native-wrapper-fixture.mjs';

await withNativeWrapper(async ({ env, checkout, dir, tmux, option, pane, sessions, launch, start }) => {
  const project = dir('project');
  const second = dir('second 副本');
  fs.cpSync(checkout, second, { recursive: true, verbatimSymlinks: true });
  env.CODEX_HUD_BIND_TOGGLE = 'auto';
  tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'bootstrap', 'exec sleep 180');
  const run = (root, command, args = [], expected = 0) => {
    const result = spawnSync(path.join(root, 'bin', command), args, {
      cwd: project, env, encoding: 'utf8', stdio: 'pipe', timeout: 30_000,
    });
    if (result.error) throw result.error;
    const output = result.stdout + result.stderr;
    assert.equal(result.status, expected, output);
    return output;
  };
  const key = letter => tmux('list-keys', '-T', 'prefix').split('\n')
    .find(row => new RegExp('^bind-key\\s+(?:-r\\s+)?-T\\s+prefix\\s+' + letter + '\\s').test(row));
  const attached = session => pane(session + ':', '#{session_attached}') === '1';
  const original = async installation => {
    const host = await launch({ installation, cwd: project });
    const { main, session, codex, diagnostics } = host;
    const { pid, parentPid } = diagnostics();
    const mainState = () => pane(main, '#{pane_pid}|#{pane_dead}|#{pane_start_command}');
    const before = mainState();
    assert.equal(option(session, 'root'), installation);
    assert.equal(diagnostics().build.root, installation);
    const checkMain = () => {
      assert.equal(mainState(), before, 'the shell and CLI command must survive');
      assert.equal(gone(codex.pid), false);
    };
    const retired = async () => {
      await until(() => gone(pid) && gone(parentPid), 'observer and supervisor must both exit');
      assert.equal(option(session, 'unmanaged'), '1');
      for (const name of ['main_pane', 'layout', 'root', 'namespace', 'cwd', 'settings', 'bound', 'diagnostics']) {
        assert.equal(option(session, name), '', 'uninstall clears ' + name);
      }
      assert.equal(pane(main, '#{@codex_hud_supervisor}#{@codex_hud_channel}#{@codex_hud_main_pid}'), '');
      checkMain();
    };
    return { ...host, pid, checkMain, retired };
  };

  tmux('bind-key', '-T', 'prefix', 'N', 'display-message', 'my key #{@codex_hud_channel}');
  const userN = key('N');
  const a = await original(checkout);
  const b = await original(second);
  const sharedKeys = [key('H'), key('S')];
  for (const line of sharedKeys) assert.match(line, /codex_hud_channel.*display-popup.*panel\/client\.js/);
  const hook = () => tmux('show-hooks', '-t', a.session, 'client-resized');
  tmux('set-hook', '-t', a.session, 'client-resized[23]', 'display-message user-hook');
  const userHook = hook();
  assert.match(userHook, /user-hook/);
  assert.doesNotMatch(userHook, /codex-hud-resize/);

  const preview = run(second, 'codex-hud-uninstall', ['--dry-run']);
  assert.ok(preview.includes('Would stop the HUD observer in ' + b.session), preview);
  assert.ok(!preview.includes(a.session), preview);
  assert.doesNotMatch(preview, /Prefix\+[HS]/, 'another checkout still depends on the keys');
  assert.ok(!fs.existsSync(path.join(env.HOME, '.codex-hud-backup-aliases.lock')));
  for (const host of [a, b]) {
    assert.equal(host.diagnostics().pid, host.pid);
    host.assertIntact();
    host.checkMain();
  }

  // Attaching through another checkout can select the existing session.
  // It must not adopt the observer, rewrite the root, or add a new CLI.
  tmux('detach-client', '-s', '=' + a.session);
  await until(() => !attached(a.session), 'detach original client');
  const before = sessions();
  const other = start(['--attach'], env, project, second);
  await until(() => {
    assert.equal(other.exitCode, null, other.output);
    return attached(a.session);
  }, 'other installation attaches existing session');
  assert.deepEqual(sessions(), before);
  assert.equal(option(a.session, 'root'), checkout);
  for (const flags of [['--dry-run'], []]) {
    assert.match(run(second, 'codex-hud', ['--reload', '--target', a.session, ...flags], 1),
      /different checkout or Codex home/);
  }
  assert.equal(a.diagnostics().pid, a.pid);
  a.assertIntact();
  a.checkMain();

  // Spoofing the session marker cannot authorize a different installation.
  // The observer itself attests its original build location.
  tmux('set-option', '-t', a.session, '@codex_hud_root', second);
  const mixed = run(second, 'codex-hud-uninstall', ['--dry-run']);
  assert.ok(mixed.includes('Keeping ' + a.session), mixed);
  assert.ok(mixed.includes('Would stop the HUD observer in ' + b.session), mixed);
  assert.doesNotMatch(mixed, /Prefix\+[HS]/);
  assert.equal(gone(b.pid), false);
  assert.match(run(second, 'codex-hud', ['--reload', '--target', a.session], 1), /Observer checkout mismatch/);
  const removed = run(second, 'codex-hud-uninstall');
  assert.match(removed, /Stopped HUD observer/);
  assert.match(removed, /Could not confirm its observer stopped/);
  await b.retired();
  assert.equal(a.diagnostics().pid, a.pid);
  assert.equal(gone(a.pid), false);
  a.assertIntact();
  assert.deepEqual([key('H'), key('S')], sharedKeys, 'a remaining checkout still uses shared panel keys');
  assert.equal(key('N'), userN);
  tmux('set-option', '-t', a.session, '@codex_hud_root', checkout);
  const last = run(checkout, 'codex-hud-uninstall', ['--dry-run']);
  assert.match(last, /Prefix\+H/);
  assert.match(last, /Prefix\+S/);
  assert.doesNotMatch(last, /Prefix\+N/);
  assert.deepEqual([key('H'), key('S')], sharedKeys);
  assert.equal(hook(), userHook);
  a.assertIntact();
  assert.match(run(checkout, 'codex-hud-uninstall'), /Stopped HUD observer/);
  await a.retired();
  b.checkMain();
  assert.equal(hook(), userHook);
  assert.equal(key('H'), undefined);
  assert.equal(key('S'), undefined);
  assert.equal(key('N'), userN);
  const listing = run(checkout, 'codex-hud', ['--list']);
  for (const host of [a, b]) {
    assert.ok(!listing.includes(host.session));
    assert.match(run(checkout, 'codex-hud', ['--kill', '--target', host.session], 1), /No exact codex-hud/);
    tmux('detach-client', '-s', '=' + host.session);
  }
  run(checkout, 'codex-hud', ['--kill', '--all']);
  a.checkMain();
  b.checkMain();

  // An independent user key mentioning the HUD is not our binding.
  tmux('bind-key', '-T', 'prefix', 'H', 'display-message', 'my key #{@codex_hud_main_pane}');
  const userH = key('H');
  assert.match(userH, /my key/);
  const retiredSessions = sessions();
  const reattach = start(['--attach', '--no-daemon'], env, project);
  let session, main;
  await until(() => {
    assert.equal(reattach.exitCode, null, reattach.output);
    session = sessions().find(name => !retiredSessions.includes(name));
    main = session && option(session, 'main_pane');
    return main && attached(session) && option(session, 'diagnostics') && pane(main, '#{@codex_hud_channel}');
  }, 'a new session must be created instead of reclaiming either retired shell');
  assert.equal(key('H'), userH);
  assert.equal(option(session, 'keys'), 'S', 'no hint for a user-owned key');
  assert.equal(attached(a.session), false);
  assert.equal(attached(b.session), false);
  // A user program can inherit the same %ID, shell metadata and stale
  // observer options. Neither a reload nor a kill may replace that program.
  const app = path.join(dir('project/dist'), 'index.js');
  fs.writeFileSync(app, 'setTimeout(() => {}, 90000);');
  tmux('respawn-pane', '-k', '-t', main, process.execPath, app);
  const replacement = pane(main, '#{pane_pid}');
  const checkReplacement = () => assert.equal(pane(main, '#{pane_pid}|#{pane_dead}'), replacement + '|0');
  for (const installation of [checkout, second]) {
    assert.match(run(installation, 'codex-hud', ['--reload', '--target', session], 1),
      /No fresh observer diagnostics|different checkout or Codex home/);
    checkReplacement();
  }
  for (const flags of [['--target', session], ['--all']]) {
    assert.match(run(checkout, 'codex-hud', ['--kill', ...flags], 1), /Cannot verify the registered HUD/);
    checkReplacement();
  }
  run(second, 'codex-hud-uninstall');
  assert.equal(option(session, 'main_pane'), main);
  assert.match(run(checkout, 'codex-hud-uninstall'), /Could not confirm its observer stopped/);
  checkReplacement();
  tmux('kill-session', '-t', session);

  // Even a pre-migration split that was closed earlier must never be revived.
  const closed = 'codex-hud-closed';
  const kept = tmux('new-session', '-ds', closed, '-P', '-F', '#{pane_id}', 'exec sleep 90');
  const missing = tmux('split-window', '-d', '-t', kept, '-P', '-F', '#{pane_id}', 'exec sleep 90');
  for (const [name, value] of Object.entries({ root: checkout, pane: missing, main_pane: kept, previous: 'old' })) {
    tmux('set-option', '-t', closed, '@codex_hud_' + name, value);
  }
  tmux('kill-pane', '-t', missing);
  run(checkout, 'codex-hud-uninstall');
  assert.equal(option(closed, 'unmanaged'), '1');
  assert.equal(option(closed, 'previous'), '');
  assert.equal(pane(kept, '#{pane_dead}|#{window_panes}'), '0|1');
  assert.equal(key('H'), userH);
  assert.equal(key('N'), userN);
  assert.equal(hook(), userHook);
  a.checkMain();
  b.checkMain();
});
console.log('test-hud-checkout-ownership: PASS');
