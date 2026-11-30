import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { findActiveRollouts } from '../../dist/collectors/rollout-discovery.js';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { executeSql } from '../helpers/sqlite.mjs';
import { OverviewRollouts } from '../../dist/collectors/overview-rollouts.js';

const root = fs.realpathSync(fs.mkdtempSync('/tmp/hud-peer-'));
const codexHome = path.join(root, 'codex');
const sessionsDir = path.join(codexHome, 'sessions');
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(CODEX_|CMUX_|TMUX|NODE_OPTIONS|NO_COLOR)/.test(key)));
Object.assign(env, { HOME: root, CODEX_HOME: codexHome, TMUX_TMPDIR: root, TERM: 'xterm-256color', NO_COLOR: '1' });
process.env.CODEX_HOME = codexHome;
delete process.env.CODEX_SESSIONS_PATH;
const tmux = args => execFileSync('tmux', args, { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const now = Date.now();
const event = (type, payload) => JSON.stringify({ type, timestamp: new Date().toISOString(), payload }) + '\n';
function makeFile(index, daysAgo, project, storage = sessionsDir) {
  const date = new Date(now - daysAgo * 86400000);
  const directory = path.join(storage, String(date.getFullYear()), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0'));
  fs.mkdirSync(directory, { recursive: true });
  const id = '11111111-0000-7000-8000-' + String(index).padStart(12, '0');
  const file = path.join(directory, 'rollout-' + date.toISOString().slice(0, 19).replaceAll(':', '-') + '-' + id + '.jsonl');
  fs.writeFileSync(file, event('session_meta', { id, cwd: path.join(root, project), source: 'cli' }) +
    event('event_msg', { type: 'task_started', turn_id: 'initial' }) + event('event_msg', { type: 'task_complete', turn_id: 'initial' }));
  return file;
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(condition, timeout, message) {
  const end = Date.now() + timeout;
  while (!condition() && Date.now() < end) await sleep(40);
  assert.ok(condition(), message);
}

let hud, closed;
try {
  const local = makeFile(1, 0, 'today-project');
  const peer = makeFile(2, 4, 'resumed-project');
  const foreign = makeFile(3, 5, 'another-account', path.join(root, 'foreign'));
  const stale = makeFile(4, 0, 'stale');
  fs.utimesSync(stale, (now - 7200000) / 1000, (now - 7200000) / 1000);
  const openSync = fs.openSync;
  let staleContentReads = 0;
  fs.openSync = function(file, ...args) {
    if (file === stale) staleContentReads++;
    return openSync.call(this, file, ...args);
  };
  syncBuiltinESMExports();
  try {
    findActiveRollouts(1800, undefined, 1);
    await new OverviewRollouts().find(now);
    assert.equal(staleContentReads, 0, 'exclude stale files before opening their JSONL content');
  } finally {
    fs.openSync = openSync;
    syncBuiltinESMExports();
  }
  const read = async () => (await new OverviewRollouts().find(now)).map(file => file.path).sort();
  assert.deepEqual(await read(), [local, peer].sort(), 'legacy stores find old directories by last write');
  const quote = value => "'" + value.replaceAll("'", "''") + "'";
  const db = path.join(codexHome, 'state_5.sqlite');
  executeSql(db, 'CREATE TABLE threads(id TEXT, rollout_path TEXT, updated_at INTEGER, archived INTEGER);' +
    [peer, foreign].map((file, i) => `INSERT INTO threads VALUES ('${i}', ${quote(file)}, ${Math.floor(now / 1000)}, 0);`).join('\n'));
  assert.deepEqual(await read(), [local, peer].sort(), 'indexed paths stay inside the configured sessions root');

  tmux(['-f', '/dev/null', 'new-session', '-d', '-s', 'dashboard', 'exec sleep 60']);
  const clock = path.join(root, 'clock.cjs');
  // Advance the wall clock only after startup. Real watcher and rendering timers keep their production intervals.
  fs.writeFileSync(clock, 'const real = Date.now; let shift = 0; Date.now = () => real() + shift; process.on("SIGCONT", () => { shift = 660000; });');
  const entry = fileURLToPath(new URL('../../dist/index.js', import.meta.url));
  hud = spawn(process.execPath, ['--require', clock, entry], { env: { ...env, CODEX_HUD_MODE: 'overview',
    CODEX_HUD_CWD: root, CODEX_HUD_TMUX_SESSION: 'dashboard', CODEX_HUD_LOG_FILE: path.join(root, 'hud.log'),
    COLUMNS: '130', LINES: '8' }, stdio: ['pipe', 'pipe', 'pipe'] });
  closed = new Promise(resolve => hud.once('close', resolve));
  let screen = '', errors = '';
  hud.stdout.on('data', chunk => { screen = (screen + chunk).slice(-50_000); });
  hud.stderr.on('data', chunk => { errors += chunk; });
  const cadence = () => {
    const raw = tmux(['show-option', '-qv', '-t', 'dashboard', '@codex_hud_diagnostics']);
    return raw && JSON.parse(Buffer.from(raw, 'base64')).cadence;
  };
  await until(() => /resumed-project[^\n]*Idle/.test(screen), 10000, 'idle peer visible');
  hud.kill('SIGCONT');
  await until(() => cadence()?.deepIdle, 15000, 'real deep-idle schedule selected');
  assert.equal(cadence().overviewMs, 30000);
  await sleep(1100);
  screen = '';
  const start = performance.now();
  fs.appendFileSync(peer, event('event_msg', { type: 'task_started', turn_id: 'resumed' }));
  await until(() => /resumed-project[^\n]*Thinking/.test(screen), 5000, 'other existing rollout wakes overview');
  assert.equal(errors, '');
  console.log(`test-overview-resumed-peer: PASS (peer repaint ${Math.round(performance.now() - start)} ms)`);
} finally {
  if (hud) { hud.kill('SIGTERM'); await closed; }
  try { tmux(['kill-server']); } catch { /* Server was not started. */ }
  fs.rmSync(root, { recursive: true, force: true });
}
