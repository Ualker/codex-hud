import { stopTmux, waitForExit } from '../helpers/stop-tmux.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { getSessionsDir } from '../../dist/utils/codex-path.js';
import { createSessionWatcher } from '../../dist/collectors/file-watcher.js';
import { recordTuiStart, useControlClient } from '../helpers/attached-wrapper.mjs';
import { canonicalSessionMeta, readTmuxPaneIdentity, taskStarted, writeRolloutFile } from '../helpers/agent-rollout-fixture.mjs';
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hf-')));
const home = path.join(root, 'home'), codexHome = path.join(home, '.codex'), socket = path.join(root, 'socket');
fs.mkdirSync(home, { recursive: true }); fs.mkdirSync(socket);
const env = { ...process.env, HOME: home, TMUX_TMPDIR: socket, TERM: 'xterm-256color' };
for (const key of Object.keys(env)) if (/^(CODEX_HUD_|CMUX_)/.test(key) || ['TMUX', 'TMUX_PANE', 'CODEX_HOME', 'CODEX_SESSIONS_PATH'].includes(key)) delete env[key];
const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
const tmux = args => execFileSync('tmux', args, { env, encoding: 'utf8', timeout: 8000 }).trim();
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, label) {
  for (let i = 0; i < 200; i++) { if (check()) return; await delay(50); }
  assert.fail(label);
}
const oldHome = process.env.CODEX_HOME, oldSessions = process.env.CODEX_SESSIONS_PATH, originalHome = process.env.HOME;
let watcher, client;
try {
  process.env.HOME = home; delete process.env.CODEX_HOME; delete process.env.CODEX_SESSIONS_PATH;
  assert.equal(getSessionsDir(), path.join(codexHome, 'sessions'));
  process.env.CODEX_SESSIONS_PATH = path.join(root, 'bad-override');
  assert.throws(getSessionsDir, /CODEX_SESSIONS_PATH/);
  delete process.env.CODEX_SESSIONS_PATH;
  watcher = createSessionWatcher();
  const seen = []; watcher.onChange(file => { seen.push(file); }); watcher.start();
  // Real wrapper, first-use data root and a harmless foreground TUI.
  Object.assign(env, { PATH: root + path.delimiter + env.PATH, SHELL: '/bin/sh', CODEX_HUD_LOG_FILE: path.join(root, 'hud.log') });
  const ready = path.join(root, 'ready');
  fs.writeFileSync(path.join(root, 'codex'),
    '#!/usr/bin/env node\nrequire("node:fs").writeFileSync("ready",String(process.pid));setTimeout(() => {}, 120000);\n', { mode: 0o755 });
  useControlClient(root);
  tmux(['-f', '/dev/null', 'new-session', '-d', '-s', 'bootstrap', 'exec sleep 120']);
  const wrapper = path.join(process.cwd(), 'bin/codex-hud');
  client = spawn(wrapper, ['--new-session', '--no-daemon'], { cwd: root, env, stdio: ['pipe', 'ignore', 'pipe'] });
  let errors = '';
  client.stderr.on('data', data => { errors += data; });
  await until(() => fs.existsSync(ready) || client.exitCode != null, 'start Codex');
  assert.ok(fs.existsSync(ready), errors);
  const tuiPid = Number(fs.readFileSync(ready));
  const session = tmux(['list-sessions', '-F', '#{session_name}']).split('\n').find(s => s.startsWith('codex-hud-'));
  const { server, pane: main } = readTmuxPaneIdentity(tmux, session);
  const mainPid = tmux(['display-message', '-p', '-t', main, '#{pane_pid}']);
  const panes = () => tmux(['list-panes', '-s', '-t', session, '-F', '#{pane_id}']);
  assert.equal(panes(), main);
  const snapshot = key => JSON.parse(Buffer.from(tmux(['show-option', '-qv', '-t', session, '@codex_hud_' + key]), 'base64'));
  const reload = expected => {
    const previous = snapshot('diagnostics').pid;
    execFileSync(path.join(process.cwd(), 'bin/codex-hud'), ['--reload', '--target', session], { env, timeout: 15000 });
    const next = snapshot('diagnostics');
    assert.notEqual(next.pid, previous);
    assert.ok(next.binding.lastCheckAt);
    assert.equal(next.binding.sessionId, expected);
    assert.equal(next.binding.paneId, main);
    assert.equal(snapshot('bound').ownerPid, next.pid);
    if (!expected) assert.equal(snapshot('bound').freshPrompt, true);
  };
  await until(() => Boolean(tmux(['show-option', '-qv', '-t', session, '@codex_hud_diagnostics'])), 'diagnostics published');
  await until(() => snapshot('diagnostics').binding.lastCheckAt, 'first lookup');
  const first = snapshot('diagnostics');
  assert.equal(first.role, 'observer');
  assert.equal(first.build.version, JSON.parse(fs.readFileSync('package.json', 'utf8')).version);
  assert.equal(first.resources.refresh.paintedRows, 0, 'closed popup must not paint');
  assert.throws(() => execFileSync(wrapper, ['--reload', '--target', session],
    { env, stdio: 'pipe', timeout: 16000 }), /No verified thread or ready prompt.*--doctor --strict/,
  'an unbound process is not a ready prompt');
  assert.equal(snapshot('diagnostics').pid, first.pid, 'preflight fails before replacing the owner');
  assert.equal(snapshot('diagnostics').binding.source, 'unbound');
  assert.equal(tmux(['display-message', '-p', '-t', main, '#{pane_pid}']), mainPid);
  recordTuiStart(codexHome, tuiPid);
  await until(() => {
    const s = snapshot('diagnostics').binding;
    return !s.publicationPending && (s.awaitingSessionId || s.source === 'session-ready');
  }, 'confirmed first prompt');
  // The same missing location is valid as a lazy default, invalid as an
  // explicit saved override. Both hash to the same namespace.
  const settings = tmux(['show-option', '-qv', '-t', session, '@codex_hud_settings']);
  const explicit = { ...snapshot('settings'), CODEX_SESSIONS_PATH: path.join(codexHome, 'sessions') };
  tmux(['set-option', '-t', session, '@codex_hud_settings', Buffer.from(JSON.stringify(explicit)).toString('base64')]);
  assert.throws(() => execFileSync(wrapper, ['--reload', '--target', session],
    { env, stdio: 'pipe', timeout: 16000 }), /CODEX_SESSIONS_PATH.*not a directory/);
  assert.equal(snapshot('diagnostics').pid, first.pid);
  assert.deepEqual(snapshot('settings'), explicit);
  tmux(['set-option', '-t', session, '@codex_hud_settings', settings]);
  reload(null);
  const id = '019f3333-3333-7333-8333-333333333333';
  fs.mkdirSync(path.join(codexHome, 'shell_snapshots'), { recursive: true });
  fs.writeFileSync(path.join(codexHome, 'shell_snapshots', `${id}.${BigInt(Date.now()) * 1000000n}.sh`),
    `export TMUX=${quote(server)}\nexport TMUX_PANE=${quote(main)}\n`);
  const today = new Date();
  const date = [today.getFullYear(), String(today.getMonth() + 1).padStart(2, '0'), String(today.getDate()).padStart(2, '0')];
  const file = writeRolloutFile(codexHome, { sessionId: id, relativeDir: date.join('/'), timestampLabel: `${date.join('-')}T00-00-00`, records: [canonicalSessionMeta({ id, cwd: root, timestamp: today.toISOString() }), taskStarted()] });
  recordTuiStart(codexHome, tuiPid, id);
  await until(() => seen.includes(file), 'watcher detects first sessions directory and rollout');
  await until(() => {
    const value = tmux(['show-option', '-qv', '-t', session, '@codex_hud_bound']);
    try { return JSON.parse(Buffer.from(value, 'base64')).sessionId === id && snapshot('diagnostics').binding.sessionId === id && !snapshot('diagnostics').binding.publicationPending; } catch { return false; }
  }, 'renderer binds first rollout without restart');
  reload(id);
  // A batch refresh reuses the same registration and original thread.
  const current = snapshot('diagnostics');
  assert.match(current.build.id, /^[a-f0-9]{64}$/);
  assert.equal(current.build.mtimeMs, fs.statSync(path.join(process.cwd(), 'dist/index.js')).mtimeMs);
  const batch = (...args) => execFileSync(path.join(process.cwd(), 'bin/codex-hud'),
    ['--reload', '--all-dirs', ...args], { env, timeout: 15000, encoding: 'utf8' });
  assert.match(batch('--outdated'), /0 succeeded, 0 failed, 1 skipped/);
  assert.equal(snapshot('diagnostics').pid, current.pid);
  assert.match(batch(), /1 succeeded, 0 failed, 0 skipped/);
  const refreshed = snapshot('diagnostics');
  assert.notEqual(refreshed.pid, current.pid);
  assert.equal(refreshed.binding.sessionId, id);
  assert.equal(snapshot('bound').ownerPid, refreshed.pid);
  // Enter and SGR mouse interaction through the real popup are covered by test-native-panel.
  assert.equal(panes(), main);
  process.kill(tuiPid, 0);
  const report = JSON.parse(execFileSync(path.join(process.cwd(), 'bin/codex-hud'), ['--doctor', '--strict', '--json'],
    { env: { ...env, PATH: root + path.delimiter + env.PATH }, timeout: 15000, encoding: 'utf8' }));
  assert.equal(report.strict.ok, true, JSON.stringify(report.strict));
  assert.equal(report.strict.checked, 1);
  assert.equal(tmux(['display-message', '-p', '-t', main, '#{pane_pid}']), mainPid);
  assert.doesNotMatch(fs.existsSync(path.join(root, 'hud.log')) ? fs.readFileSync(path.join(root, 'hud.log'), 'utf8') : '', /sessions directory not found/);
} finally {
  client?.stdin.destroy();
  await watcher?.stop();
  await stopTmux(env.TMUX_TMPDIR);
  await waitForExit([client]);
  if (oldHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = oldHome;
  if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome;
  if (oldSessions === undefined) delete process.env.CODEX_SESSIONS_PATH; else process.env.CODEX_SESSIONS_PATH = oldSessions;
  fs.rmSync(root, { recursive: true, force: true });
}

console.log('test-first-session-runtime: PASS (missing root, watcher, real binding, main pane preserved)');
