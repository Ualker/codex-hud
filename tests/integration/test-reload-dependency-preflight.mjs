import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { recordTuiStart, useControlClient } from '../helpers/attached-wrapper.mjs';

const repo = fileURLToPath(new URL('../..', import.meta.url));
const root = fs.realpathSync(fs.mkdtempSync('/tmp/hud-preflight-'));
const dir = name => fs.mkdirSync(path.join(root, name), { recursive: true, mode: 0o700 });
const checkout = dir('checkout'), bin = dir('bin');
const env = {
  HOME: dir('home'), TMPDIR: root, TMUX_TMPDIR: dir('socket'), TERM: 'xterm-256color',
  PATH: bin + path.delimiter + process.env.PATH, SHELL: '/bin/sh', LANG: 'C.UTF-8',
  npm_config_offline: 'true', npm_config_cache: dir('empty-cache'), CODEX_HUD_LOG_FILE: 'off',
};
const opts = { env, cwd: checkout, encoding: 'utf8', stdio: 'pipe', timeout: 30_000 };
const run = (program, ...args) => execFileSync(program, args, opts).trim();
const wrapper = path.join(checkout, 'bin/codex-hud');
const tmux = (...args) => run('tmux', ...args);
let client;
let stage = 'bootstrap';
let evidence = () => ({});

try {
  for (const name of ['bin', 'scripts', 'src', 'dist', 'install.sh', 'node_modules',
    'package.json', 'package-lock.json', 'tsconfig.json', '.npmrc']) {
    const source = path.join(repo, name);
    if (fs.existsSync(source)) fs.cpSync(source, path.join(checkout, name), { recursive: true, verbatimSymlinks: true });
  }
  run('bash', '-c', 'source scripts/build-lock.sh && record_dependency_inputs "$PWD"');
  run(process.execPath, 'scripts/build.mjs', 'check', checkout);
  const ready = path.join(env.HOME, 'codex-ready');
  fs.writeFileSync(path.join(bin, 'codex'), `#!/usr/bin/env node
require('node:fs').writeFileSync(process.env.HOME + '/codex-ready', String(process.pid));
setTimeout(() => {}, 120000);
`, { mode: 0o755 });
  useControlClient(bin);
  tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'bootstrap', 'exec sleep 120');
  client = spawn(wrapper, ['--new-session', '--no-daemon'], { env, cwd: checkout, stdio: ['pipe', 'ignore', 'pipe'] });
  let name, stderr = '';
  client.stderr.on('data', data => { stderr += data; });
  const option = key => tmux('show-option', '-qv', '-t', name, '@codex_hud_' + key);
  for (let i = 0; i < 200; i++) {
    name = tmux('list-sessions', '-F', '#{session_name}').split('\n').find(n => n !== 'bootstrap');
    if (name && fs.existsSync(ready) && option('diagnostics')) break;
    if (client.exitCode != null) break;
    await delay(50);
  }
  assert.ok(name && fs.existsSync(ready) && option('diagnostics'), 'missing live HUD or main pane: ' + stderr);
  recordTuiStart(path.join(env.HOME, '.codex'), Number(fs.readFileSync(ready)));
  const owner = () => JSON.parse(Buffer.from(option('diagnostics'), 'base64').toString()).pid;
  // The first diagnostic can precede the first binding. A transition from
  // unbound to a ready prompt must still abort a concurrent inspection.
  const isReady = () => {
    const encoded = option('bound');
    if (!encoded) return false;
    const binding = JSON.parse(Buffer.from(encoded, 'base64').toString());
    const { binding: state } = JSON.parse(Buffer.from(option('diagnostics'), 'base64').toString());
    return binding.freshPrompt === true && binding.ownerPid === owner() && !state.publicationPending &&
      state.lastCheckAt && (state.awaitingSessionId || state.source === 'session-ready');
  };
  for (let attempt = 0; attempt < 200 && !isReady(); attempt++) await delay(50);
  assert.ok(isReady(), 'preflight fixture did not publish a ready prompt');
  const panes = () => tmux('list-panes', '-t', name, '-F', '#{pane_id}:#{pane_pid}:#{pane_dead}');
  const original = [panes(), owner()];
  evidence = () => {
    const layout = tmux('list-panes', '-t', name, '-F',
      '#{pane_width}x#{pane_height}+#{pane_left}+#{pane_top}:#{pane_dead}').split('\n');
    return {
      layout: layout.filter(row => /^\d+x\d+\+\d+\+\d+:[01]$/.test(row)),
      sameProcesses: panes() === original[0], sameRenderer: owner() === original[1], ready: isReady(),
    };
  };
  const rejected = (expected, overrides = {}) => {
    for (const flags of [[], ['--dry-run']]) {
      const result = spawnSync(wrapper, ['--reload', '--target', name, ...flags],
        { ...opts, env: { ...env, ...overrides } });
      stage = (flags.length ? 'preview' : 'reload') + ' preflight (' +
        (Object.keys(overrides)[0] ?? 'launcher') + ')';
      const diagnostic = result.stderr.replaceAll(root, '<fixture>').slice(-600);
      assert.equal(result.status, 1, stage + ': ' + diagnostic);
      assert.match(result.stderr, expected, stage + ': ' + diagnostic);
      assert.deepEqual([panes(), owner()], original, 'preflight keeps the healthy renderer running');
    }
  };
  rejected(/CODEX_HUD_AGENT_INACTIVITY_TIMEOUT_MS/, { CODEX_HUD_AGENT_INACTIVITY_TIMEOUT_MS: '0' });
  rejected(/CODEX_HUD_HIDE_TITLES/, { CODEX_HUD_HIDE_TITLES: 'invalid' });
  rejected(/CODEX_HUD_LANG/, { CODEX_HUD_LANG: 'unsupported' });
  const launcher = path.join(checkout, 'bin/codex-hud-observer');
  fs.renameSync(launcher, launcher + '.saved');
  rejected(/Restore a readable, valid/);
  fs.writeFileSync(launcher, 'if true; then\n');
  rejected(/Restore a readable, valid/);
  fs.renameSync(launcher + '.saved', launcher);
  const internal = path.join(checkout, 'node_modules/chokidar/handler.js');
  // Only mutate the private copy, even when the source uses linked modules.
  assert.ok(fs.realpathSync(internal).startsWith(checkout + path.sep));
  fs.renameSync(internal, internal + '.saved');
  run('bash', '-c', 'source scripts/build-lock.sh && runtime_dependencies_present "$PWD"');
  stage = 'dependency checks';
  const launch = spawnSync(process.execPath, ['scripts/build.mjs', 'check', checkout, '--namespace'], opts);
  assert.equal(launch.status, 1, 'normal startup must request repair before opening a new session');
  assert.match(launch.stderr, /Cannot load HUD runtime/);
  const failed = spawnSync(wrapper, ['--reload', '--target', name], opts);
  assert.equal(failed.status, 1, failed.stdout + failed.stderr);
  assert.match(failed.stdout + failed.stderr, /Cannot load HUD dependencies/);
  const doctor = JSON.parse(run(process.execPath, 'dist/doctor.js', '--json'));
  assert.equal(doctor.hud.buildPending, false, 'the compiled files themselves are still intact');
  assert.ok(doctor.errors.some(message => message.includes('Cannot load HUD dependencies')));
  const report = spawnSync(wrapper, ['--doctor', '--strict', '--json'], opts);
  assert.ok(JSON.parse(report.stdout).strict.issues.some(i => i.code === 'dependencies'));
  assert.deepEqual([panes(), owner()], original, 'failed preflight must leave the original pane and observer untouched');
  process.kill(original[1], 0);
  fs.renameSync(internal + '.saved', internal);
  run('bash', '-c', 'source scripts/build-lock.sh && verify_renderer_imports "$PWD"');
  // A server started under a different Node installation must not switch
  // the renderer away from the Node that successfully checked the checkout.
  stage = 'replacement node and identity';
  const stale = dir('stale-node');
  fs.writeFileSync(path.join(stale, 'node'), '#!/bin/sh\nexit 99\n', { mode: 0o755 });
  tmux('set-environment', '-t', name, 'PATH', stale + path.delimiter + env.PATH);
  assert.match(run(wrapper, '--reload', '--target', name), /Reloaded observer/);
  assert.notEqual(owner(), original[1]);
  fs.appendFileSync(path.join(checkout, 'bin/codex-hud-observer'), '\n# launcher update\n');
  const updated = JSON.parse(run(process.execPath, 'dist/doctor.js', '--json'));
  assert.notEqual(updated.hud.buildId, doctor.hud.buildId, 'launcher-only changes invalidate the resident build');
  console.log('test-reload-dependency-preflight: PASS');
} catch (error) {
  let snapshot;
  try { snapshot = evidence(); } catch { snapshot = { unavailable: true }; }
  const summary = JSON.stringify({ stage, ...snapshot });
  console.error('Preflight fixture', summary);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, '\nPreflight `' + summary + '`\n\n');
  throw error;
} finally {
  spawnSync('tmux', ['kill-server'], opts);
  client?.stdin.end();
  fs.rmSync(root, { recursive: true, force: true });
}
