import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findRolloutBySessionId, findActiveRollouts } from '../../dist/collectors/rollout-discovery.js';
import { SessionFinder, findRolloutByThreadId } from '../../dist/collectors/session-finder.js';
import { calculateContextUsage } from '../../dist/context-usage.js';
import { releaseIdleSqliteWorker, getSqliteWorkerResources } from '../../dist/collectors/sqlite.js';
import { getProbeDiagnostics } from '../../dist/utils/probe-latency.js';
import { executeSql } from '../helpers/sqlite.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-rollout-replacement-'));
const saved = Object.fromEntries(['CODEX_HOME', 'CODEX_SESSIONS_PATH', 'CODEX_HUD_MAIN_PANE'].map(k => [k, process.env[k]]));
const id = '01a0e6ac-2c67-7550-aa6a-112ce7bfc2fe';
const other = '01a0ebe5-3ebf-7d71-a33a-c18494544858';
const now = new Date();
const day = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')];
const dir = path.join(root, 'sessions', ...day.map(String));
fs.mkdirSync(dir, { recursive: true });
const q = x => String(x).replaceAll("'", "''");
function write(hour, suffix = '', metadataId = id) {
  const p = path.join(dir, `rollout-${day.join('-')}T${hour}-00-00-${id}${suffix}.jsonl`);
  fs.writeFileSync(p, JSON.stringify({ type: 'session_meta', payload: { id: metadataId, cwd: root } }) + '\n');
  return fs.realpathSync(p);
}

try {
  process.env.CODEX_HOME = root;
  delete process.env.CODEX_SESSIONS_PATH;
  process.env.CODEX_HUD_MAIN_PANE = '%test';
  const old = write('01');
  const current = write('02', `_${other}`);
  const decoy = write('03', '_aaaa', other);
  assert.equal(findRolloutByThreadId(id)?.path, current, 'a suffixed continuation supersedes the original file');
  assert.ok(!findActiveRollouts(60, root).some(r => r.path === decoy), 'metadata must validate the filename identity');
  assert.equal(findRolloutByThreadId(other), null, 'the suffix is not the session id');

  const db = path.join(root, 'state_5.sqlite');
  executeSql(db, `CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, thread_source TEXT, archived INTEGER);
    CREATE TABLE thread_spawn_edges (child_thread_id TEXT);
    INSERT INTO threads VALUES ('${id}', '${q(old)}', 'user', 0);`);
  const changes = [];
  let resolutions = 0;
  const finder = new SessionFinder(root, s => changes.push(s?.path ?? null));
  finder.resolvePaneThreadBinding = async () => {
    resolutions++;
    await finder.threadFactsCache.annotate(finder.currentThreadId, [{ threadId: id, lastTs: Date.now() }]);
    return { threadId: id, keepCurrent: true };
  };
  assert.equal((await finder.check(true))?.path, old, 'the database path wins over a newer filename');
  await releaseIdleSqliteWorker();
  for (const deepIdle of [false, true]) {
    finder.setIdleFor(deepIdle ? 600_000 : 0);
    finder.threadFactsCache.get(id).fetchedAt = 0;
    const before = getProbeDiagnostics().sqlite.count;
    assert.equal((await finder.check(true))?.path, old);
    assert.equal(getSqliteWorkerResources().active, false, 'unchanged state facts leave SQLite asleep');
    assert.equal(getProbeDiagnostics().sqlite.count, before, 'a periodic check must not request the same state rows');
  }
  executeSql(db, `UPDATE threads SET rollout_path='${q(current)}' WHERE id='${id}';`);
  // No watcher event: polling must refresh positive facts too.
  finder.threadFactsCache.get(id).fetchedAt = 0;
  assert.equal((await finder.check(true))?.path, current, 'same id must rebind when its authoritative path moves');
  assert.deepEqual(changes, [old, current]);

  const next = write('04', '_bbbb');
  executeSql(db, `UPDATE threads SET rollout_path='${q(next)}' WHERE id='${id}';`);
  const beforeCreation = resolutions;
  assert.equal(await finder.noteRolloutAppeared(next), true);
  assert.equal(finder.getCurrentSession()?.path, next, 'same-thread watcher bypasses the facts cache');
  for (let i = 0; i < 20; i++) {
    fs.appendFileSync(next, JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', message: 'working' } }) + '\n');
    assert.equal(await finder.noteRolloutAppeared(next), false);
  }
  assert.equal(resolutions - beforeCreation, 1, 'only the initial appearance needs full resolution');

  fs.copyFileSync(decoy, next + '.replacement');
  fs.renameSync(next + '.replacement', next);
  await finder.noteRolloutAppeared(next);
  assert.equal(finder.getCurrentSession(), null, 'same path with a different metadata ID invalidates the binding');
  assert.equal(changes.at(-1), null, 'the old parser must also be retired');
  fs.copyFileSync(current, next);
  await finder.noteRolloutAppeared(next);
  assert.equal(finder.getCurrentSession()?.path, next, 'a corrected file can be rebound');
  fs.copyFileSync(decoy, next);
  finder.discovery.lastAt = 0;
  assert.equal(await finder.check(), null, 'periodic checks also catch in-place rewrites without a watcher');
  fs.copyFileSync(current, next);
  assert.equal((await finder.check(true))?.path, next);

  executeSql(db, `UPDATE threads SET rollout_path='${q(decoy)}' WHERE id='${id}';`);
  finder.threadFactsCache.get(id).fetchedAt = 0;
  assert.equal(await finder.check(true), null, 'an invalid authoritative file must not silently resurrect old data');

  finder.resolvePaneThreadBinding = async () => ({ threadId: id, keepCurrent: true });
  executeSql(db, `UPDATE threads SET rollout_path='${q(current)}' WHERE id='${id}';`);
  finder.threadFactsCache.clear();
  await finder.threadFactsCache.annotate(finder.currentThreadId, [{ threadId: id, lastTs: Date.now() }]);
  assert.equal((await finder.check(true))?.path, current);
  finder.resolvePaneThreadBinding = async () => ({ threadId: null, keepCurrent: false, daemonClient: true });
  assert.equal(await finder.check(true), null, 'ambiguous daemon reconnect must clear a previously bound rollout');

  const archived = path.join(root, 'archived_sessions');
  fs.mkdirSync(archived);
  const archivedFile = path.join(archived, `rollout-${day.join('-')}T00-00-00-${other}.jsonl`);
  fs.copyFileSync(decoy, archivedFile);
  assert.equal(findRolloutByThreadId(other)?.path, fs.realpathSync(archivedFile));
  const custom = path.join(root, 'custom');
  const customDay = path.join(custom, ...day.map(String));
  fs.mkdirSync(customDay, { recursive: true });
  process.env.CODEX_SESSIONS_PATH = custom;
  fs.symlinkSync(archivedFile, path.join(customDay, path.basename(archivedFile)));
  assert.equal(findRolloutByThreadId(other), null, 'a custom root cannot inherit the default archive');
  assert.equal(findRolloutBySessionId(other), null, 'a symlink cannot escape the custom root');
  const customFile = path.join(customDay, path.basename(old));
  fs.copyFileSync(old, customFile);
  const isolated = new SessionFinder(root);
  isolated.resolvePaneThreadBinding = async () => {
    await isolated.threadFactsCache.annotate(isolated.currentThreadId, [{ threadId: id, lastTs: Date.now() }]);
    return { threadId: id, keepCurrent: true };
  };
  assert.equal((await isolated.check(true))?.path, fs.realpathSync(customFile),
    'the default state index must not override an explicit sessions root');

  assert.equal(100 - calculateContextUsage(205606, 258400).percent, 21);
  assert.equal(100 - calculateContextUsage(68871, 258400).percent, 77);
  console.log('test-session-finder-rollout-replacement: PASS');
} finally {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  fs.rmSync(root, { recursive: true, force: true });
}
