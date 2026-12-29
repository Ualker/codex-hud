import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { control as controlObserver } from '../../dist/panel/endpoint.js';
import { visualLength } from '../../dist/render/colors.js';
import { historyKey, historyOption, recordVisit } from '../../dist/ui/session-history.js';
import { recordTuiStart } from '../helpers/attached-wrapper.mjs';
import { canonicalSessionMeta, taskStarted, writeRolloutFile } from '../helpers/agent-rollout-fixture.mjs';

// The outer tmux is a terminal emulator for the real attached client. All
// keystrokes, including SGR mouse reports, cross the PTY, never the HUD socket.
// Use short, private paths even on macOS runners with a long TMPDIR.
const root = fs.realpathSync(fs.mkdtempSync('/tmp/hud-p-'));
const repo = fileURLToPath(new URL('../..', import.meta.url));
const bin = path.join(root, 'bin'), home = path.join(root, '.codex');
const env = {
  HOME: root, CODEX_HOME: home, TMPDIR: root, TMUX_TMPDIR: root,
  PATH: bin + path.delimiter + process.env.PATH, SHELL: '/bin/sh',
  LANG: process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8',
  TERM: 'xterm-256color', NO_COLOR: '1', CODEX_HUD_LANG: 'en', CODEX_HUD_LABEL: 'PanelFixture',
  npm_config_offline: 'true',
};
const socket = path.join(root, 'outer');
const detached = path.join(root, 'detached');
const innerSocket = path.join(root, 'tmux-' + process.getuid(), 'default');
const hud = path.join(repo, 'bin/codex-hud');
const options = { encoding: 'utf8', env, timeout: 8000, cwd: root };
const run = promisify(execFile);
const control = args => run(hud, args, { ...options, timeout: 12000 });
const tmux = (sock, ...args) => execFileSync('tmux', ['-u', '-S', sock, '-f', '/dev/null', ...args],
  { ...options, stdio: 'pipe' }).trimEnd();
const outer = (...args) => tmux(socket, ...args);
const inner = (...args) => tmux(innerSocket, ...args);
const input = path.join(root, 'input');
const ready = path.join(root, 'ready');

async function waitFor(check, message, interval = 40, capture = screen) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (check()) return;
    await delay(interval);
  }
  assert.fail(message + '\n' + capture());
}

function terminal(name) {
  const start = (...args) => outer('new-session', '-ds', name, '-x', '120', '-y', '38', '-c', root, '/usr/bin/env',
    '-u', 'TMUX', '-u', 'TMUX_PANE', 'TERM=xterm-256color', ...args);
  const screen = () => outer('capture-pane', '-pt', name);
  const keys = (...args) => outer('send-keys', '-t', name, ...args);
  const see = (...parts) => waitFor(() => {
    const frame = screen();
    return parts.every(s => frame.includes(s));
  }, 'Expected in ' + name + ': ' + parts.join(' / '), 10, screen);
  return { start, screen, keys, see };
}

const primary = terminal('fixture');
const { screen, keys, see } = primary;

function click(label) {
  const rows = screen().split('\n');
  const index = rows.findIndex(line => line.includes(label));
  assert.ok(index >= 0, 'Click target missing: ' + label);
  const before = rows[index].slice(0, rows[index].indexOf(label));
  const position = (visualLength(before) + 2) + ';' + (index + 1);
  keys('-l', `\x1b[<0;${position}M\x1b[<0;${position}m`);
}

try {
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(home, 'sessions'), { recursive: true });
  fs.mkdirSync(path.join(home, 'shell_snapshots'));
  fs.writeFileSync(path.join(bin, 'codex'), `#!/usr/bin/env node
const fs = require('node:fs');
const root = process.env.HOME;
let draft = '';
process.stdin.setRawMode(true);
process.stdin.setEncoding('utf8');
process.stdout.write('\\x1b[?1049h');
function paint() {
  process.stdout.write('\\x1b[16;18H\\x1b[2KMOCK draft ' + draft);
}
process.stdin.on('data', text => {
  fs.appendFileSync(root + '/input', text);
  draft += text;
  paint();
});
paint();
fs.writeFileSync(root + '/starting', JSON.stringify({ pid: process.pid, argv: process.argv.slice(2) }));
fs.renameSync(root + '/starting', root + '/ready');
setTimeout(() => process.exit(1), 90000).unref();
`, { mode: 0o755 });

  primary.start(hud, '--new-session', '--no-daemon');
  await waitFor(() => fs.existsSync(ready), 'fixture TUI not started');
  const { pid, argv } = JSON.parse(fs.readFileSync(ready, 'utf8'));
  assert.equal(argv.filter(v => v === '--no-daemon').length, 1);
  assert.ok(argv.includes('tui.alternate_screen="always"'));
  assert.ok(argv.includes('tui.status_line_provider={server="codex-hud",tool="statusline"}'));
  const id = '019f3333-3333-7333-8333-333333333333';
  const date = new Date().toISOString();
  writeRolloutFile(home, { sessionId: id, relativeDir: date.slice(0, 10).replaceAll('-', '/'),
    timestampLabel: date.slice(0, 10) + 'T00-00-00',
    records: [canonicalSessionMeta({ id, cwd: root, timestamp: date }),
      taskStarted({ timestamp: date, startedAt: Math.floor(Date.now() / 1000) })],
  });
  recordTuiStart(home, pid);
  recordTuiStart(home, pid, id);
  const option = name => inner('display-message', '-p', '#{@codex_hud_' + name + '}');
  const snapshot = name => {
    const value = option(name);
    return value && JSON.parse(Buffer.from(value, 'base64').toString());
  };
  await waitFor(() => snapshot('bound')?.sessionId === id && option('channel'), 'observer not bound');
  const layout = () => inner('list-panes', '-a', '-F',
    '#{pane_id} #{pane_pid} #{pane_active} #{window_zoomed_flag} #{@codex_hud_layout} #{@codex_hud_main_pane} #{@codex_hud_pane}');
  const initial = layout();
  assert.match(initial, /^(%\d+) \d+ 1 0 native \1$/, 'one unzoomed main pane, no companion');
  const owner = snapshot('bound').ownerPid;
  assert.ok(owner > 0 && owner !== pid);
  assert.equal(option('provider'), 'embedded');
  const channel = option('channel');
  await waitFor(() => snapshot('diagnostics')?.pid === owner, 'observer diagnostics');
  assert.equal(snapshot('diagnostics').role, 'observer');
  const checkDraft = () => {
    assert.equal(layout(), initial, 'pane, foreground shell and layout must survive');
    assert.equal(option('channel'), channel);
    const binding = snapshot('bound');
    assert.equal(binding.ownerPid, owner, 'opening the panel does not replace its observer');
    assert.equal(binding.sessionId, id);
    assert.equal(fs.readFileSync(input, 'utf8'), 'queued', 'no panel keystrokes reached Codex');
  };
  const expectDismissed = async (client = primary) => {
    await client.see('MOCK draft queued');
    assert.doesNotMatch(client.screen(), /Codex HUD|Esc\/q close|open in another terminal/);
    checkDraft();
  };
  keys('-l', 'queued');
  await see('MOCK draft queued');

  // Press Enter on the first visible [me], even while the peer scan is pending.
  keys('C-b', 'H');
  await see('[Overview]', '> [me]', 'PanelFixture');
  keys('Enter');
  await see('[Current]', 'PanelFixture');
  const panelOpen = () => JSON.parse(Buffer.from(option('diagnostics'), 'base64').toString()).panelOpen;
  await waitFor(() => panelOpen() === true, 'current panel not reported');
  const saved = option('settings');
  keys('v');
  await see('Preview', 't theme', 'i icons', 'c width', 'CODEX_HUD_ICONS=standard');
  for (const scene of ['7d only', 'No quota', 'Exhausted', 'Binding', 'Log error', 'Unlinked', 'Syncing', 'Agents']) {
    keys('s');
    await see('[s] ' + scene);
  }
  keys('g', 'i');
  await see('Glyphs', 'CODEX_HUD_ICONS=nerd');
  keys('u');
  await see('Glyphs', 'CODEX_HUD_ICONS=standard');
  keys('g');
  await see('Preview', '[s] Agents');
  keys('i', 't', 'c');
  await see('split 48x' + inner('display-message', '-pt', option('main_pane'), '#{pane_height}'), 'CODEX_HUD_ICONS=nerd', 'Color disabled, ASCII only');
  keys('Escape');
  await see('[Current]', 'PanelFixture');
  assert.equal(option('settings'), saved, 'preview cannot overwrite launch settings');
  assert.doesNotMatch(screen(), /CODEX_HUD_ICONS=/);
  checkDraft();
  keys('Tab');
  await see('[Agents]', 'No active agents');
  keys('-l', '\x1b[Z');
  await see('[Current]', 'PanelFixture');
  keys('-l', '\x1b[Z\r');
  await see('[Overview]', '> [me]');
  await delay(140);
  assert.match(screen(), /\[Overview\]/, 'Shift+Tab followed by a stray Enter must not open Current');
  keys('q');
  await expectDismissed();
  await waitFor(() => panelOpen() === false, 'closed panel still reported as open');

  keys('C-b', 'H');
  await see('[Overview]', '> [me]', 'PanelFixture');
  click('[me]');
  await see('[Current]', 'PanelFixture');
  click('Attention');
  await see('[Attention]');
  click('History');
  await see('[History]', 'Recent sessions');
  click('Overview');
  await see('[Overview]', '> [me]');
  keys('-l', '/Panel');
  await see('/Panel|', 'Enter confirm');
  keys('Enter');
  await see('/Panel', 'Esc clear search');
  keys('Escape');
  await see('[Overview]', 'Esc/q close', '> [me]');
  click('[?]');
  await see('HUD help');
  keys('i');
  await see('HUD info', 'Target:', 'PanelFixture');
  assert.doesNotMatch(screen(), /No selection|Target changed/);
  keys('?');
  await see('HUD help');
  keys('Escape');
  await see('HUD info', 'Target:', 'PanelFixture');
  keys('Escape');
  await see('[Overview]', '> [me]');
  click('[x]');
  await expectDismissed();

  // A CLI request has exactly one destination until another client attaches.
  const session = inner('display-message', '-p', '#{session_name}');
  // Two synthetic live destinations exercise real history selection and
  // keyboard routing without navigating the attached client away from Codex.
  const main = option('main_pane');
  const { namespace } = snapshot('bound');
  const clientKey = inner('list-clients', '-F', '#{client_pid}:#{client_created}');
  const origin = historyKey(namespace, clientKey, { id, tmuxSession: session, tmuxPane: main, main });
  const visits = ['first-visit', 'second-visit'].map(tmuxSession => {
    const tmuxPane = inner('new-session', '-ds', tmuxSession, '-P', '-F', '#{pane_id}', 'exec sleep 90');
    const binding = { namespace, tmuxSession, sessionId: tmuxSession, cwd: root };
    inner('set-option', '-t', tmuxPane, '@codex_hud_pane', tmuxPane);
    inner('set-option', '-t', tmuxPane, '@codex_hud_bound', Buffer.from(JSON.stringify(binding)).toString('base64'));
    return { id: tmuxSession, tmuxSession, tmuxPane, main: tmuxPane, at: Date.now() };
  });
  inner('set-option', '-t', main, historyOption, recordVisit('', origin, session, visits[0], visits.slice(1)));
  keys('C-b', 'S');
  await see('[Current]');
  keys('B');
  await see('Recent sessions 1/2', 'first-visit', 'second-visit');
  keys('j');
  await see('Recent sessions 2/2', '> ' + visits[1].tmuxPane);
  for (const [shortcut, heading] of [['?', 'HUD help'], ['i', 'HUD info']]) {
    keys(shortcut);
    await see(heading);
    keys('Escape');
    await see('Recent sessions 2/2', '> ' + visits[1].tmuxPane);
  }
  keys('q');
  await see('MOCK draft queued');
  for (const visit of visits) inner('kill-session', '-t', visit.tmuxSession);
  inner('set-option', '-u', '-t', main, historyOption);
  await expectDismissed();
  const commands = [
    [['--panel'], ['[Overview]', '> [me]']],
    [['--details', '--target', option('main_pane')], ['[Current]', 'PanelFixture']],
  ];
  for (const [args, labels] of commands) {
    // tmux can keep the command client attached until its popup exits.
    await Promise.all([control(args), see(...labels).then(() => keys('q'))]);
    await expectDismissed();
  }

  const peer = terminal('peer');
  peer.start('tmux', '-u', '-S', innerSocket, '-f', '/dev/null', 'attach-session', '-t', session);
  await expectDismissed(peer);
  const clients = () => inner('list-clients', '-F', '#{session_name}');
  assert.equal(clients(), session + '\n' + session);
  for (const [args] of commands) {
    await assert.rejects(control(args), { code: 1, stderr: /Use the shortcut in the desired attached terminal/ });
  }
  await expectDismissed();
  await expectDismissed(peer);

  // Shortcuts belong to their originating client. A second popup must never
  // replace the first one or forward keys to that panel or the shared TUI.
  keys('C-b', 'H');
  await see('[Overview]', '> [me]');
  await expectDismissed(peer);
  peer.keys('C-b', 'S');
  await peer.see('This HUD panel is open in another terminal.');
  assert.doesNotMatch(peer.screen(), /\[Overview\]|\[Current\]|Esc\/q close/);
  peer.keys('Tab', 'Enter', 'q');
  await expectDismissed(peer);
  await see('[Overview]', '> [me]');
  keys('Enter');
  await see('[Current]', 'PanelFixture');
  keys('q');
  await expectDismissed();

  peer.keys('C-b', 'S');
  await peer.see('[Current]', 'PanelFixture');
  await expectDismissed();
  peer.keys('q');
  await expectDismissed(peer);
  peer.keys('C-b', 'd');
  await waitFor(() => clients() === session, 'peer did not detach');

  // Repeat in a narrow window, using the shortcut directly to Current.
  outer('resize-window', '-t', 'fixture', '-x', '76', '-y', '22');
  await waitFor(() => inner('display-message', '-p', '#{window_width}') === '76', 'client resize');
  keys('C-b', 'S');
  await see('[Current]', 'PanelFixture');
  keys('Escape');
  await expectDismissed();
  keys('C-b', 'H');
  await see('[Overview]', '[me]');
  keys('C-t');
  await see('[Current]', 'PanelFixture');
  keys('C-c');
  await expectDismissed();

  // Abruptly lose a different terminal. Some PTYs survive their server,
  // so the foreground client must give the live observer back explicitly.
  await waitFor(() => !panelOpen(), 'last panel did not close');
  tmux(detached, 'new-session', '-ds', 'popup', '-x', '120', '-y', '38', '-c', root,
    process.execPath, path.join(repo, 'dist/panel/client.js'), 'overview', option('main_pane'), option('channel'));
  await waitFor(panelOpen, 'test terminal did not open the panel');
  tmux(detached, 'kill-server');
  await waitFor(() => !panelOpen(), 'orphaned client kept the panel');
  keys('C-b', 'H');
  await see('[Overview]', '[me]');
  keys('q');
  await expectDismissed();

  keys('-l', ' after');
  await see('MOCK draft queued after');
  assert.equal(fs.readFileSync(input, 'utf8'), 'queued after');

  // Both the observer supervisor and the launcher run tmux in their exit
  // traps. Let them finish before deleting their private socket directory.
  await controlObserver(channel, 'stop', option('main_pane'), owner);
  await waitFor(() => !option('supervisor') && !option('channel'), 'observer did not release the test pane');
  outer('set-window-option', '-t', 'fixture', 'remain-on-exit', 'on');
  inner('detach-client', '-s', session);
  await waitFor(() => outer('display-message', '-pt', 'fixture', '#{pane_dead}') === '1', 'launcher did not exit');
} finally {
  for (const sock of [detached, socket, innerSocket]) {
    if (fs.existsSync(sock)) {
      try { tmux(sock, 'kill-server'); } catch { /* The client may have already closed. */ }
    }
  }
  fs.rmSync(root, { recursive: true, force: true });
}
console.log('test-native-panel: PASS');
