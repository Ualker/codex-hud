import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OverviewRollouts } from '../../dist/collectors/overview-rollouts.js';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hud-history-pages-')));
const sessions = path.join(root, 'sessions');
Object.assign(process.env, { HOME: root, CODEX_HOME: root, CODEX_SESSIONS_PATH: sessions, XDG_STATE_HOME: root });
const realLstat = fs.promises.lstat;
const checked = [];
try {
  const now = Date.now();
  const files = [];
  for (let i = 0; i < 4000; i++) {
    const day = path.join(sessions, i < 1000 ? '2020' : '2021', '01', String(1 + Math.floor(i / 1000)).padStart(2, '0'));
    if (i % 1000 === 0) fs.mkdirSync(day, { recursive: true });
    const id = i.toString(16).padStart(12, '0');
    const file = path.join(day, `rollout-2020-01-02T12-00-00-${id}.jsonl`);
    fs.writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { id, cwd: root } }) + '\n');
    fs.utimesSync(file, 1, 1);
    files.push(file);
  }
  fs.promises.lstat = async function(file, ...args) {
    if (String(file).endsWith('.jsonl')) checked.push(file);
    return realLstat.call(this, file, ...args);
  };
  const read = async offset => {
    checked.length = 0;
    return (await new OverviewRollouts().find(now + offset)).map(item => item.path);
  };
  assert.deepEqual(await read(0), []);
  assert.ok(checked.length > 0 && checked.length <= 256, 'first discovery reads a bounded page');
  assert.deepEqual(await read(1), []);
  assert.equal(checked.length, 0, 'a new HUD shares the empty page and its cursor');
  fs.appendFileSync(files[4], '{}\n');
  for (let page = 1; page < 15; page++) {
    assert.deepEqual(await read(page * 1100), []);
    assert.ok(checked.length <= 256 && !checked.includes(files[3999]), 'next refresh advances instead of restarting');
  }
  assert.deepEqual(await read(16_500), [files[4]], 'a resumed file on the final page crosses date subtrees');
  assert.deepEqual(await read(16_501), [files[4]]);
  assert.deepEqual(checked, [files[4]], 'only the shared active file needs revalidation');
  const date = new Date(now);
  const dayParts = [String(date.getFullYear()), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')];
  const today = path.join(sessions, ...dayParts);
  fs.mkdirSync(today, { recursive: true });
  const restoredId = '019422222222';
  const restored = path.join(today, `rollout-2020-01-01T12-00-00-${restoredId}.jsonl`);
  fs.writeFileSync(restored, JSON.stringify({ type: 'session_meta', payload: { id: restoredId, cwd: root } }) + '\n');
  assert.ok((await read(16_502)).includes(restored), 'a new HUD notices an older filename created since the shared scan');
  const clock = [date.getHours(), date.getMinutes(), date.getSeconds()].map(n => String(n).padStart(2, '0')).join('-');
  const id = '019412345678';
  const fresh = path.join(today, `rollout-${dayParts.join('-')}T${clock}-${id}.jsonl`);
  const live = new OverviewRollouts();
  fs.writeFileSync(fresh, '');
  await live.find(now + 16_503);
  fs.appendFileSync(fresh, JSON.stringify({ type: 'session_meta', payload: { id, cwd: root } }) + '\n');
  assert.ok((await live.find(now + 16_504)).some(row => row.path === fresh), 'a new file is retried when its first record was unfinished');
  console.log('test-overview-history-pages: PASS (4,000 files, 256 per page, shared cursor and late first record)');
} finally {
  fs.promises.lstat = realLstat;
  fs.rmSync(root, { recursive: true, force: true });
}
