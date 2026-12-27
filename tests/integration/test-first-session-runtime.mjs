import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { getSessionsDir } from '../../dist/utils/codex-path.js';
import { createSessionWatcher } from '../../dist/collectors/file-watcher.js';
import { visualLength } from '../../dist/render/colors.js';
import { recordTuiStart } from '../helpers/attached-wrapper.mjs';
import { canonicalSessionMeta, readTmuxPaneIdentity, taskStarted, writeRolloutFile } from '../helpers/agent-rollout-fixture.mjs';
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hf-')));
const home = path.join(root, 'home'), codexHome = path.join(home, '.codex'), socket = path.join(root, 'tmux');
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
let watcher;
try {
  process.env.HOME = home; delete process.env.CODEX_HOME; delete process.env.CODEX_SESSIONS_PATH;
  assert.equal(getSessionsDir(), path.join(codexHome, 'sessions'));
  process.env.CODEX_SESSIONS_PATH = path.join(root, 'bad-override');
  assert.throws(getSessionsDir, /CODEX_SESSIONS_PATH/);
  delete process.env.CODEX_SESSIONS_PATH;
  watcher = createSessionWatcher();
  const seen = []; watcher.onChange(file => { seen.push(file); }); watcher.start();
  const session = 'codex-hud-first-use';
  // Exercise the real liveness and strict checks with a harmless local TUI.
  fs.writeFileSync(path.join(root, 'codex'), '#!/usr/bin/env node\nsetTimeout(() => {}, 120000);\n', { mode: 0o755 });
  tmux(['-f', '/dev/null', 'new-session', '-d', '-s', session, '-x', '120', '-y', '30', '-c', root, process.execPath, 'codex']);
  const { server, pane: main } = readTmuxPaneIdentity(tmux, session);
  const mainPid = tmux(['display-message', '-p', '-t', main, '#{pane_pid}']);
  const command = `cd ${quote(root)} && exec env CODEX_HUD_CWD=${quote(root)} CODEX_HUD_MAIN_PANE=${quote(main)} CODEX_HUD_TMUX_SESSION=${session} CODEX_HUD_HEIGHT_FIT=0 CODEX_HUD_LOG_FILE=${quote(path.join(root, 'hud.log'))} bash ${quote(path.join(process.cwd(), 'bin/codex-hud-renderer'))}`;
  const hud = tmux(['split-window', '-d', '-v', '-l', '7', '-t', main, '-P', '-F', '#{pane_id}', command]);
  tmux(['set-option', '-t', session, '@codex_hud_pane', hud]);
  tmux(['set-option', '-t', session, '@codex_hud_main_pane', main]);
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
  const capture = () => tmux(['capture-pane', '-p', '-t', hud]);
  await until(() => capture().includes('Waiting for a Codex session'), 'renderer survives missing default sessions');
  await until(() => Boolean(tmux(['show-option', '-qv', '-t', session, '@codex_hud_diagnostics'])), 'diagnostics published');
  assert.throws(() => execFileSync(path.join(process.cwd(), 'bin/codex-hud'), ['--reload', '--target', session],
    { env, stdio: 'pipe', timeout: 16000 }), /old HUD .* has been replaced.*--doctor --strict/,
  'an unbound process is not a ready prompt');
  assert.equal(snapshot('diagnostics').binding.source, 'unbound');
  assert.equal(tmux(['display-message', '-p', '-t', main, '#{pane_pid}']), mainPid);
  recordTuiStart(codexHome, mainPid);
  reload(null);
  const id = '019f3333-3333-7333-8333-333333333333';
  fs.mkdirSync(path.join(codexHome, 'shell_snapshots'), { recursive: true });
  fs.writeFileSync(path.join(codexHome, 'shell_snapshots', `${id}.${BigInt(Date.now()) * 1000000n}.sh`),
    `export TMUX=${quote(server)}\nexport TMUX_PANE=${quote(main)}\n`);
  const today = new Date();
  const date = [today.getFullYear(), String(today.getMonth() + 1).padStart(2, '0'), String(today.getDate()).padStart(2, '0')];
  const file = writeRolloutFile(codexHome, { sessionId: id, relativeDir: date.join('/'), timestampLabel: `${date.join('-')}T00-00-00`, records: [canonicalSessionMeta({ id, cwd: root, timestamp: today.toISOString() }), taskStarted()] });
  recordTuiStart(codexHome, mainPid, id);
  await until(() => seen.includes(file), 'watcher detects first sessions directory and rollout');
  await until(() => {
    const value = tmux(['show-option', '-qv', '-t', session, '@codex_hud_bound']);
    try { return JSON.parse(Buffer.from(value, 'base64')).sessionId === id; } catch { return false; }
  }, 'renderer binds first rollout without restart');
  reload(id);
  // Register this renderer exactly as the wrapper would. Exercise the
  // selective batch guard against real diagnostics, including a live binding.
  const current = snapshot('diagnostics');
  assert.match(current.build.id, /^[a-f0-9]{64}$/);
  assert.equal(current.build.mtimeMs, fs.statSync(path.join(process.cwd(), 'dist/index.js')).mtimeMs);
  for (const [key, value] of Object.entries({ root: process.cwd(), namespace: current.namespace, cwd: root })) {
    tmux(['set-option', '-t', session, '@codex_hud_' + key, value]);
  }
  const batch = (...args) => execFileSync(path.join(process.cwd(), 'bin/codex-hud'),
    ['--reload', '--all-dirs', ...args], { env, timeout: 15000, encoding: 'utf8' });
  assert.match(batch('--outdated'), /0 succeeded, 0 failed, 1 skipped/);
  assert.equal(snapshot('diagnostics').pid, current.pid);
  assert.match(batch(), /1 succeeded, 0 failed, 0 skipped/);
  const refreshed = snapshot('diagnostics');
  assert.notEqual(refreshed.pid, current.pid);
  assert.equal(refreshed.binding.sessionId, id);
  assert.equal(snapshot('bound').ownerPid, refreshed.pid);
  // Exercise both ways of opening the bound row in an actual HUD PTY.
  tmux(['select-pane', '-t', hud]);
  for (const input of ['Enter', 'click']) {
    tmux(['send-keys', '-t', hud, 'C-t']);
    await until(() => capture().split('\n').some(line => line.startsWith('> ') && line.includes('[me]')),
      'overview highlights the bound session');
    await delay(150); // Separate intentional Enter from a single pasted Ctrl+T, Enter sequence.
    if (input === 'Enter') tmux(['send-keys', '-t', hud, 'Enter']);
    else {
      const lines = capture().split('\n');
      const row = lines.findIndex(line => line.includes('[me]'));
      const col = visualLength(lines[row].split('[me]')[0]) + 2;
      tmux(['send-keys', '-l', '-t', hud, `\x1b[<0;${col};${row + 1}M\x1b[<0;${col};${row + 1}m`]);
    }
    await until(() => capture().includes('View: single') && snapshot('ui').preferences.mode === 'single',
      input + ' on [me] must open single view');
    assert.equal(tmux(['display-message', '-p', '-t', session, '#{pane_id}']), hud);
    assert.equal(snapshot('bound').sessionId, id);
  }
  tmux(['select-pane', '-t', main]);
  const report = JSON.parse(execFileSync(path.join(process.cwd(), 'bin/codex-hud'), ['--doctor', '--strict', '--json'],
    { env: { ...env, PATH: root + path.delimiter + env.PATH }, timeout: 15000, encoding: 'utf8' }));
  assert.equal(report.strict.ok, true, JSON.stringify(report.strict));
  assert.equal(report.strict.checked, 1);
  assert.equal(tmux(['display-message', '-p', '-t', main, '#{pane_pid}']), mainPid);
  assert.doesNotMatch(fs.existsSync(path.join(root, 'hud.log')) ? fs.readFileSync(path.join(root, 'hud.log'), 'utf8') : '', /sessions directory not found/);
  console.log('test-first-session-runtime: PASS (missing root, watcher, real binding, main pane preserved)');
} finally {
  await watcher?.stop();
  try { tmux(['kill-server']); } catch {}
  if (oldHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = oldHome;
  if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome;
  if (oldSessions === undefined) delete process.env.CODEX_SESSIONS_PATH; else process.env.CODEX_SESSIONS_PATH = oldSessions;
  fs.rmSync(root, { recursive: true, force: true });
}
