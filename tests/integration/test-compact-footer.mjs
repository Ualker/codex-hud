import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { setTimeout as pause } from 'node:timers/promises';
import { CompactFooter, compactUsage } from '../../dist/observer/compact.js';
import { inspectFooter } from '../../dist/statusline/health.js';
import { executeSql } from '../helpers/sqlite.mjs';

const root = fs.realpathSync(fs.mkdtempSync('/tmp/hud-compact-'));
const socket = root + '/tmux-' + process.getuid() + '/default';
const viewer = root + '/viewer';
process.env.TMUX_TMPDIR = root;
delete process.env.TMUX;
delete process.env.TMUX_PANE;
process.env.CODEX_HUD_LOG_FILE = 'off';
const tm = (...args) => execFileSync('tmux', ['-u', '-f', '/dev/null', ...args], { stdio: 'pipe', encoding: 'utf8' }).trimEnd();
const realTime = Date.now;
let now = realTime();
const data = { session: { id: 'shown' }, contextUsage: { percent: 31 },
  rateLimits: { primary: { window_minutes: 10080, used_percent: 22, resets_at: now / 1000 + 60 },
    secondary: { window_minutes: 300, used_percent: 44, resets_at: now / 1000 + 10 } } };
const expected = 'HUD CTX 31% used 5h 56% 7d 78% left';
assert.equal(compactUsage(data, 'shown', now), expected);
assert.equal(compactUsage(data, 'other', now), 'HUD CTX - 5h 56% 7d 78% left');
assert.equal(compactUsage(data, 'shown', now + 10000), 'HUD CTX 31% used 7d 78% left');
assert.equal(compactUsage({ ...data, paneFreshSession: true }, 'shown', now + 60000), 'HUD CTX -');
assert.equal(compactUsage({ ...data, pendingBytes: 4 }, 'shown', now + 60000), 'HUD Binding');
try {
  const frame = ['────', '› Ask Codex to do anything', '────', '  GPT · Ready', '  ← for agents · ? for shortcuts'];
  const body = '\x1b[2J\x1b[26;1H' + frame.join('\r\n') + '\x1b[27;3H\x1b[?25h';
  const main = tm('new-session', '-dP', '-F', '#{pane_id}', '-x', '114', '-y', '30',
    '--', 'bash', '-c', 'printf "%s" "$1"; exec sleep 90', 'fixture', body);
  const field = name => tm('display-message', '-pt', main, '#{' + name + '}');
  const option = (name, value) => tm('set-option', '-p', '-t', main, '@codex_hud_' + name, value);
  const job = { server: Number(field('pid')), token: 'b'.repeat(32) };
  const channel = 'c'.repeat(32);
  const mainPid = Number(field('pane_pid'));
  const height = Number(field('pane_height'));
  const inherited = field('status-right');
  const compact = new CompactFooter({ main, mainPid, supervisor: process.pid, height, job }, channel);
  for (const [key, value] of Object.entries({ main_pane: main, layout: 'native', job: job.token,
    provider: 'shared', supervisor: String(process.pid), channel })) option(key, value);
  const screen = () => inspectFooter(main, mainPid, height, channel);
  for (let i = 0; (await screen()).visible !== 'classic' && i < 50; i++) await pause(50);
  assert.equal((await screen()).visible, 'classic');
  Date.now = () => now;
  const db = root + '/logs.sqlite';
  const owner = 'pid:17:fixture';
  const row = (id, pid, ms) => `(${id}, '${pid}', ${Math.floor(ms / 1000)}, ${ms % 1000 * 1e6})`;
  executeSql(db, 'CREATE TABLE logs(id INTEGER PRIMARY KEY, process_uuid, ts, ts_nanos)');
  let cursor = 1;
  const tick = async (override = {}, when, info = data) => {
    now += 3100;
    await compact.tick(info, { reliability: 'verified', source: 'daemon-connection', sessionId: 'shown',
      daemonLogPath: db, daemonLogRowId: cursor, daemonProcessUuid: owner, daemonConnectionId: 1,
      tuiPid: 1, tuiStartedAt: 1, paneId: main, lastCheckAt: now, ...override }, when);
  };
  await tick({}, now);
  assert.equal(field('status-right'), inherited, 'a recent activity request prevents polling');
  option('job', 'd'.repeat(32));
  await tick();
  assert.equal(field('status-right'), inherited, 'job generation changed');
  option('job', job.token);
  tm('set-option', '-t', main, 'status-right', '');
  const blank = tm('show-options', '-qt', main, 'status-right');
  assert.equal(field('status-right'), '');
  await tick();
  assert.equal(tm('show-options', '-qt', main, 'status-right'), blank, 'empty personal option respected');
  tm('set-option', '-ut', main, 'status-right');
  tm('set-option', '-t', main, 'status-right-length', '32');
  await tick();
  assert.equal(field('status-right'), inherited, 'do not open for the shorter placeholder alone');
  tm('set-option', '-t', main, 'status-right-length', '38');
  await tick();
  // The UI has changed. A fresh check still cannot use the old CTX if
  // the daemon's next batch is missing or beyond the processed cursor.
  executeSql(db, 'INSERT INTO logs VALUES ' + [row(1, owner, now - 1), row(2, 'pid:17:other', now + 1),
    row(3, owner, now + 2)].join(','));
  cursor = 2;
  await tick();
  assert.match(field('T:status-right'), /^HUD Binding /, 'neither a different daemon nor a future row can confirm CTX');
  cursor = 3;
  await tick();
  assert.equal(field('T:status-right'), 'HUD CTX 31% used 7d 78% left');
  assert.equal((await screen()).compact, true);
  // A real client must see the reading in the status row. Querying the
  // pane format alone would miss an option with the wrong tmux scope.
  const client = tm('-S', viewer, 'new-session', '-dP', '-F', '#{pane_id}', '-x', '114', '-y', '31',
    '--', 'env', '-u', 'TMUX', '-u', 'TMUX_PANE', 'tmux', '-u', '-S', socket, 'attach-session', '-t', field('session_id'));
  const statusRow = () => tm('-S', viewer, 'capture-pane', '-pt', client).split('\n').at(-1);
  for (let i = 0; !statusRow().includes('HUD CTX') && i < 100; i++) await pause(50);
  assert.match(statusRow(), /HUD CTX 31% used 7d 78% left$/);
  const heavy = { ...data, contextUsage: { percent: 100 }, rateLimits: {
    primary: { window_minutes: 10080, used_percent: 0, resets_at: now / 1000 + 600 },
    secondary: { window_minutes: 300, used_percent: 0, resets_at: now / 1000 + 600 },
  } };
  async function resize(columns) {
    tm('-S', viewer, 'resize-window', '-t', client, '-x', String(columns), '-y', '31');
    for (let i = 0; i < 100 && field('pane_width') !== String(columns); i++) await pause(30);
    assert.equal(Number(field('pane_width')), columns);
  }
  async function expectUsage(expected) {
    await tick({}, undefined, heavy);
    for (let i = 0; !statusRow().endsWith(expected) && i < 130; i++) await pause(40);
    assert.ok(statusRow().endsWith(expected), JSON.stringify({ expected, shown: statusRow() }));
    assert.equal((await screen()).compact, true);
  }
  await resize(36);
  assert.equal((await screen()).compact, false, 'a clipped old value is not a healthy fallback');
  await expectUsage('C100% 5h100% 7d100% left');
  await resize(42);
  await expectUsage('CTX 100% 5h 100% 7d 100% left');
  await resize(65);
  tm('set-option', '-t', main, 'status-left-length', '39');
  tm('set-option', '-t', main, 'status-left', 'X'.repeat(39));
  await expectUsage('C100% 5h100% 7d100% left');
  tm('set-option', '-t', main, 'status-left-length', '46');
  assert.equal((await screen()).blocked, 'width');
  await tick();
  assert.equal(field('status-right'), inherited);
  tm('set-option', '-ut', main, 'status-left');
  tm('set-option', '-ut', main, 'status-left-length');
  await resize(114);
  tm('set-option', '-t', main, 'status-format[0]', '#{?window_bell_flag,#{status-right},my custom status}');
  await tick();
  assert.equal((await screen()).blocked, 'layout');
  assert.equal((await screen()).compact, false);
  assert.equal(field('status-right'), inherited, 'conditional custom layouts must be left alone');
  tm('set-option', '-ut', main, 'status-format');
  await tick();
  for (let i = 0; !statusRow().includes('--migrate') && i < 40; i++) await pause(30);
  assert.ok(statusRow().includes('--target ' + main + ' --dry-run'), 'tmux must not treat the pane ID as a time format');
  executeSql(db, 'INSERT INTO logs VALUES ' + row(++cursor, owner, now + 1));
  await expectUsage('HUD CTX 100% used 5h 100% 7d 100% left');
  const peer = tm('new-window', '-dP', '-F', '#{pane_id}', '-t', field('session_id') + ':', 'exec sleep 60');
  await tick();
  assert.equal(field('status-right'), inherited, 'a new user window recovers the whole session status');
  tm('kill-pane', '-t', peer);
  await tick();
  assert.match(field('T:status-right'), /^HUD Binding/);
  await tick({ reliability: 'pending' });
  assert.equal(field('status-right'), inherited);
  await tick({}, undefined, {});
  executeSql(db, 'INSERT INTO logs VALUES ' + row(++cursor, owner, now + 1));
  await tick({}, undefined, {});
  assert.equal(field('T:status-right'), 'HUD CTX -', 'missing readings clear stale percentages');
  tm('set-option', '-t', main, 'status-right', 'personal');
  await tick({ reliability: 'pending' });
  assert.equal(field('status-right'), 'personal', 'do not overwrite a concurrent user edit');
  assert.equal(Number(field('pane_pid')), mainPid);
  console.log('test-compact-footer: PASS (ownership, usage, aging, personal overrides, multiple windows)');
} finally {
  Date.now = realTime;
  for (const file of [viewer, socket]) spawnSync('tmux', ['-S', file, 'kill-server']);
  fs.rmSync(root, { recursive: true, force: true });
}
