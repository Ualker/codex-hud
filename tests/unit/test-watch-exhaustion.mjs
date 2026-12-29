import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hud-watch-system-')));
const config = path.join(home, 'config.toml');
const shell = path.join(home, 'shell_snapshots');
const snapshot = path.join(shell, 'latest.sh');
const sessions = path.join(home, 'sessions');
Object.assign(process.env, { HOME: home, CODEX_HOME: home, CODEX_SESSIONS_PATH: sessions,
  CHOKIDAR_USEPOLLING: '0', CHOKIDAR_INTERVAL: '60', CODEX_HUD_LOG_FILE: path.join(home, 'log') });
fs.mkdirSync(shell);
fs.mkdirSync(sessions);
fs.writeFileSync(config, '# initial');
const old = path.join(shell, 'existing.sh');
fs.writeFileSync(old, '# old');
const native = fs.watch;
let attempts = 0, configs = 0;
const events = [];
fs.watch = (file, ...args) => {
  if (!String(file).startsWith(home)) return native(file, ...args);
  attempts++;
  throw Object.assign(new Error('No native handles'), { code: 'EMFILE' });
};
syncBuiltinESMExports();
const { HudFileWatcher } = await import('../../dist/collectors/file-watcher.js');
const hud = new HudFileWatcher();
const until = async (test, description) => {
  for (let i = 0; i < 120 && !test(); i++) await pause(25);
  assert.ok(test(), description);
};
hud.onConfigChange(() => { configs++; });
hud.onRolloutChange((file, event) => events.push([file, event]));
try {
  hud.start();
  await until(() => attempts >= 3, 'exercise real native subscription failures');
  await pause(250);
  configs = 0;
  const count = attempts;
  fs.writeFileSync(config, '# changed after fallback');
  fs.writeFileSync(snapshot, '# new');
  const first = path.join(sessions, 'rollout-new.jsonl');
  fs.writeFileSync(first, '{}\n');
  await until(() => configs > 0 && events.some(([file]) => file === snapshot) &&
    events.some(([file]) => file === first), 'config, shell snapshots and session discovery recover together');
  assert.ok(!events.some(([file]) => file === old), 'no replay of historical shell snapshots');
  assert.equal(process.env.CHOKIDAR_USEPOLLING, '0', 'preserve the explicit launch choice');
  assert.equal(hud.getDiagnostics().configPolling, true);
  assert.equal(hud.getDiagnostics().shellPolling, true);
  fs.unlinkSync(snapshot);
  await until(() => events.some(([file, op]) => file === snapshot && op === 'unlink'), 'notice shell deletion');
  assert.equal(attempts, count, 'never loop on unavailable native handles');
  await hud.stop();
  const received = events.length;
  fs.writeFileSync(snapshot, '# after close');
  await pause(200);
  assert.equal(events.length, received);
} finally {
  fs.watch = native;
  syncBuiltinESMExports();
  await hud.stop();
  fs.rmSync(home, { recursive: true, force: true });
}
console.log('test-watch-exhaustion: PASS (EMFILE, explicit native setting, polling, cleanup)');
