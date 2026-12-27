import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { useControlClient } from '../helpers/attached-wrapper.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const project = fileURLToPath(new URL('../..', import.meta.url));
// macOS limits Unix socket paths to 104 bytes; its temp directory is long.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hk-'));
const bin = path.join(root, 'bin');
const socketDir = path.join(root, 'tmux');
fs.mkdirSync(bin);
fs.mkdirSync(socketDir);
const env = { ...process.env, TMUX_TMPDIR: socketDir, SHELL: '/bin/sh', TERM: 'xterm-256color' };
for (const key of Object.keys(env)) {
  if (/^(CODEX_HUD_|CMUX_)/.test(key) || key === 'TMUX' || key === 'TMUX_PANE') delete env[key];
}
const tmux = (args) => execFileSync('tmux', args, { env, encoding: 'utf8', timeout: 10_000 }).trim();
const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(check, message) {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await delay(25);
  }
  assert.fail(message);
}

// Two clients on one session. Hold the command until the second client
// presses a key, so the last active client is not the one that pressed N.
async function checkNoticeRecipient() {
  const socket = tmux(['display-message', '-p', '#{socket_path}']);
  const outer = (...args) => tmux(['-S', path.join(root, 'outer'), '-f', '/dev/null', ...args]);
  const screen = target => outer('capture-pane', '-pt', target);
  const pane = tmux(['new-session', '-d', '-P', '-F', '#{pane_id}', '-s', 'notices', 'exec sleep 60']);
  tmux(['set-option', '-t', pane, '@codex_hud_root', root]);
  tmux(['set-option', '-t', pane, '@codex_hud_path', env.PATH]);
  tmux(['bind-key', '-T', 'prefix', 'Y', 'set-option', '-p', '@second', 'ready']);
  const option = key => tmux(['show-options', '-pqvt', pane, key]);
  fs.writeFileSync(path.join(bin, 'codex-hud'), `#!/bin/sh
set -eu
[ "$CODEX_HUD_SWITCH_KEY" = 1 ] && [ "$*" = "--switch toggle --target ${pane}" ] || exit 2
tmux set-option -pt "$4" @first ready
tmux wait-for -L hold
tmux wait-for -U hold
tmux set-option -t "$4" @codex_hud_switch_notice 'HUD test message'
exit 1
`, { mode: 0o700 });
  tmux(['wait-for', '-L', 'hold']);
  try {
    for (const name of ['one', 'two']) {
      outer('new-session', '-d', '-s', name, '-x', '130', '-y', '20',
        'exec env -u TMUX -u TMUX_PANE tmux -u -S ' + quote(socket) + ' attach -t notices');
    }
    await waitFor(() => tmux(['list-clients', '-t', pane, '-F', '#{client_tty}']).split('\n').length === 2, 'both clients attached');
    outer('send-keys', '-t', 'one', 'C-b', 'N');
    await waitFor(() => option('@first') === 'ready', 'shortcut must target its own pane');
    outer('send-keys', '-t', 'two', 'C-b', 'Y');
    await waitFor(() => option('@second') === 'ready', 'other client is now active');
    tmux(['split-window', '-t', pane, '-h', 'exec sleep 60']);
    tmux(['wait-for', '-U', 'hold']);
    await waitFor(() => screen('one').includes('HUD test message'), 'show the notice on the initiating terminal');
    assert.doesNotMatch(screen('two'), /HUD test message/);
    assert.equal(tmux(['show-options', '-qvt', pane, '@codex_hud_switch_notice']), '', 'consume the temporary notice');
    fs.writeFileSync(path.join(bin, 'codex-hud'), '#!/bin/sh\nexit 1\n');
    outer('send-keys', '-t', 'two', 'C-b', 'N');
    await waitFor(() => screen('two').includes('HUD switch blocked.'), 'use the fallback for an unexpected failure');
  } finally {
    try { outer('kill-server'); } catch {}
  }
}

const helper = path.join(root, 'reader.cjs');
fs.writeFileSync(helper, `
  const fs = require('node:fs');
  process.stdin.setRawMode(true);
  process.stdin.on('data', (data) => fs.appendFileSync(process.argv[2], data));
  fs.writeFileSync(process.argv[2] + '.ready', 'ready');
`);
const input = path.join(root, 'hud-input');
for (const [name, script] of Object.entries({
  codex: 'exec sleep 120',
  npm: 'exit 0',
  node: `if [ "$1" = ${quote(path.join(project, 'dist/index.js'))} ]; then exec ${quote(process.execPath)} ${quote(helper)} ${quote(input)}; else exec ${quote(process.execPath)} "$@"; fi`,
  tput: 'case "$1" in lines) echo 24;; cols) echo 120;; *) echo 0;; esac',
})) fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });

useControlClient(bin);
let started;
try {
  tmux(['-f', '/dev/null', 'new-session', '-d', '-s', 'bootstrap', 'exec sleep 120']);
  started = spawn(path.join(project, 'bin/codex-hud'), ['--new-session'], {
    cwd: project,
    env: { ...env, PATH: `${bin}:${env.PATH}`, CODEX_HUD_HEIGHT: '5', CODEX_HUD_HEIGHT_AUTO: '0' },
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  await waitFor(() => tmux(['list-sessions', '-F', '#{session_name} #{session_attached}'])
    .split('\n').some(row => /^codex-hud-.* 1$/.test(row)), 'the wrapper must attach to its new session');
  const session = tmux(['list-sessions', '-F', '#{session_name}']).split('\n')
    .find((name) => name.startsWith('codex-hud-'));
  assert.ok(session, 'the wrapper must create a HUD session');
  const main = tmux(['show-option', '-qv', '-t', session, '@codex_hud_main_pane']);
  await waitFor(() => fs.existsSync(`${input}.ready`), 'HUD input reader must start');

  // Execute the installed key's command through tmux's own parser, with the
  // same source-pane context as pressing Prefix+H. Merely checking that a
  // binding exists misses invalid commands inside if-shell's true branch.
  const binding = tmux(['list-keys', '-T', 'prefix']).split('\n')
    .find((line) => /^bind-key\s+-T\s+prefix\s+H\s/.test(line));
  assert.ok(binding, 'the wrapper must install Prefix+H');
  const migrate = (script) => execFileSync('bash', ['-ec', 'source "$1"; ' + script,
    'binding', path.join(project, 'bin/lib/tmux-session.sh')], { env, encoding: 'utf8' }).trim();
  assert.equal(migrate('hud_binding H'), 'hud');
  assert.equal(migrate('tmux bind-key -T prefix H run-shell "$GUARDED_TOGGLE_COMMAND"; hud_binding H; upgrade_hud_bindings; hud_binding H'),
    'legacy\nhud', 'only the exact previous guarded binding migrates');
  assert.ok(tmux(['list-keys', '-T', 'prefix']).split('\n').includes(binding));
  assert.equal(migrate('hud_binding N'), 'hud');
  assert.equal(migrate('tmux bind-key -T prefix N run-shell -b "$LEGACY_NATIVE_COMMAND"; hud_binding N; upgrade_hud_bindings; hud_binding N'),
    'legacy\nhud', 'upgrade only our old Prefix+N binding');
  assert.equal(migrate('tmux bind-key -r -T prefix N run-shell -b "$LEGACY_NATIVE_COMMAND"; upgrade_hud_bindings; hud_binding N'),
    'user', 'do not take over a repeatable custom key');
  assert.equal(migrate('tmux unbind-key -T prefix N; upgrade_hud_bindings; hud_binding N; install_native_binding; hud_binding N'),
    'free\nhud', 'reload preserves a removed key and a subsequent opt-in can install it');
  const commandFile = path.join(root, 'toggle.conf');
  const command = binding.replace(/^bind-key\s+-T\s+prefix\s+H\s+/, '');
  assert.match(command, /^run-shell\s/, 'the binding must retain its format-expansion layer');
  const executeBinding = (pane) => {
    // tmux 3.2a has no source-file -t. run-shell -t supplies the same pane
    // context while still exercising the installed command's nested parser.
    fs.writeFileSync(commandFile, command.replace(/^run-shell\s+/, `run-shell -t ${quote(pane)} `) + '\n');
    tmux(['source-file', commandFile]);
  };
  executeBinding(main);
  await waitFor(() => fs.existsSync(input), 'Prefix+H must send Ctrl+T to the HUD pane');
  assert.deepEqual(fs.readFileSync(input), Buffer.from([0x14]));
  assert.equal(tmux(['display-message', '-p', '-t', session, '#{pane_id}']), main,
    'toggling must keep focus in the main pane');
  tmux(['set-option', '-t', session, '@codex_hud_native', '1234']);
  tmux(['resize-pane', '-Z', '-t', main]);
  executeBinding(main);
  await delay(150);
  assert.deepEqual(fs.readFileSync(input), Buffer.from([0x14]), 'a native footer must not toggle the hidden companion');
  assert.equal(tmux(['display-message', '-pt', main, '#{window_zoomed_flag}']), '1');
  tmux(['resize-pane', '-Z', '-t', main]);
  tmux(['set-option', '-qu', '-t', session, '@codex_hud_native']);

  const otherInput = path.join(root, 'other-input');
  const other = tmux(['new-session', '-d', '-s', 'without-hud', '-P', '-F', '#{pane_id}',
    `exec ${quote(process.execPath)} ${quote(helper)} ${quote(otherInput)}`]);
  await waitFor(() => fs.existsSync(`${otherInput}.ready`), 'unrelated pane must start');
  executeBinding(other);
  await delay(100);
  assert.equal(fs.existsSync(otherInput), false, 'a session without a HUD must receive no keys');
  assert.deepEqual(fs.readFileSync(input), Buffer.from([0x14]),
    'a different session must not toggle this HUD');
  const replaced = path.join(root, 'replacement');
  const hud = tmux(['show-option', '-qv', '-t', session, '@codex_hud_pane']);
  tmux(['respawn-pane', '-k', '-t', hud, process.execPath, helper, replaced]);
  await waitFor(() => fs.existsSync(replaced + '.ready'), 'replacement reader must start');
  executeBinding(main);
  await delay(150);
  assert.equal(fs.existsSync(replaced), false, 'a reused HUD pane must receive no control keystrokes');
  await checkNoticeRecipient();
  console.log('test-wrapper-toggle-runtime: PASS (Ctrl+T delivered, focus preserved, other session untouched, targeted notice)');
} finally {
  started?.stdin.destroy();
  try { tmux(['kill-server']); } catch {}
  fs.rmSync(root, { recursive: true, force: true });
}
