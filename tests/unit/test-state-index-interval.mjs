import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { executeSql } from '../helpers/sqlite.mjs';
import { getProbeDiagnostics } from '../../dist/utils/probe-latency.js';
import { releaseIdleSqliteWorker, getSqliteWorkerResources } from '../../dist/collectors/sqlite.js';
import { SessionFinder } from '../../dist/collectors/session-finder.js';
import { recentIndexedRolloutPaths } from '../../dist/collectors/state-databases.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-state-interval-'));
process.env.HOME = home;
process.env.CODEX_HOME = home;
const file = path.join(home, 'state_5.sqlite');
const probes = () => getProbeDiagnostics().sqlite?.count ?? 0;
try {
  executeSql(file, 'CREATE TABLE threads (rollout_path TEXT, archived INTEGER);');
  assert.equal(await recentIndexedRolloutPaths(1000), null);
  await releaseIdleSqliteWorker();
  const missing = probes();
  assert.equal(await recentIndexedRolloutPaths(3000), null);
  assert.equal(probes(), missing, 'an unchanged legacy schema should not wake SQLite again');
  executeSql(file, `ALTER TABLE threads ADD COLUMN updated_at INTEGER;
    INSERT INTO threads VALUES ('older',0,1),('a',0,5),('b',0,6),('archived',1,8);`);
  assert.deepEqual(await recentIndexedRolloutPaths(2000), ['b','a']);
  assert.deepEqual(await recentIndexedRolloutPaths(1000, 1), ['b'], 'quota and overview limits are independent');
  await releaseIdleSqliteWorker();
  const before = probes();
  assert.deepEqual(await recentIndexedRolloutPaths(5000), ['b','a']);
  assert.deepEqual(await recentIndexedRolloutPaths(6000), ['b']);
  assert.deepEqual(await recentIndexedRolloutPaths(7000), []);
  assert.equal(probes(), before, 'advancing a cutoff on the same committed version requires no query');
  assert.equal(getSqliteWorkerResources().active, false);
  assert.deepEqual(await recentIndexedRolloutPaths(1000), ['b','a','older'], 'a wider window must recheck the index');
  executeSql(file, "UPDATE threads SET updated_at=10 WHERE rollout_path='older'; UPDATE threads SET archived=1 WHERE rollout_path='b';");
  assert.deepEqual(await recentIndexedRolloutPaths(5000), ['older','a'], 'resumes and archives update the next read');
  fs.renameSync(file, file + '.previous');
  executeSql(file, "CREATE TABLE threads (rollout_path TEXT, archived INTEGER, updated_at INTEGER); INSERT INTO threads VALUES ('replacement',0,8);");
  assert.deepEqual(await recentIndexedRolloutPaths(5000), ['replacement']);
  executeSql(file, 'ALTER TABLE threads RENAME TO saved; CREATE TABLE threads (rollout_path TEXT, updated_at INTEGER);' +
    " INSERT INTO threads VALUES ('no-archive', 10);");
  assert.deepEqual(await recentIndexedRolloutPaths(5000), ['no-archive'], 'archived is optional in older databases');
  executeSql(file, 'DROP TABLE threads; CREATE TABLE threads(updated_at INTEGER);');
  assert.equal(await recentIndexedRolloutPaths(5000), null, 'an index without paths is unavailable');
  const log = path.join(home, 'logs_1.sqlite');
  const first = '01a0e6ac-2c67-7550-aa6a-112ce7bfc2fe';
  const second = '01a0ebe5-3ebf-7d71-a33a-c18494544858';
  executeSql(log, `CREATE TABLE logs(thread_id TEXT, ts INTEGER, ts_nanos INTEGER, process_uuid TEXT, target TEXT);
    INSERT INTO logs VALUES ('${first}',6,123,'pid:33:a','codex_core');`);
  const finder = new SessionFinder(home);
  const candidates = async (since, pid = '33') => (await finder.recentProcessThreads([pid], since, pid, [log]))?.rows;
  assert.deepEqual(await candidates(1000), [{ threadId: first, lastTs: 6000 }]);
  await releaseIdleSqliteWorker();
  const cold = probes();
  assert.deepEqual(await candidates(5000), [{ threadId: first, lastTs: 6000 }]);
  assert.equal(probes(), cold, 'a single verified process match does not restart the worker');
  assert.deepEqual(await candidates(7000), [], 'a quiet thread outside the time window expires');
  assert.deepEqual(await candidates(5000), [{ threadId: first, lastTs: 6000 }]);
  assert.deepEqual(await candidates(5000, '34'), [], 'other PID cannot inherit the candidate');
  executeSql(log, `INSERT INTO logs VALUES ('${second}',9,0,'pid:33:a','codex_core');`);
  assert.deepEqual((await candidates(5000)).map(row => row.threadId), [second, first]);
  assert.deepEqual((await candidates(8000)).map(row => row.threadId), [second]);

  for (let i = 0; i < 200; i++) {
    finder.threadFactsCache.set(String(i), { rank: 2, fetchedAt: Date.now(), isSubagent: false });
  }
  finder.currentThreadId = '1';
  await finder.threadFactsCache.annotate(finder.currentThreadId, [{ threadId: '0', lastTs: 1 }]);
  assert.equal(finder.threadFactsCache.size, 128);
  assert.ok(finder.threadFactsCache.has('1') && finder.threadFactsCache.has('0'), 'keep current thread and ranked candidate');
  console.log('test-state-index-interval: PASS');
} finally {
  await releaseIdleSqliteWorker();
  fs.rmSync(home, { recursive: true, force: true });
}
