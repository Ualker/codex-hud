import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { publishDiagnostics, useControlClient } from '../helpers/attached-wrapper.mjs';

const repo = fileURLToPath(new URL('../..', import.meta.url));
// Exercise both the pane command and nested tmux resize hooks in a quoted path.
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hr'-")));
const fixture = path.join(root, 'codex-hud');
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(TMUX|CMUX_|CODEX_|XDG_)/.test(key) && !['NO_COLOR', 'FORCE_COLOR'].includes(key)));
const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
const pause = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(predicate, message) {
  const deadline = Date.now() + 15_000;
  do {
    if (predicate()) return;
    await pause();
  } while (Date.now() < deadline);
  assert.fail(message);
}
for (const dir of ['home', 'tmux', 'bin', 'codex-hud/src', 'codex-hud/dist', 'codex-hud/scripts']) {
  fs.mkdirSync(path.join(root, dir), { recursive: true, mode: 0o700 });
}
fs.cpSync(path.join(repo, 'bin'), path.join(fixture, 'bin'), { recursive: true });
for (const file of ['install.sh', 'package-lock.json', 'scripts/build-lock.sh', 'scripts/build-identity.mjs', 'scripts/build.mjs', 'scripts/shell-rc.sh', 'scripts/runtime-dependencies.mjs']) {
  fs.copyFileSync(path.join(repo, file), path.join(fixture, file));
}
fs.symlinkSync(path.join(repo, 'node_modules'), path.join(fixture, 'node_modules'), 'dir');
fs.copyFileSync(path.join(repo, 'package.json'), path.join(fixture, 'package.json'));
fs.mkdirSync(path.join(fixture, 'dist/utils'), { recursive: true });
fs.copyFileSync(path.join(repo, 'dist/namespace.js'), path.join(fixture, 'dist/namespace.js'));
fs.copyFileSync(path.join(repo, 'dist/utils/codex-path.js'), path.join(fixture, 'dist/utils/codex-path.js'));
fs.copyFileSync(path.join(repo, 'dist/utils/diagnostics-contract.js'), path.join(fixture, 'dist/utils/diagnostics-contract.js'));
const recorder = `import fs from 'node:fs';
const names = ['CODEX_HOME', 'CODEX_SESSIONS_PATH', 'CODEX_HUD_DETAILS', 'NO_COLOR', 'CODEX_HUD_TMUX_STYLE', 'CODEX_HUD_HIDE_TITLES',
  'CODEX_HUD_HYPERLINKS', 'CMUX_SURFACE_ID', 'CMUX_WORKSPACE_ID', 'CMUX_AGENT_LAUNCH_TEST'];
fs.writeFileSync(process.env.HUD_TEST_ROOT + '/' + process.env.TMUX_PANE + '.json',
  JSON.stringify({pid: process.pid, ...Object.fromEntries(names.map(k => [k, process.env[k] ?? null]))}));
setInterval(() => {}, 1000);
`;
useControlClient(path.join(root, 'bin'));
fs.writeFileSync(path.join(fixture, 'dist/index.js'), publishDiagnostics + recorder);
fs.writeFileSync(path.join(root, 'main.mjs'), recorder);
fs.writeFileSync(path.join(root, 'bin/codex'),
  `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(path.join(root, 'main.mjs'))}\n`, { mode: 0o755 });
Object.assign(env, {
  HOME: path.join(root, 'home'), SHELL: '/bin/sh', TERM: 'xterm-256color',
  TMUX_TMPDIR: path.join(root, 'tmux'), HUD_TEST_ROOT: root,
  PATH: `${path.join(root, 'bin')}:${env.PATH}`,
  CODEX_HOME: path.join(root, 'server-home'), CODEX_SESSIONS_PATH: path.join(root, 'server-sessions'),
  CODEX_HUD_DETAILS: 'full', NO_COLOR: '1', CODEX_HUD_HYPERLINKS: '1',
});
const tmux = (...args) => execFileSync('tmux', args, { env, encoding: 'utf8', timeout: 10_000 }).trim();
const option = (session, name) => tmux('show-option', '-t', session, '-qv', name);
const paneValue = (pane, format) => tmux('display-message', '-p', '-t', pane, format);
const readPane = (pane) => JSON.parse(fs.readFileSync(path.join(root, `${pane}.json`), 'utf8'));
const children = [];
async function launch(caller) {
  const prior = new Set(tmux('list-sessions', '-F', '#{session_name}').split('\n'));
  const child = spawn(path.join(fixture, 'bin/codex-hud'), ['--new-session'], {
    cwd: fixture, env: caller, stdio: ['pipe', 'pipe', 'pipe'],
  });
  children.push(child);
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  let session;
  await until(() => {
    session = tmux('list-sessions', '-F', '#{session_name}').split('\n')
      .find((name) => !prior.has(name));
    return session;
  }, 'wrapper did not create a session');
  await until(() => {
    const hud = option(session, '@codex_hud_pane');
    const main = option(session, '@codex_hud_main_pane');
    return hud && main && [hud, main].every((pane) => fs.existsSync(path.join(root, `${pane}.json`)));
  }, 'fake Codex and HUD did not start');
  assert.equal(child.exitCode, null, output);
  assert.equal(paneValue(session, '#{session_attached}'), '1', output);
  return { session, hud: option(session, '@codex_hud_pane'), main: option(session, '@codex_hud_main_pane') };
}

try {
  tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'unrelated', 'exec sleep 120');
  tmux('set-option', '-s', 'escape-time', '321');
  tmux('set-environment', '-g', 'CMUX_SURFACE_ID', 'server-surface');
  tmux('set-environment', '-g', 'CMUX_WORKSPACE_ID', 'server-workspace');
  tmux('set-environment', '-g', 'CMUX_AGENT_LAUNCH_TEST', 'server-launch');
  const resizeHooks = ['client-resized', 'after-resize-pane'];
  for (const hook of resizeHooks) tmux('set-hook', '-g', hook + '[7]', 'set-option -q @user_global_hook yes');
  const unrelated = paneValue('unrelated', '#{pane_pid}');
  const caller = { ...env, CODEX_HOME: path.join(root, "caller home'one"),
    CODEX_SESSIONS_PATH: path.join(root, 'caller-sessions'), CODEX_HUD_BIND_TOGGLE: '0',
    CODEX_HUD_TMUX_STYLE: 'blue-purple', CODEX_HUD_HIDE_TITLES: '1', CODEX_HUD_HYPERLINKS: '0',
    CMUX_SURFACE_ID: 'caller-surface', CMUX_AGENT_LAUNCH_TEST: 'caller-launch' };
  delete caller.CODEX_HUD_DETAILS;
  delete caller.NO_COLOR;
  const account = path.join(root, 'current-account');
  fs.mkdirSync(caller.CODEX_HOME);
  fs.mkdirSync(env.CODEX_HOME);
  fs.symlinkSync(caller.CODEX_HOME, account);
  const first = await launch({ ...caller, CODEX_HOME: account });
  fs.unlinkSync(account);
  fs.symlinkSync(env.CODEX_HOME, account);
  assert.equal(option(first.session, '@codex_hud_height_min'), 'auto', 'new sessions use a layout-specific floor');
  for (const pane of [first.main, first.hud]) {
    assert.equal(readPane(pane).CODEX_HOME, caller.CODEX_HOME);
    assert.equal(readPane(pane).CODEX_SESSIONS_PATH, caller.CODEX_SESSIONS_PATH);
    assert.equal(readPane(pane).CMUX_SURFACE_ID, 'caller-surface');
    assert.equal(readPane(pane).CMUX_WORKSPACE_ID, null);
    assert.equal(readPane(pane).CMUX_AGENT_LAUNCH_TEST, null);
  }
  assert.equal(readPane(first.hud).CODEX_HUD_DETAILS, null);
  assert.equal(readPane(first.hud).NO_COLOR, null);
  assert.equal(readPane(first.hud).CODEX_HUD_HYPERLINKS, '0', 'the caller can disable links on an existing server');
  assert.equal(readPane(first.hud).CODEX_HUD_TMUX_STYLE, 'blue-purple');
  assert.equal(readPane(first.hud).CODEX_HUD_HIDE_TITLES, '1');
  assert.equal(tmux('show-options', '-sv', 'escape-time'), '321');

  const mainPid = paneValue(first.main, '#{pane_pid}');
  const oldHudPid = readPane(first.hud).pid;
  // A plain tmux attach can rewrite the environment without moving the
  // already running Codex process to the new client's account.
  for (const key of ['CODEX_HOME', 'CODEX_SESSIONS_PATH']) {
    tmux('set-environment', '-t', first.session, key, env[key]);
  }
  assert.equal(option(first.session, '@codex_hud_data_home'), caller.CODEX_HOME);
  assert.equal(option(first.session, '@codex_hud_sessions_path'), caller.CODEX_SESSIONS_PATH);
  // A legacy session without a pinned root must refuse both preview and
  // replacement when the remaining environment disagrees with registration.
  tmux('set-option', '-u', '-t', first.session, '@codex_hud_data_home');
  for (const flags of [[], ['--dry-run']]) {
    assert.throws(() => execFileSync(path.join(fixture, 'bin/codex-hud'), ['--reload', '--target', first.session, ...flags],
      { cwd: fixture, env: caller, stdio: 'pipe', timeout: 15_000 }), /Saved Codex data roots changed/);
    assert.equal(readPane(first.hud).pid, oldHudPid);
    assert.equal(paneValue(first.main, '#{pane_pid}'), mainPid);
  }
  tmux('set-option', '-t', first.session, '@codex_hud_data_home', caller.CODEX_HOME);
  // The command remains authoritative if an older session lost its marker.
  tmux('set-option', '-u', '-t', first.session, '@codex_hud_hide_titles');
  for (const hook of resizeHooks) tmux('set-hook', '-t', first.session, hook + '[42]', 'set-option -q @user_local_hook yes');
  execFileSync(path.join(fixture, 'bin/codex-hud'), ['--reload', '--target', first.session], {
    cwd: fixture, env: { ...caller, CODEX_HOME: path.join(root, 'different-reload-home'),
      CODEX_SESSIONS_PATH: path.join(root, 'different-reload-sessions'), CODEX_HUD_DETAILS: 'full', NO_COLOR: '1',
      CODEX_HUD_TMUX_STYLE: undefined, CODEX_HUD_HIDE_TITLES: undefined, CODEX_HUD_HYPERLINKS: undefined },
    stdio: 'pipe', timeout: 15_000,
  });
  await until(() => readPane(first.hud).pid !== oldHudPid, 'reload did not replace the HUD');
  assert.equal(readPane(first.hud).CODEX_HOME, caller.CODEX_HOME, 'reload stays with the main Codex data root');
  assert.equal(readPane(first.hud).CODEX_SESSIONS_PATH, caller.CODEX_SESSIONS_PATH);
  assert.equal(readPane(first.hud).CODEX_HUD_DETAILS, 'full');
  assert.equal(readPane(first.hud).NO_COLOR, '1', 'an explicit no-color reload reaches the renderer');
  assert.equal(readPane(first.hud).CODEX_HUD_HYPERLINKS, null, 'reload clears the old server value when unset');
  assert.equal(readPane(first.hud).CODEX_HUD_TMUX_STYLE, 'blue-purple', 'theme survives reload from an unstyled shell');
  assert.equal(readPane(first.hud).CODEX_HUD_HIDE_TITLES, '1', 'a plain reload must not reveal private titles');
  assert.equal(option(first.session, '@codex_hud_hide_titles'), '1', 'rebuild restores the private marker');
  assert.equal(paneValue(first.main, '#{pane_pid}'), mainPid);
  const darkPid = readPane(first.hud).pid;
  execFileSync(path.join(fixture, 'bin/codex-hud'), ['--tmux-style', 'blue-purple-light', '--reload', '--target', first.session], {
    cwd: fixture, env: caller, stdio: 'pipe', timeout: 15_000,
  });
  await until(() => readPane(first.hud).pid !== darkPid, 'light theme reload');
  assert.equal(readPane(first.hud).CODEX_HUD_TMUX_STYLE, 'blue-purple-light');
  assert.equal(option(first.session, '@codex_hud_tmux_style'), 'blue-purple-light');
  assert.match(option(first.session, 'status-style'), /bg=#f2f3fa/i);
  assert.equal(paneValue(first.main, '#{pane_pid}'), mainPid);
  const themedPid = readPane(first.hud).pid;
  execFileSync(path.join(fixture, 'bin/codex-hud'), ['--tmux-style', 'default', '--reload', '--target', first.session], {
    cwd: fixture, env: { ...caller, CODEX_HUD_HIDE_TITLES: '0',
      CODEX_HUD_NOTIFY_CMD: "printf '%s' 'example\n CODEX_HUD_HIDE_TITLES=1 text'" }, stdio: 'pipe', timeout: 15_000,
  });
  await until(() => readPane(first.hud).pid !== themedPid, 'explicit default theme reload');
  for (const hook of resizeHooks) {
    const hooks = tmux('show-hooks', '-t', first.session, hook);
    assert.match(hooks, /\[7\].*@user_global_hook/);
    assert.match(hooks, /\[42\].*@user_local_hook/);
    assert.equal(hooks.split('codex-hud-resize').length - 1, 1, 'reloading twice installs one resize handler');
  }
  assert.equal(readPane(first.hud).CODEX_HUD_TMUX_STYLE, 'default');
  assert.equal(option(first.session, '@codex_hud_tmux_style'), 'default');
  assert.equal(readPane(first.hud).CODEX_HUD_HIDE_TITLES, '0', 'explicit 0 disables title privacy');
  assert.equal(option(first.session, '@codex_hud_hide_titles'), '0', 'a quoted example cannot enable privacy');
  const privacyPreview = execFileSync(path.join(fixture, 'bin/codex-hud'), ['--reload', '--target', first.session, '--dry-run'],
    { cwd: fixture, env: caller, encoding: 'utf8', timeout: 15_000 });
  assert.match(privacyPreview, /titles visible -> hidden/);
  assert.doesNotMatch(privacyPreview, /printf|example/);
  assert.equal(readPane(first.hud).NO_COLOR, null, 'a corrected reload clears both the old command and server color override');

  const attach = (overrides = {}) => spawn(path.join(fixture, 'bin/codex-hud'), ['--attach'],
    { cwd: fixture, env: { ...caller, ...overrides }, stdio: ['pipe', 'ignore', 'pipe'] });
  tmux('detach-client', '-s', '=' + first.session);
  // A stale marker left by a previous attach cannot certify the visible frame.
  tmux('set-option', '-t', first.session, '@codex_hud_hide_titles', '1');
  const refused = attach();
  children.push(refused);
  let message = '';
  refused.stderr.on('data', chunk => { message += chunk; });
  await until(() => refused.exitCode !== null, 'public session must refuse a private attach before showing its screen');
  assert.equal(refused.exitCode, 1);
  assert.match(message, /CODEX_HUD_HIDE_TITLES=1 codex-hud --reload --target/);
  assert.equal(paneValue(first.session, '#{session_attached}'), '0');
  assert.equal(option(first.session, '@codex_hud_attach_owner'), '');
  assert.equal(readPane(first.hud).CODEX_HUD_HIDE_TITLES, '0');
  execFileSync(path.join(fixture, 'bin/codex-hud'), ['--reload', '--target', first.session],
    { cwd: fixture, env: { ...caller, CODEX_HUD_TOOL_DETAILS: 'off' }, stdio: 'pipe', timeout: 15_000 });
  assert.equal(readPane(first.hud).CODEX_HUD_HIDE_TITLES, '1');
  const toolsOff = { CODEX_HUD_TOOL_DETAILS: 'off' };
  const setSnapshot = (key, value) => tmux('set-option', '-t', first.session, '@codex_hud_' + key,
    Buffer.from(JSON.stringify(value)).toString('base64'));
  const diagnostic = JSON.parse(Buffer.from(option(first.session, '@codex_hud_diagnostics'), 'base64'));
  // A t keypress can change the visible detail level between periodic
  // diagnostics. A saved preference alone cannot prove the live frame either.
  for (const [saved, live] of [['full', 'off'], ['off', 'targets'], ['off', 'off']]) {
    setSnapshot('ui', { preferences: { tools: saved } });
    setSnapshot('diagnostics', { ...diagnostic, parentPid: Number(paneValue(first.hud, '#{pane_pid}')),
      updatedAt: new Date(), preferences: { tools: live } });
    const attempt = attach(toolsOff);
    children.push(attempt);
    if (saved === live) break;
    let failure = '';
    attempt.stderr.on('data', data => { failure += data; });
    await until(() => attempt.exitCode !== null, 'private attach accepted visible tool details');
    assert.equal(attempt.exitCode, 1);
    assert.match(failure, /CODEX_HUD_TOOL_DETAILS=off codex-hud --reload --target/);
    assert.equal(paneValue(first.session, '#{session_attached}'), '0');
    assert.equal(option(first.session, '@codex_hud_attach_owner'), '');
  }
  await until(() => paneValue(first.session, '#{session_attached}') === '1', 'private renderer is safe to reattach');

  const noRoots = { ...caller };
  delete noRoots.CODEX_HOME;
  delete noRoots.CMUX_SURFACE_ID;
  noRoots.CODEX_SESSIONS_PATH = '';
  const second = await launch(noRoots);
  for (const pane of [second.main, second.hud]) {
    assert.equal(readPane(pane).CODEX_HOME, null, 'unset roots do not inherit the server');
    assert.equal(readPane(pane).CODEX_SESSIONS_PATH, null, 'empty roots mean unset');
    assert.equal(readPane(pane).CMUX_SURFACE_ID, null, 'ordinary shells do not inherit a cmux surface');
  }
  assert.equal(tmux('show-environment', '-g', 'CMUX_SURFACE_ID'), 'CMUX_SURFACE_ID=server-surface');
  assert.equal(tmux('show-environment', '-g', 'CODEX_HOME'), `CODEX_HOME=${env.CODEX_HOME}`);

  // The real helper hooks run on the private server. Program resizes publish
  // their target first; manual ones must survive both hooks and keep focus.
  tmux('set-option', '-t', first.session, '@codex_hud_fit_height', '5');
  tmux('set-option', '-t', first.session, '@codex_hud_height', '5');
  tmux('resize-pane', '-t', first.hud, '-y', '5');
  await pause(150);
  tmux('select-pane', '-t', first.hud);
  tmux('resize-pane', '-t', first.hud, '-y', '9');
  await until(() => option(first.session, '@codex_hud_manual_height') === '9', 'manual resize was not recorded');
  assert.equal(paneValue(first.hud, '#{pane_height}'), '9');
  assert.equal(paneValue(first.hud, '#{pane_active}'), '1');

  tmux('resize-pane', '-t', first.hud, '-y', '5');
  await until(() => option(first.session, '@codex_hud_manual_height') === '5',
    'dragging back to the old program height must replace the manual override');
  tmux('set-hook', '-R', '-t', first.session, 'client-resized');
  assert.equal(paneValue(first.hud, '#{pane_height}'), '5');
  tmux('resize-pane', '-t', first.hud, '-y', '9');
  await until(() => option(first.session, '@codex_hud_manual_height') === '9', 'second drag was not recorded');
  tmux('set-hook', '-R', '-t', first.session, 'client-resized');
  assert.equal(paneValue(first.hud, '#{pane_height}'), '9');
  assert.equal(paneValue(first.hud, '#{pane_active}'), '1');

  const paneHeightModule = pathToFileURL(path.join(repo, 'dist/collectors/pane-height.js')).href;
  const fit = (rows, observed) => {
    const result = execFileSync(process.execPath, ['--input-type=module', '-e',
      `const {applyPaneHeight} = await import(${JSON.stringify(paneHeightModule)});
       console.log(await applyPaneHeight(${JSON.stringify(first.session)}, ${JSON.stringify(first.hud)}, ${rows}, ${observed}));`],
      { env, encoding: 'utf8', timeout: 10_000 });
    return result.trim();
  };
  assert.equal(fit(7, 5), 'false', 'a frame measured before the drag cannot undo it');
  assert.equal(option(first.session, '@codex_hud_manual_height'), '9');
  assert.equal(paneValue(first.hud, '#{pane_height}'), '9');
  assert.equal(fit(7, 9), 'true');
  await pause(150);
  assert.equal(paneValue(first.hud, '#{pane_height}'), '7');
  assert.equal(option(first.session, '@codex_hud_manual_height'), '', 'changed content clears manual height');
  assert.equal(paneValue(first.hud, '#{pane_active}'), '1', 'content growth also preserves focus');

  const reloadHeight = (height) => {
    execFileSync(path.join(fixture, 'bin/codex-hud'), ['--reload', '--target', first.session], {
      cwd: fixture, env: { ...caller, CODEX_HUD_HEIGHT: height }, stdio: 'pipe', timeout: 15_000,
    });
  };
  reloadHeight('9');
  reloadHeight();
  assert.equal(option(first.session, '@codex_hud_height_adaptive'), '0');
  assert.equal(fit(8, 9), 'false', 'a delayed resize cannot overwrite a new fixed policy');
  assert.equal(option(first.session, '@codex_hud_base_height'), '9', 'plain reload keeps a fixed height');
  assert.equal(paneValue(first.hud, '#{pane_height}'), '9');
  tmux('resize-pane', '-t', first.hud, '-y', '10');
  await until(() => option(first.session, '@codex_hud_manual_height') === '10', 'fixed pane can still be dragged');
  reloadHeight();
  assert.equal(paneValue(first.hud, '#{pane_height}'), '10', 'plain reload respects a manual override');
  assert.equal(option(first.session, '@codex_hud_base_height'), '9', 'manual size does not overwrite fixed policy');
  reloadHeight('7');
  assert.equal(paneValue(first.hud, '#{pane_height}'), '7', 'new explicit height supersedes a drag');
  assert.equal(option(first.session, '@codex_hud_manual_height'), '');
  assert.equal(option(first.session, '@codex_hud_fit_height'), '');
  // Closing just the HUD must not create a second Codex on the next launch.
  const beforeRepair = tmux('list-sessions', '-F', '#{session_id}');
  tmux('detach-client', '-s', '=' + first.session);
  tmux('kill-pane', '-t', first.hud);
  const preview = execFileSync(path.join(fixture, 'bin/codex-hud'), ['--reload', '--target', first.session, '--dry-run'],
    { cwd: fixture, env: caller, encoding: 'utf8', timeout: 15_000 });
  assert.match(preview, /Would restore .*missing HUD/);
  assert.equal(option(first.session, '@codex_hud_pane'), first.hud, 'preview keeps the original registration');
  children.push(attach());
  await until(() => paneValue(first.session, '#{session_attached}') === '1', 'reattach restores the missing split');
  const replacement = option(first.session, '@codex_hud_pane');
  assert.notEqual(replacement, first.hud);
  assert.equal(readPane(replacement).CODEX_HUD_HIDE_TITLES, '1');
  assert.equal(paneValue(replacement, '#{pane_height}'), '7', 'the restored split keeps the saved fixed height');
  assert.equal(tmux('list-sessions', '-F', '#{session_id}'), beforeRepair, 'no duplicate session');
  assert.equal(paneValue(first.main, '#{pane_pid}'), mainPid);
  assert.equal(paneValue('unrelated', '#{pane_pid}'), unrelated);

  // An old session hook must leave a moved split and its new neighbours alone.
  tmux('join-pane', '-d', '-s', replacement, '-t', 'unrelated:', '-l', '12');
  const moved = tmux('list-panes', '-t', 'unrelated', '-F', '#{pane_id}|#{pane_height}');
  assert.equal(paneValue(replacement, '#{pane_height}'), '12');
  for (const reason of ['pane-resized', 'client-resized']) {
    execFileSync(path.join(fixture, 'bin/codex-hud-resize'), [first.session, reason], { env, timeout: 10_000 });
    assert.equal(option(first.session, '@codex_hud_manual_height'), '', 'a moved pane cannot set the old manual height');
    assert.equal(tmux('list-panes', '-t', 'unrelated', '-F', '#{pane_id}|#{pane_height}'), moved);
  }
  console.log('test-wrapper-runtime-isolation: PASS (roots, unset, reload, escape-time, manual height, focus)');
} finally {
  for (const child of children) if (child.exitCode === null) child.kill();
  try { tmux('kill-server'); } catch {}
  fs.rmSync(root, { recursive: true, force: true });
}
