import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { until, withNativeWrapper } from '../helpers/native-wrapper-fixture.mjs';

await withNativeWrapper(async ({ root, dir, env, tmux, option, snapshot, pane, sessions, control, start, launch }) => {
  Object.assign(env, {
    CODEX_HOME: dir('server-home'), CODEX_SESSIONS_PATH: dir('server-sessions'),
    CODEX_HUD_DETAILS: 'full', NO_COLOR: '1', CODEX_HUD_HYPERLINKS: '1',
  });
  tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'unrelated', 'exec sleep 120');
  for (const key of ['H', 'S']) tmux('unbind-key', '-T', 'prefix', key);
  tmux('set-option', '-s', 'escape-time', '321');
  tmux('set-environment', '-g', 'CMUX_SURFACE_ID', 'server-surface');
  tmux('set-environment', '-g', 'CMUX_WORKSPACE_ID', 'server-workspace');
  tmux('set-environment', '-g', 'CMUX_AGENT_LAUNCH_TEST', 'server-launch');
  const hooks = ['client-resized', 'after-resize-pane'];
  for (const hook of hooks) tmux('set-hook', '-g', hook + '[7]', 'set-option -q @user_global_hook yes');
  const unrelated = pane('unrelated', '#{pane_pid}|#{pane_width}x#{pane_height}');
  const caller = {
    ...env, CODEX_HOME: dir("caller home'one"), CODEX_SESSIONS_PATH: dir('caller-sessions'),
    CODEX_HUD_TMUX_STYLE: 'blue-purple', CODEX_HUD_HIDE_TITLES: '1', CODEX_HUD_HYPERLINKS: '0',
    CODEX_HUD_BIND_TOGGLE: 'auto', CODEX_HUD_ICONS: 'nerd', CODEX_HUD_ASCII: '1',
    CMUX_SURFACE_ID: 'caller-surface', CMUX_AGENT_LAUNCH_TEST: 'caller-launch',
  };
  delete caller.CODEX_HUD_DETAILS;
  delete caller.NO_COLOR;
  const account = path.join(root, 'current-account');
  fs.symlinkSync(caller.CODEX_HOME, account);
  const first = await launch({ caller: { ...caller, CODEX_HOME: account } });
  const { session, main, observer, diagnostics, assertIntact } = first;
  fs.unlinkSync(account);
  fs.symlinkSync(env.CODEX_HOME, account);
  for (const data of [first.codex, observer()]) {
    assert.equal(data.CODEX_HOME, caller.CODEX_HOME);
    assert.equal(data.CODEX_SESSIONS_PATH, caller.CODEX_SESSIONS_PATH);
    assert.equal(data.CMUX_SURFACE_ID, 'caller-surface');
    assert.equal(data.CMUX_WORKSPACE_ID, null);
    assert.equal(data.CMUX_AGENT_LAUNCH_TEST, null);
    assert.equal(data.NO_COLOR, null);
    assert.equal(data.CODEX_HUD_TMUX_STYLE, 'blue-purple');
    assert.equal(data.CODEX_HUD_ICONS, 'nerd');
    assert.equal(data.CODEX_HUD_ASCII, '1');
    assert.equal(data.CODEX_HUD_HIDE_TITLES, '1');
  }
  assert.equal(observer().CODEX_HUD_DETAILS, null);
  assert.equal(observer().CODEX_HUD_HYPERLINKS, '0');
  assert.equal(diagnostics().hideTitles, true);
  assert.equal(tmux('show-options', '-sv', 'escape-time'), '321');
  for (const hook of hooks) tmux('set-hook', '-t', session, hook + '[42]', 'set-option -q @user_local_hook yes');

  // A plain tmux attach can rewrite the environment but cannot change the
  // account running in the main pane or authorize a different home to reload.
  for (const key of ['CODEX_HOME', 'CODEX_SESSIONS_PATH']) tmux('set-environment', '-t', session, key, env[key]);
  assert.equal(option(session, 'data_home'), caller.CODEX_HOME);
  assert.equal(option(session, 'sessions_path'), caller.CODEX_SESSIONS_PATH);
  const reload = ['--reload', '--target', session];
  const initial = observer().pid;
  const saved = option(session, 'settings');
  assert.equal(option(session, 'keys'), 'HS');
  tmux('bind-key', '-T', 'prefix', 'H', 'display-message', 'custom');
  const set = (key, value) => tmux('set-option', '-t', session, '@codex_hud_' + key, value);
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64');
  for (const flags of [[], ['--dry-run']]) {
    assert.match(control([...reload, ...flags], env, 1), /different checkout or Codex home/);
    set('settings', encode({ ...snapshot(session, 'settings'), CODEX_HOME: env.CODEX_HOME }));
    assert.match(control([...reload, ...flags], caller, 1), /Saved Codex data roots changed/);
    set('settings', saved);
    const invalidIcons = { ...caller, CODEX_HUD_ICONS: 'unknown' };
    assert.match(control([...reload, ...flags], invalidIcons, 1), /CODEX_HUD_ICONS must be/);
    // Removing a saved directory leaves its namespace hash unchanged.
    fs.rmdirSync(caller.CODEX_SESSIONS_PATH);
    try {
      assert.match(control([...reload, ...flags], caller, 1), /CODEX_SESSIONS_PATH.*not a directory/);
    } finally {
      fs.mkdirSync(caller.CODEX_SESSIONS_PATH);
    }
    assert.equal(option(session, 'settings'), saved);
    assert.equal(option(session, 'keys'), 'HS');
    assert.equal(observer().pid, initial);
    assertIntact();
  }

  const plain = { ...caller, CODEX_HUD_DETAILS: 'full', NO_COLOR: '1' };
  for (const key of ['CODEX_HUD_TMUX_STYLE', 'CODEX_HUD_HIDE_TITLES', 'CODEX_HUD_HYPERLINKS',
    'CODEX_HUD_ICONS', 'CODEX_HUD_ASCII']) delete plain[key];
  tmux('set-option', '-u', '-t', session, '@codex_hud_hide_titles');
  const replace = (settings, flags = []) => {
    const pid = observer().pid;
    const channel = pane(main, '#{@codex_hud_channel}');
    assert.match(control([...flags, ...reload], settings), /Reloaded observer/);
    assert.notEqual(observer().pid, pid);
    assert.notEqual(pane(main, '#{@codex_hud_channel}'), channel);
    assert.equal(observer().CODEX_HOME, caller.CODEX_HOME);
    assert.equal(observer().CODEX_SESSIONS_PATH, caller.CODEX_SESSIONS_PATH);
    assertIntact();
  };
  assert.match(control([...reload, '--dry-run'], plain), /Would reload/);
  assert.equal(option(session, 'keys'), 'HS', 'preview must not publish shortcut changes');
  replace(plain);
  assert.equal(option(session, 'keys'), 'S', 'reload stops advertising the user-owned key');
  assert.equal(observer().CODEX_HUD_ICONS, 'nerd');
  assert.equal(observer().CODEX_HUD_ASCII, '1');
  assert.equal(diagnostics().terminalStyle.ascii, true);
  assert.ok(!diagnostics().terminalStyle.nerd);
  assert.equal(observer().CODEX_HUD_DETAILS, 'full');
  assert.equal(observer().NO_COLOR, '1');
  assert.equal(observer().CODEX_HUD_HYPERLINKS, '0');
  assert.equal(observer().CODEX_HUD_TMUX_STYLE, 'blue-purple');
  assert.equal(observer().CODEX_HUD_HIDE_TITLES, '1');
  assert.equal(option(session, 'hide_titles'), '1', 'reload restores the private marker from saved settings');

  const visible = { ...caller, CODEX_HUD_HIDE_TITLES: '0', CODEX_HUD_HYPERLINKS: '', NO_COLOR: '',
    CODEX_HUD_NOTIFY_CMD: "printf '%s' 'example\n CODEX_HUD_HIDE_TITLES=1 text'" };
  replace({ ...plain, CODEX_HUD_ICONS: 'nerd' }, ['--tmux-style', 'blue-purple-light']);
  assert.equal(observer().CODEX_HUD_ICONS, 'nerd');
  assert.equal(observer().CODEX_HUD_ASCII, null);
  assert.equal(diagnostics().terminalStyle.ascii, false);
  assert.equal(diagnostics().terminalStyle.nerd, true);
  assert.equal(observer().CODEX_HUD_TMUX_STYLE, 'blue-purple-light');
  const preview = control([...reload, '--dry-run'], visible);
  assert.match(preview, /titles hidden -> visible/);
  assert.doesNotMatch(preview, /printf|example/);
  assert.equal(diagnostics().hideTitles, true);
  replace(visible, ['--tmux-style', 'default']);
  assert.equal(observer().CODEX_HUD_TMUX_STYLE, 'default');
  assert.equal(observer().CODEX_HUD_HIDE_TITLES, '0');
  assert.equal(option(session, 'hide_titles'), '0');
  assert.equal(observer().NO_COLOR, null);
  assert.equal(observer().CODEX_HUD_HYPERLINKS, null);
  assert.equal(diagnostics().hideTitles, false);

  // Live privacy and tool preferences decide whether attachment is safe.
  // A stale marker or saved preference alone cannot certify a private screen.
  const before = sessions();
  const owner = observer().pid;
  tmux('detach-client', '-s', '=' + session);
  set('hide_titles', '1');
  const toolsOff = { ...visible, CODEX_HUD_TOOL_DETAILS: 'off' };
  set('ui', encode({ preferences: { tools: 'off' } }));
  for (const [attempt, reason] of [[caller, /HUD may show titles/], [toolsOff, /HUD may show tool details/]]) {
    assert.match(control(['--attach'], attempt, 1), reason);
    assert.equal(pane(session, '#{session_attached}'), '0');
    assert.equal(option(session, 'attach_owner'), '');
    assert.equal(observer().pid, owner);
  }
  for (const flags of [[], ['--dry-run']]) {
    assert.match(control([...reload, ...flags], caller, 1), /Cannot change title privacy for a running embedded provider/);
    assert.equal(observer().pid, owner);
  }
  replace(toolsOff);
  assert.equal(diagnostics().preferences.tools, 'off');
  const privateOwner = observer().pid;
  tmux('unbind-key', '-T', 'prefix', 'S');
  const attached = start(['--attach'], toolsOff);
  await until(() => {
    assert.equal(attached.exitCode, null, attached.output);
    return pane(session, '#{session_attached}') === '1';
  }, 'reattach after hiding tool details');
  assert.deepEqual(sessions(), before);
  assert.equal(observer().pid, privateOwner, 'reattaching reuses the live observer');
  assert.equal(option(session, 'keys'), '-', 'reattach stops advertising unbound keys');
  assert.match(tmux('list-keys', '-T', 'prefix'), / H +display-message custom/);
  assertIntact();

  const noRoots = { ...caller, CODEX_SESSIONS_PATH: '' };
  delete noRoots.CODEX_HOME;
  delete noRoots.CMUX_SURFACE_ID;
  const second = await launch({ caller: noRoots });
  for (const data of [second.codex, second.observer()]) {
    assert.equal(data.CODEX_HOME, null, 'unset roots do not inherit the server');
    assert.equal(data.CODEX_SESSIONS_PATH, null, 'empty roots mean unset');
    assert.equal(data.CMUX_SURFACE_ID, null);
  }
  assert.notEqual(option(second.session, 'namespace'), option(session, 'namespace'));
  assert.equal(tmux('show-environment', '-g', 'CMUX_SURFACE_ID'), 'CMUX_SURFACE_ID=server-surface');
  assert.equal(tmux('show-environment', '-g', 'CODEX_HOME'), 'CODEX_HOME=' + env.CODEX_HOME);

  // Native sessions leave the whole terminal to Codex across resizes.
  for (const hook of hooks) {
    const global = tmux('show-hooks', '-g', hook);
    const local = tmux('show-hooks', '-t', session, hook);
    assert.match(global, /\[7\].*@user_global_hook/);
    assert.match(local, /\[42\].*@user_local_hook/);
    assert.doesNotMatch(global + local, /codex-hud-resize/);
  }
  for (const [width, height] of [[72, 16], [144, 42]]) {
    tmux('resize-window', '-t', main, '-x', String(width), '-y', String(height));
    tmux('set-hook', '-R', '-t', session, 'client-resized');
    assert.equal(pane(main, '#{pane_width}x#{pane_height}|#{pane_active}|#{window_zoomed_flag}'),
      width + 'x' + height + '|1|0');
    assertIntact();
  }
  assert.equal(pane('unrelated', '#{pane_pid}|#{pane_width}x#{pane_height}'), unrelated);
  assert.equal(tmux('show-options', '-sv', 'escape-time'), '321');
});
console.log('test-wrapper-runtime-isolation: PASS');
