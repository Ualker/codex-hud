#!/usr/bin/env bash
# Use a private, long-lived tmux server. Observe the effective environment
# inside each real observer process, independently of the stored settings.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { recordTuiStart, useControlClient } from './tests/helpers/attached-wrapper.mjs';

const root = fs.realpathSync(fs.mkdtempSync('/tmp/hud-env-'));
const dir = name => fs.mkdirSync(path.join(root, name), { recursive: true, mode: 0o700 });
const bin = dir('bin');
const wrapper = path.resolve('bin/codex-hud');
const env = {
  HOME: dir('home'), TMUX_TMPDIR: dir('socket'), TMPDIR: root, SHELL: '/bin/sh',
  TERM: 'xterm-256color', PATH: bin + path.delimiter + process.env.PATH, LANG: 'C.UTF-8',
  NODE_OPTIONS: '--require=' + root + '/capture.cjs', npm_config_offline: 'true',
};
const options = { env, encoding: 'utf8', stdio: 'pipe', cwd: root, timeout: 30_000 };
const tmux = (...args) => execFileSync('tmux', args, options).trim();
const start = {
  CODEX_HUD_NOTIFY_CMD: String.raw`printf "%s" "it'\''s done: $CODEX_HUD_EVENT"`,
  CODEX_HUD_TOOL_DETAILS: 'full', CODEX_HUD_DETAILS: 'full', CODEX_HUD_LANG: 'zh',
  CHOKIDAR_USEPOLLING: '1', CHOKIDAR_INTERVAL: '333', NO_COLOR: '1',
};
const update = { CODEX_HUD_NOTIFY_CMD: 'printf "updated"', CODEX_HUD_LANG: 'en' };
const watched = [...Object.keys(start), 'CODEX_HUD_LOG_FILE'];
let client, name, stderr = '';

async function until(test, message) {
  for (let i = 0; i < 200; ++i) {
    if (test()) return;
    if (client.exitCode !== null) break;
    await delay(50);
  }
  assert.fail(message + ': ' + stderr);
}

try {
  useControlClient(bin);
  const ready = path.join(env.HOME, 'ready');
  fs.writeFileSync(path.join(bin, 'codex'), `#!/usr/bin/env node
require('node:fs').writeFileSync(process.env.HOME + '/ready', String(process.pid));
setTimeout(() => {}, 120000);
`, { mode: 0o755 });
  fs.writeFileSync(path.join(root, 'capture.cjs'), `
if (process.argv[2] === '--observe') {
  const timer = setInterval(() => {
    if (!process.env.CODEX_HUD_MAIN_PANE) return;
    clearInterval(timer);
    const fields = ${JSON.stringify(watched)}.concat('CODEX_HUD_MAIN_PANE', 'CODEX_HUD_TMUX_SESSION');
    const values = Object.fromEntries(fields.map(key => [key, process.env[key]]));
    require('node:fs').writeFileSync(process.env.HOME + '/' + process.pid, JSON.stringify(values));
  }, 10);
  timer.unref();
}
`);
  execFileSync('tmux', ['-f', '/dev/null', 'new-session', '-d', '-s', 'bootstrap', 'exec sleep 120'], {
    ...options,
    env: { ...env, CHOKIDAR_USEPOLLING: '0', CODEX_HUD_LOG_FILE: root + '/stale-log', CODEX_HUD_LANG: 'en',
      CODEX_HUD_DETAILS: 'full', CODEX_HUD_TOOL_DETAILS: 'full', NO_COLOR: '1' },
  });
  client = spawn(wrapper, ['--new-session', '--no-daemon'],
    { cwd: root, env: { ...env, ...start }, stdio: ['pipe', 'ignore', 'pipe'] });
  client.stderr.on('data', data => { stderr += data; });
  await until(() => {
    name = tmux('list-sessions', '-F', '#{session_name}').split('\n').find(n => n.startsWith('codex-hud-'));
    return name && fs.existsSync(ready);
  }, 'missing attached Codex client');
  const codex = fs.readFileSync(ready, 'utf8');
  recordTuiStart(path.join(env.HOME, '.codex'), Number(codex));
  const main = tmux('show-option', '-qv', '-t', name, '@codex_hud_main_pane');
  const panes = () => tmux('list-panes', '-s', '-t', name, '-F', '#{pane_id}:#{pane_pid}:#{pane_dead}');
  const initial = panes();
  assert.match(initial, /^%\d+:\d+:0$/);
  assert.equal(initial.split(':')[0], main);
  const option = key => tmux('show-option', '-qv', '-t', main, '@codex_hud_' + key);
  const decode = key => {
    const encoded = option(key);
    return encoded && JSON.parse(Buffer.from(encoded, 'base64').toString());
  };
  const owner = () => decode('diagnostics')?.pid;
  const check = async expected => {
    await until(() => {
      const binding = decode('bound');
      const runtime = decode('diagnostics');
      return binding?.freshPrompt && binding.ownerPid === runtime?.pid &&
        runtime.binding.awaitingSessionId && !runtime.binding.waitingReason &&
        fs.existsSync(path.join(env.HOME, String(runtime.pid)));
    }, 'missing verified observer');
    const pid = owner();
    const actual = JSON.parse(fs.readFileSync(path.join(env.HOME, String(pid)), 'utf8'));
    assert.deepEqual(actual, { ...expected, CODEX_HUD_MAIN_PANE: main, CODEX_HUD_TMUX_SESSION: name });
    const resources = decode('diagnostics').resources;
    assert.equal(Boolean(resources.subscriptions.pollMs), expected.CHOKIDAR_USEPOLLING === '1');
    if (expected.CHOKIDAR_INTERVAL) assert.equal(resources.subscriptions.pollMs, Number(expected.CHOKIDAR_INTERVAL));
    assert.equal(panes(), initial);
    assert.equal(fs.readFileSync(ready, 'utf8'), codex);
    process.kill(Number(codex), 0);
    return pid;
  };
  const first = await check(start);
  assert.ok(option('settings'), 'missing observer settings');
  const program = tmux('display-message', '-p', '-t', main, '#{pane_start_command}');
  assert.doesNotMatch(program, /CODEX_HUD_(LOG_FILE|NOTIFY_CMD)|CODEX_HUD_EVENT/);
  assert.ok(!program.includes(option('settings')), 'encoded settings must stay out of the launch command');

  // Reject invalid settings without changing the running observer.
  const saved = option('settings');
  const rejected = spawnSync(wrapper, ['--reload'], {
    ...options, env: { ...env, CODEX_HUD_LANG: 'unknown' },
  });
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /CODEX_HUD_LANG must be en or zh/);
  assert.equal(option('settings'), saved);
  assert.equal(owner(), first);

  const output = execFileSync(wrapper, ['--reload'], { ...options, env: { ...env, ...update } });
  assert.match(output, /Reloaded observer/);
  assert.doesNotMatch(output, /printf|CODEX_HUD_EVENT/);
  // A non-interactive reload does not necessarily read the same shell rc.
  const second = await check({ ...start, ...update });
  assert.notEqual(second, first);
  const invalid = spawnSync(wrapper, ['--reload'], { ...options, env: { ...env, CHOKIDAR_USEPOLLING: 'oops' } });
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /CHOKIDAR_USEPOLLING must be a boolean/);
  assert.equal(owner(), second);
  const off = { ...env, CHOKIDAR_USEPOLLING: 'off', CHOKIDAR_INTERVAL: '', NO_COLOR: '',
    CODEX_HUD_TOOL_DETAILS: '', CODEX_HUD_DETAILS: '', CODEX_HUD_LANG: '' };
  assert.match(execFileSync(wrapper, ['--reload', '--dry-run'], { ...options, env: off }), /watcher native/);
  assert.equal(owner(), second);
  execFileSync(wrapper, ['--reload'], { ...options, env: off });
  assert.notEqual(await check({ CHOKIDAR_USEPOLLING: '0' }), second);
  assert.equal(fs.existsSync(root + '/stale-log'), false);

  // Older split sessions have no observer. Preserve both original commands.
  const legacy = 'codex-hud-legacy';
  const oldMain = tmux('new-session', '-d', '-s', legacy, '-P', '-F', '#{pane_id}', 'exec sleep 120');
  const oldHud = tmux('split-window', '-d', '-t', oldMain, '-P', '-F', '#{pane_id}', 'exec sleep 120');
  tmux('set-option', '-t', legacy, '@codex_hud_main_pane', oldMain);
  tmux('set-option', '-t', legacy, '@codex_hud_pane', oldHud);
  const oldPanes = () => tmux('list-panes', '-t', legacy, '-F', '#{pane_id}:#{pane_pid}:#{pane_start_command}');
  const before = oldPanes();
  const result = spawnSync(wrapper, ['--reload', '--target', legacy], options);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /No registered single-pane observer/);
  assert.match(result.stderr, /--migrate --target codex-hud-legacy --dry-run/);
  for (const args of [['--target', oldHud], ['--target', oldMain], ['--target', legacy, '--dry-run']]) {
    const attempt = spawnSync(wrapper, ['--migrate', ...args], options);
    assert.equal(attempt.status, 1, 'an unverified split is never migratable');
    assert.equal(oldPanes(), before);
  }
  const sweep = execFileSync(wrapper, ['--reload', '--all-dirs', '--outdated'], options);
  assert.match(sweep, /Skipped codex-hud-legacy .legacy split/);
  assert.match(sweep, /0 succeeded, 0 failed, 2 skipped/);
  assert.equal(oldPanes(), before);
  console.log('test-wrapper-env-passthrough: PASS');
} finally {
  client?.stdin.destroy();
  spawnSync('tmux', ['kill-server'], options);
  fs.rmSync(root, { recursive: true, force: true });
}
JS
