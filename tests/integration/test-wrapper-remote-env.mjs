import { stopTmux, waitForExit } from '../helpers/stop-tmux.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { useControlClient } from '../helpers/attached-wrapper.mjs';

// The CLI, credentials and server here are all synthetic. A named socket
// also exercises explicit nesting outside an existing codex-hud session.
const repo = fileURLToPath(new URL('../..', import.meta.url));
const wrapper = path.join(repo, 'bin/codex-hud');
const root = fs.realpathSync(fs.mkdtempSync('/tmp/hud-remote-'));
const bin = path.join(root, 'bin');
fs.mkdirSync(bin);
useControlClient(bin);
const env = {
  HOME: root, TMPDIR: root, TMUX_TMPDIR: root, TERM: 'xterm-256color', SHELL: '/bin/sh',
  PATH: bin + path.delimiter + process.env.PATH,
  HUD_TEST_JS: path.join(repo, 'dist/index.js'), HUD_TEST_NODE: process.execPath,
};
const tmux = (...args) => execFileSync('tmux', ['-L', 'outer', ...args],
  { env, cwd: root, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const clients = [];
const token = 'synthetic-$value-"test"=+/';
try {
  fs.writeFileSync(path.join(bin, 'codex'), [
    '#!/bin/sh',
    'printf "%s" "$HUD_TEST_BEARER" > "$HOME/main"',
    'exit 0',
  ].join('\n'), { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'node'), [
    '#!/bin/sh',
    'if [ "$1" = "$HUD_TEST_JS" ]; then',
    '  printf "%s" "${HUD_TEST_BEARER-unset}" > "$HOME/hud"',
    '  exec sleep 90',
    'fi',
    'exec "$HUD_TEST_NODE" "$@"',
  ].join('\n'), { mode: 0o755 });
  const [socket, pid, pane] = tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'outside',
    '-P', '-F', '#{socket_path}|#{pid}|#{pane_id}', 'exec sleep 90').split('|');
  tmux('set-environment', '-g', 'HUD_TEST_BEARER', 'stale');
  const nested = { ...env, TMUX: socket + ',' + pid + ',0', TMUX_PANE: pane, CODEX_HUD_ALLOW_NESTED_TMUX: '1' };
  const args = ['--new-session', '--remote', 'unix://'];
  for (const name of ['HUD_TEST_BEARER', 'invalid-name', '']) {
    const rejected = spawnSync(wrapper, [...args, '--remote-auth-token-env', name],
      { env: nested, cwd: root, timeout: 5000, encoding: 'utf8' });
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, /remote-auth-token-env/);
    assert.equal(tmux('list-sessions', '-F', '#{session_name}'), 'outside');
  }
  for (const option of [['--remote-auth-token-env', 'HUD_TEST_BEARER'], ['--remote-auth-token-env=HUD_TEST_BEARER']]) {
    for (const file of ['hud', 'main', 'shell']) fs.rmSync(path.join(root, file), { force: true });
    const client = spawn(wrapper, [...args, ...option],
      { env: { ...nested, HUD_TEST_BEARER: token }, cwd: root, stdio: ['pipe', 'pipe', 'pipe'] });
    clients.push(client);
    let output = '';
    for (const stream of [client.stdout, client.stderr]) stream.on('data', chunk => { output += chunk; });
    const read = file => {
      const target = path.join(root, file);
      return fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : '';
    };
    for (let i = 0; i < 200 && (!read('main') || !read('hud')) && client.exitCode === null; i++) await delay(40);
    assert.ok(!output.includes(token), 'the wrapper and control client must not log the token');
    assert.equal(client.exitCode, null, output);
    assert.equal(read('main'), token, 'Codex receives the current caller value');
    assert.equal(read('hud'), 'unset', 'the HUD receives neither the caller nor the stale global value');
    const session = tmux('list-sessions', '-F', '#{session_name}').split('\n').find(s => s.startsWith('codex-hud-'));
    assert.equal(tmux('display-message', '-pt', session + ':', '#{session_attached}'), '1', 'nested attach stays on the outer socket');
    assert.ok(!tmux('list-panes', '-t', session, '-F', '#{pane_start_command}').includes(token));
    assert.ok(!tmux('show-environment', '-h', '-t', session).includes(token), 'one-shot handoff is gone');
    assert.equal(tmux('show-environment', '-g', 'HUD_TEST_BEARER'), 'HUD_TEST_BEARER=stale');
    const main = tmux('show-option', '-qv', '-t', session, '@codex_hud_main_pane');
    tmux('send-keys', '-t', main, 'printf "%s" "${HUD_TEST_BEARER-unset}" > "$HOME/shell"', 'Enter');
    for (let i = 0; i < 100 && !read('shell'); i++) await delay(40);
    assert.equal(read('shell'), 'unset', 'the resumed shell does not inherit a token');
    tmux('kill-session', '-t', session);
  }
} finally {
  for (const client of clients) client.stdin.destroy();
  await stopTmux(env.TMUX_TMPDIR, 'outer');
  await waitForExit(clients);
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
}
console.log('test-wrapper-remote-env: PASS');
