import { stopTmux, waitForExit } from '../helpers/stop-tmux.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getProcessStartTimesMs } from '../../dist/collectors/process-start-times.js';
import { focusSession } from '../../dist/ui/state.js';

const repo = fileURLToPath(new URL('../..', import.meta.url));
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hud-attach-')));
const bin = path.join(root, 'bin');
for (const name of ['bin', 'tmux', 'home', 'source', 'target']) fs.mkdirSync(path.join(root, name));
for (const key of Object.keys(process.env)) {
  if (/^(TMUX|CMUX_|CODEX_|XDG_)/.test(key)) delete process.env[key];
}
Object.assign(process.env, {
  HOME: path.join(root, 'home'), TMUX_TMPDIR: path.join(root, 'tmux'), PATH: bin + path.delimiter + process.env.PATH,
  TERM: 'xterm-256color', SHELL: '/bin/sh', LC_ALL: 'C', LANG: 'C', CODEX_HUD_BIND_TOGGLE: '0',
  TERMINALS_FILE: path.join(root, 'terminals.json'), FOCUS_LOG: path.join(root, 'focus.log'),
  CMUX_ENV_LOG: path.join(root, 'cmux-env.log'),
});
const env = { ...process.env };
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
for (const [name, script] of Object.entries({
  codex: 'touch "$PWD/started"; exec sleep 120',
  node: 'if [ "$1" = ' + quote(path.join(repo, 'dist/index.js')) + ' ]; then exec sleep 120; fi\nexec ' + quote(process.execPath) + ' "$@"',
  cmux: `case "$1" in
    rpc) if [ -n "$HUD_TEST_RPC_OPTION" ]; then tmux set-option -t "$HUD_TEST_TARGET" "$HUD_TEST_RPC_OPTION" "$HUD_TEST_RPC_VALUE"; fi
      printf '%s|%s|%s\\n' "$CMUX_SOCKET_PATH" "$CMUX_SOCKET_CAPABILITY" "$CMUX_SOCKET_PASSWORD" > "$CMUX_ENV_LOG"
      cat "$TERMINALS_FILE";;
    focus-panel) echo "$*" >> "$FOCUS_LOG";;
    --json) [ "$*" = "--json terminal list" ] || exit 1; cat "$TERMINALS_FILE";;
    tab) echo "$*" >> "$FOCUS_LOG";;
    *) exit 1;; esac`,
})) fs.writeFileSync(path.join(bin, name), '#!/bin/sh\n' + script + '\n', { mode: 0o755 });

const children = [];
const tmux = (...args) => execFileSync('tmux', args, { env, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const format = (target, fmt) => tmux('display-message', '-p', '-t', target, fmt);
const option = (session, name) => tmux('show-option', '-qv', '-t', session, name);
async function until(check, message) {
  const deadline = Date.now() + 20000;
  do {
    const value = check();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 40));
  } while (Date.now() < deadline);
  assert.fail(message + '\n' + children.map(child => child.output).join('\n'));
}

// script(1) allocates a real outer PTY for each tab; tmux control clients have no client_tty.
function attach(command, cwd, identity = {}) {
  const args = process.platform === 'darwin'
    ? ['-q', '/dev/null', ...command]
    : ['-q', '-e', '-c', command.map(quote).join(' '), '/dev/null'];
  const child = spawn('script', args, { cwd, env: { ...env, ...identity }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { child.output = (child.output + data).slice(-3000); });
  children.push(child);
}
async function launch(name, surface) {
  const cwd = path.join(root, name);
  attach([path.join(repo, 'bin/codex-hud'), '--new-session', '--no-daemon'], cwd, { CMUX_SURFACE_ID: surface, CMUX_WORKSPACE_ID: 'workspace' });
  const session = await until(() => tmux('list-sessions', '-F', '#{session_name}').split('\n')
    .find(s => s.startsWith('codex-hud-' + name + '-') && format(s + ':', '#{session_attached}') === '1'), name + ' attach');
  await until(() => fs.existsSync(path.join(cwd, 'started')), name + ' Codex launch');
  assert.equal(option(session, '@fixture_attached'), '1', 'global client-attached hook fires on a new HUD');
  return session;
}
async function reattach(session, identity = {}, projectDirectory) {
  tmux('detach-client', '-s', '=' + session);
  await until(() => format(session + ':', '#{session_attached}') === '0', 'detach ' + session);
  const command = projectDirectory ? [path.join(repo, 'bin/codex-hud')] : ['tmux', 'attach-session', '-t', '=' + session];
  attach(command, projectDirectory || root, identity);
  await until(() => format(session + ':', '#{session_attached}') === '1', 'reattach ' + session);
}
const terminals = rows => fs.writeFileSync(env.TERMINALS_FILE, JSON.stringify({ terminals: rows }));
const tty = session => tmux('list-clients', '-t', session, '-F', '#{client_tty}').replace(/^\/dev\//, '');
try {
  tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'bootstrap', 'exec sleep 120');
  tmux('set-option', '-g', 'update-environment', 'DISPLAY ATTACH_TEST');
  tmux('set-hook', '-g', 'client-attached', 'set-option -q @fixture_attached 1');
  const source = await launch('source', 'source-surface');
  const target = await launch('target', 'old-surface');
  const main = option(target, '@codex_hud_main_pane');
  assert.equal(option(target, '@codex_hud_pane'), '');
  assert.equal(option(target, '@codex_hud_layout'), 'native');
  // The auxiliary pane belongs to the user. It must keep focus whenever
  // a target changes during a navigation attempt.
  const hud = tmux('split-window', '-d', '-t', main, '-P', '-F', '#{pane_id}', 'exec sleep 120');
  const sourceHud = option(source, '@codex_hud_main_pane');
  const originalPid = format(main, '#{pane_pid}');
  const namespace = option(target, '@codex_hud_namespace');
  const ownerStartedAt = (await getProcessStartTimesMs([String(process.pid)])).get(String(process.pid));
  assert.ok(ownerStartedAt);
  function diagnostics(overrides = {}) {
    const value = { pid: process.pid, role: 'observer', mainPane: main, mainPid: Number(originalPid),
      parentPid: Number(format(main, '#{@codex_hud_supervisor}')), updatedAt: new Date(), namespace,
      binding: { sessionId: 'target-thread', paneId: main, lastCheckAt: Date.now(), ...overrides } };
    tmux('set-option', '-t', target, '@codex_hud_diagnostics', Buffer.from(JSON.stringify(value)).toString('base64'));
  }
  function bind(fields = {}) {
    diagnostics();
    const value = { sessionId: 'target-thread', tmuxSession: target, namespace, ownerPid: process.pid, ownerStartedAt, ...fields };
    tmux('set-option', '-t', target, '@codex_hud_bound', Buffer.from(JSON.stringify(value)).toString('base64'));
  }
  bind();
  Object.assign(process.env, { CODEX_HUD_TMUX_SESSION: source, TMUX_PANE: sourceHud, CMUX_SURFACE_ID: 'source-surface' });
  await reattach(target, {
    CMUX_SURFACE_ID: 'new-surface',
    CMUX_WORKSPACE_ID: 'new-workspace',
    CMUX_SOCKET_PATH: '/tmp/live-cmux.sock',
    CMUX_SOCKET_CAPABILITY: 'live-cap-token',
    CMUX_SOCKET_PASSWORD: 'live-pass-token',
    ATTACH_TEST: 'preserved',
  });
  assert.equal(
    format(main, '#{CMUX_SURFACE_ID}|#{ATTACH_TEST}|#{CMUX_SOCKET_PATH}|#{CMUX_SOCKET_CAPABILITY}|#{CMUX_SOCKET_PASSWORD}'),
    'new-surface|preserved|/tmp/live-cmux.sock|live-cap-token|live-pass-token',
    'raw tmux attach refreshes tab identity + cmux socket credentials and keeps user environment settings'
  );
  const terminal = { tty: tty(target), surface_id: 'new-surface', workspace_id: 'new-workspace', runtime_surface_ready: true };
  assert.notEqual(terminal.tty, tty(source));
  const clients = () => tmux('list-clients', '-F', '#{client_tty}|#{session_name}').split('\n').sort();
  const originalClients = clients();
  tmux('select-pane', '-t', hud);
  terminals([terminal]);
  // Even when HUD process.env holds no socket credentials and CMUX_BUNDLED_CLI_PATH
  // points at a failing bypass, focusSession must use PATH cmux with live tmux session credentials.
  const brokenBundled = path.join(bin, 'broken-bundled-cmux');
  fs.writeFileSync(brokenBundled, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  process.env.CMUX_BUNDLED_CLI_PATH = brokenBundled;
  delete process.env.CMUX_SOCKET_PATH;
  delete process.env.CMUX_SOCKET_CAPABILITY;
  delete process.env.CMUX_SOCKET_PASSWORD;
  assert.equal(await focusSession(target, 'target-thread'), true, 'Enter reaches the reattached tab in the C locale');
  assert.equal(
    fs.readFileSync(env.CMUX_ENV_LOG, 'utf8').trim(),
    '/tmp/live-cmux.sock|live-cap-token|live-pass-token',
    'focusCmuxTerminal dynamically injects live tmux socket credentials without mutating process.env'
  );
  assert.equal(process.env.CMUX_SOCKET_CAPABILITY, undefined);
  assert.equal(process.env.CMUX_SOCKET_PASSWORD, undefined);
  delete process.env.CMUX_BUNDLED_CLI_PATH;
  const action = 'focus-panel --panel new-surface --workspace new-workspace\n';
  assert.equal(fs.readFileSync(env.FOCUS_LOG, 'utf8'), action);
  assert.deepEqual(clients(), originalClients);
  assert.equal(format(main, '#{pane_active}'), '1');
  for (const rows of [[{ ...terminal, surface_id: 'unrelated' }], [terminal, { ...terminal, surface_id: 'ambiguous' }]]) {
    terminals(rows);
    assert.equal(await focusSession(target, 'target-thread'), false, 'a reused or ambiguous TTY cannot receive focus');
  }
  terminals([terminal]);
  bind({ namespace: 'foreign' });
  assert.equal(await focusSession(target, 'target-thread'), false);
  bind();
  assert.equal(await focusSession(target, 'old-thread'), false);
  bind({ ownerPid: process.pid });
  for (const overrides of [{ lastCheckAt: Date.now() - 60_000 }, { publicationPending: true }, { error: 'busy' }]) {
    diagnostics(overrides);
    assert.equal(await focusSession(target, 'target-thread'), false, 'a fresh heartbeat cannot prove a stale binding');
  }
  tmux('set-option', '-qu', '-t', target, '@codex_hud_diagnostics');
  assert.equal(await focusSession(target, 'target-thread'), false, 'the main pane by itself cannot prove observer liveness');
  bind();
  assert.equal(fs.readFileSync(env.FOCUS_LOG, 'utf8'), action);
  assert.deepEqual(clients(), originalClients);

  // /resume, a new owner of the same thread, or a replaced main pane can
  // all land while debug.terminals is finding the outer tab.
  process.env.HUD_TEST_TARGET = target;
  const encoded = fields => Buffer.from(JSON.stringify({ sessionId: 'target-thread', tmuxSession: target, namespace, ownerPid: process.pid, ownerStartedAt, ...fields })).toString('base64');
  tmux('select-pane', '-t', hud);
  for (const [key, value] of [
    ['@codex_hud_bound', encoded({ sessionId: 'other-thread' })],
    ['@codex_hud_bound', encoded({ ownerPid: process.ppid })],
    ['@codex_hud_main_pane', hud],
  ]) {
    bind({ ownerPid: process.pid });
    process.env.HUD_TEST_RPC_OPTION = key;
    process.env.HUD_TEST_RPC_VALUE = value;
    assert.equal(await focusSession(target, 'target-thread'), false);
    assert.equal(fs.readFileSync(env.FOCUS_LOG, 'utf8'), action, 'an invalidated target must not raise the outer tab');
    assert.equal(format(hud, '#{pane_active}'), '1');
    assert.deepEqual(clients(), originalClients);
    tmux('set-option', '-t', target, '@codex_hud_main_pane', main);
  }
  delete process.env.HUD_TEST_RPC_OPTION;
  bind();

  // cmux 2 has terminal IDs but no surface/workspace pair. Switching the
  // source client instead would strand its session and duplicate the target.
  await reattach(source, {
    CMUX_TUI_TERMINAL_ID: 'term_source',
    CMUX_TUI_SOCKET: '/tmp/cmux-v2-live.sock',
    CMUX_MUX_SOCKET: '/tmp/cmux-v2-live.sock',
    CMUX_TUI_SESSION_ID: 'sess_v2_live',
  });
  await reattach(target, {
    CMUX_TUI_TERMINAL_ID: 'term_target',
    CMUX_TUI_SOCKET: '/tmp/cmux-v2-live.sock',
    CMUX_MUX_SOCKET: '/tmp/cmux-v2-live.sock',
    CMUX_TUI_SESSION_ID: 'sess_v2_live',
  });
  assert.equal(
    format(main, '#{CMUX_TUI_TERMINAL_ID}|#{CMUX_SURFACE_ID}|#{CMUX_TUI_SOCKET}|#{CMUX_TUI_SESSION_ID}'),
    'term_target||/tmp/cmux-v2-live.sock|sess_v2_live'
  );
  // Stale process.env credentials/session from before a cmux restart must be stripped/overridden.
  process.env.CMUX_LAUNCH_CREDENTIAL = 'stale-jwt-token';
  process.env.CMUX_TUI_SHELL_STATE = 'stale-shell-state';
  process.env.CMUX_TUI_TERMINAL_ID = 'term_stale';
  process.env.CMUX_TUI_SOCKET = '/tmp/cmux-v2-stale.sock';
  process.env.CMUX_TUI_SESSION_ID = 'sess_v2_stale';
  const cmuxClients = clients();
  const live = { id: 'term_target', running: true, tab_ids: ['tab_target'] };
  const setTerminals = (...rows) => fs.writeFileSync(env.TERMINALS_FILE, JSON.stringify(rows));
  for (const rows of [[], [live, live], [{ ...live, running: false }], [{ ...live, tab_ids: ['tab_a', 'tab_b'] }]]) {
    setTerminals(...rows);
    assert.equal(await focusSession(target, 'target-thread'), false, 'missing or ambiguous cmux 2 terminal');
    assert.deepEqual(clients(), cmuxClients);
    assert.equal(fs.readFileSync(env.FOCUS_LOG, 'utf8'), action);
  }
  tmux('set-environment', '-t', target, 'CMUX_TUI_TERMINAL_ID', 'term_source');
  setTerminals({ ...live, id: 'term_source' });
  assert.equal(await focusSession(target, 'target-thread'), false, 'session env alone cannot override the client identity');
  tmux('set-environment', '-t', target, 'CMUX_TUI_TERMINAL_ID', 'term_target');
  setTerminals(live);
  assert.equal(await focusSession(target, 'target-thread'), true, 'open the existing cmux 2 tab');
  assert.deepEqual(clients(), cmuxClients);
  const focused = action + 'tab tab_target focus\n';
  assert.equal(fs.readFileSync(env.FOCUS_LOG, 'utf8'), focused);

  // Both old tmux panes survive a move to ordinary terminals. Their renderer
  // environment still names cmux, but the live clients now use plain tmux.
  // Reusing older sessions removes only the old HUD-installed hook. A
  // personal extra entry in the same hook array remains active afterwards.
  for (const session of [target, source]) {
    tmux('set-option', '-t', session, '@codex_hud_client_attached', '1');
    tmux('set-option', '-u', '-t', session, '@fixture_attached');
    tmux('set-hook', '-t', session, 'client-attached', "set-option -t '" + session + "' -q @codex_hud_client_attached 1");
  }
  tmux('set-hook', '-t', source, 'client-attached[1]', 'set-option -q @fixture_local 1');
  await reattach(target, {}, path.join(root, 'target'));
  assert.equal(option(target, '@fixture_attached'), '1', 'an upgraded session inherits the global hook again');
  await reattach(source, {}, path.join(root, 'source'));
  assert.equal(option(source, '@fixture_local'), '1', 'an existing user hook in the same array still runs');
  assert.doesNotMatch(tmux('show-hooks', '-t', source, 'client-attached'), /codex_hud_client_attached/);
  // Deliver a binding change between the last JS validation and the command
  // reaching tmux. The server must reject it before switching the source client.
  const realTmux = execFileSync('which', ['tmux'], { env, encoding: 'utf8' }).trim();
  const interposed = path.join(bin, 'tmux');
  fs.writeFileSync(interposed, '#!/bin/sh\nif [ "$1" = if-shell ]; then ' + quote(realTmux) +
    ' set-option -t "$HUD_TEST_TARGET" @codex_hud_bound "$HUD_TEST_RPC_VALUE"; fi\nexec ' + quote(realTmux) + ' "$@"\n', { mode: 0o755 });
  process.env.HUD_TEST_RPC_VALUE = encoded({ sessionId: 'other-thread' });
  const plainClients = clients();
  assert.equal(await focusSession(target, 'target-thread'), false);
  assert.deepEqual(clients(), plainClients);
  fs.unlinkSync(interposed);
  bind();
  assert.equal(await focusSession(target, 'target-thread'), true, 'plain tmux switches its client under LANG=C');
  assert.equal(format(main, '#{session_attached}'), '2');
  process.env.CODEX_HUD_TMUX_SESSION = target;
  process.env.TMUX_PANE = hud;
  tmux('select-pane', '-t', hud);
  assert.equal(await focusSession(target), true, 'Esc returns focus to the main pane under LANG=C');
  assert.equal(format(main, '#{pane_active}'), '1');
  assert.equal(format(main, '#{pane_pid}'), originalPid);
  assert.equal(fs.readFileSync(env.FOCUS_LOG, 'utf8'), focused);
} finally {
  for (const child of children) child.kill();
  await stopTmux(env.TMUX_TMPDIR);
  await waitForExit(children);
  fs.rmSync(root, { recursive: true, force: true });
}

console.log('test-cmux-reattach-navigation: PASS');
