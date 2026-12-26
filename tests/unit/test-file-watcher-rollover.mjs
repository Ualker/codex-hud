import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { syncBuiltinESMExports } from 'node:module';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hud-watcher-rollover-')));
const sessions = path.join(root, 'sessions');
// This case counts native handles. test-file-watcher covers directory polling.
process.env.CHOKIDAR_USEPOLLING = '0';
const realNow = Date.now;
let offset = new Date(2026, 10, 30, 12).getTime() - realNow();
Date.now = () => realNow() + offset;
// Advance day-long timers explicitly while chokidar uses real short timers
// and OS events. A loaded test runner cannot race the simulated midnight.
const realTimeout = globalThis.setTimeout;
const longTimers = [];
globalThis.setTimeout = (fn, ms, ...args) => {
  const timer = realTimeout(fn, ms, ...args);
  if (ms >= 60 * 60 * 1000) longTimers.push({ timer, at: Date.now() + ms, fire: () => fn(...args) });
  return timer;
};
Object.assign(process.env, { CODEX_HOME: root, CODEX_SESSIONS_PATH: sessions, HOME: root });
const realWatch = fs.watch;
const subscriptions = new Map();
let suspendDirectoryEvents = false;
let firstOnSubscribe;
// Count OS subscriptions, including exact subscriptions for the bound file
// and agent. Files seen in a directory listing do not own a handle.
fs.watch = function (file, ...args) {
  const callback = args.pop();
  const handle = realWatch.call(this, file, ...args, (...event) => {
    if (!suspendDirectoryEvents || String(file).endsWith('.jsonl')) callback(...event);
  });
  subscriptions.set(handle, String(file));
  if (firstOnSubscribe && String(file) === path.dirname(firstOnSubscribe) && !fs.existsSync(firstOnSubscribe)) {
    fs.writeFileSync(firstOnSubscribe, '{}\n');
  }
  handle.once('close', () => subscriptions.delete(handle));
  return handle;
};
syncBuiltinESMExports();
const { HudFileWatcher } = await import('../../dist/collectors/file-watcher.js');
const hud = new HudFileWatcher();
async function waitFor(check, message) {
  const deadline = performance.now() + 8000;
  while (!check() && performance.now() < deadline) await delay(30);
  assert.ok(check(), message);
}
try {
  fs.mkdirSync(path.join(root, 'shell_snapshots'));
  const november = path.join(sessions, '2026', '11', '30');
  fs.mkdirSync(november, { recursive: true });
  const old = Array.from({ length: 240 }, (_, i) => {
    const file = path.join(november, `rollout-${i}.jsonl`);
    fs.writeFileSync(file, '{}\n');
    return file;
  });
  const seen = [];
  const received = (file, event) => seen.some(row => row.file === file && row.event === event);
  hud.onRolloutChange((file, event) => seen.push({ file, event }));
  firstOnSubscribe = path.join(november, 'rollout-during-startup.jsonl');
  suspendDirectoryEvents = true;
  hud.start();
  hud.setRolloutPath(old[0]);
  hud.setAgentRolloutPaths([old[1]]);
  const watching = name => [...subscriptions.values()].includes(name);
  await waitFor(() => watching(november) && watching(old[0]) && watching(old[1]), 'day, bound file and agent are watched');
  await waitFor(() => received(firstOnSubscribe, 'add'), 'the first subscribed rollout is not swallowed by the baseline');
  suspendDirectoryEvents = false;
  assert.ok(!old.some(file => received(file, 'add')), 'the baseline does not replay historical rollouts');
  assert.equal(old.filter(watching).length, 2, 'discovery needs no per-rollout handles among 240 files');
  for (let day = 1; day <= 8; day++) {
    offset = new Date(2026, 11, day, 12).getTime() - realNow();
    const dir = path.join(sessions, '2026', '12', String(day).padStart(2, '0'));
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'rollout-december.jsonl');
    fs.writeFileSync(file, '{}\n');
    await waitFor(() => received(file, 'add'), 'a new day directory must admit its first session');
  }
  const december = path.join(sessions, '2026', '12', '08');
  // Model a missed notification while suspended. The replacement watcher's
  // initial scan must announce this new rollout and avoid replaying the old ones.
  const missed = path.join(december, 'rollout-missed.jsonl');
  suspendDirectoryEvents = true;
  fs.writeFileSync(missed, '{}\n');
  const due = longTimers.find(entry => entry.at <= Date.now());
  assert.ok(due, 'session discovery scheduled a date rollover');
  assert.equal(new Date(due.at).getHours(), 0, 'discovery renews at local midnight');
  clearTimeout(due.timer);
  seen.length = 0;
  due.fire();
  await waitFor(() => !watching(november) && watching(december) && received(missed, 'add'),
    'a long-lived HUD must release the previous month without touching it');
  suspendDirectoryEvents = false;
  assert.ok(!received(path.join(december, 'rollout-december.jsonl'), 'add'), 'unchanged files stay quiet at rollover');
  fs.appendFileSync(old[0], '{}\n');
  fs.appendFileSync(old[1], '{}\n');
  await waitFor(() => received(old[0], 'change') && received(old[1], 'change'),
    'bound root and agent files still notify outside the session discovery window');
  hud.setAgentRolloutPaths([]);
  seen.length = 0;
  await delay(100);
  fs.appendFileSync(old[1], '{}\n');
  fs.appendFileSync(old[0], '{}\n');
  await waitFor(() => received(old[0], 'change'), 'dropping the agent subscription retains the root');
  await delay(100);
  assert.ok(!received(old[1], 'change'), 'a dropped agent stops waking its former HUD');
  console.log('test-file-watcher-rollover: PASS');
} finally {
  await hud.stop();
  fs.watch = realWatch;
  syncBuiltinESMExports();
  globalThis.setTimeout = realTimeout;
  Date.now = realNow;
  fs.rmSync(root, { recursive: true, force: true });
}
