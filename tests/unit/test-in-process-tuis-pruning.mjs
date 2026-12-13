import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import {
  findInProcessTuis, getInProcessTuiDiagnostics, invalidateInProcessTuis, needsInProcessTuiRecheck,
} from '../../dist/collectors/in-process-tuis.js';
import { releaseIdleSqliteWorker } from '../../dist/collectors/sqlite.js';
import { getProbeDiagnostics } from '../../dist/utils/probe-latency.js';
import { executeSql } from '../helpers/sqlite.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-tui-prune-'));
const env = { ...process.env };
Object.assign(process.env, { HOME: root, CODEX_HOME: root, XDG_STATE_HOME: path.join(root, 'state') });
const file = path.join(root, 'logs.sqlite');
const originalNow = Date.now;
const start = originalNow();
let clock = start;
const ts = Math.floor(start / 1000);
const since = (ts - 3600) * 1000;
const ids = ['900001', '900002', '900003'];
const starts = new Map(ids.map(pid => [pid, since]));
const lookup = (pids = ids) => findInProcessTuis(pids, file, starts, since);
const count = () => getProbeDiagnostics().sqlite?.count ?? 0;
const signal = 'codex_app_server::outgoing_message';
const row = (id, pid = '777') =>
  `INSERT INTO logs VALUES (${id}, ${ts}, 0, 'client', 'PRIVATE_BODY', 't', 'pid:${pid}:PRIVATE_UUID');`;
let DatabaseSync;
try { ({ DatabaseSync } = await import('node:sqlite')); }
catch (error) { if (error.code !== 'ERR_UNKNOWN_BUILTIN_MODULE') throw error; }
const writer = DatabaseSync ? new DatabaseSync(file) : null;
const write = sql => writer ? writer.exec(sql) : executeSql(file, sql);
const post = Worker.prototype.postMessage;

try {
  Date.now = () => clock;
  writer?.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;');
  write(`CREATE TABLE logs (id INTEGER PRIMARY KEY, ts INTEGER, ts_nanos INTEGER,
    target TEXT, feedback_log_body TEXT, thread_id TEXT, process_uuid TEXT);
    CREATE INDEX idx_logs_ts ON logs(ts DESC, ts_nanos DESC, id DESC);
    CREATE INDEX idx_logs_process_uuid_threadless_ts ON logs(process_uuid, ts DESC, ts_nanos DESC, id DESC)
      WHERE thread_id IS NULL;` + row(1, ids[0]) + row(5000));
  assert.deepEqual(await lookup(), new Set());
  assert.equal(count(), 4, 'three candidates share the tail, threadless, recent and historical requests');
  assert.equal(needsInProcessTuiRecheck([file], start + 120_000), false, 'a clean database never needs a timer scan');
  // The unchanged old tip used to hide the updated first row indefinitely.
  write(`BEGIN; UPDATE logs SET target='${signal}' WHERE id=1; ${row(5001)} COMMIT;`);
  assert.deepEqual(await lookup(), new Set([ids[0]]));
  assert.equal(getInProcessTuiDiagnostics().deltas, 1);

  // Only the first row survives. A single distant point cannot establish
  // continuity when the tip has been removed.
  write(`BEGIN; DELETE FROM logs WHERE id>1;
    UPDATE logs SET target='client' WHERE id=1;
    WITH RECURSIVE seq(n) AS (SELECT 2 UNION ALL SELECT n+1 FROM seq WHERE n<5002)
    INSERT INTO logs SELECT n, ${ts}, 0, 'client', 'PRIVATE_BODY', 't',
      'pid:' || CASE n WHEN 1200 THEN '${ids[1]}' WHEN 4998 THEN '${ids[2]}' ELSE '777' END || ':PRIVATE_UUID'
    FROM seq WHERE n NOT IN (5000, 5001); COMMIT;`);
  assert.deepEqual(await lookup(), new Set());
  assert.equal(getInProcessTuiDiagnostics().lastReason, 'anchorMissing');

  const before = getInProcessTuiDiagnostics();
  const initialQueries = count();
  const statements = [];
  Worker.prototype.postMessage = function (message, ...args) {
    if (message.statements) statements.push(...message.statements);
    return post.call(this, message, ...args);
  };
  // Six pruned tips in thirteen polls. An old off-sample UPDATE must be
  // caught by the deadline. Another one in the pruned gap is visible now.
  for (let pass = 0; pass < 13; pass++) {
    clock = start + pass * 4_000;
    const prune = pass % 2 ? `DELETE FROM logs WHERE id=${5002 + pass};` : '';
    const change = pass === 0 ? `UPDATE logs SET target='${signal}' WHERE id=1200;`
      : pass === 1 ? `UPDATE logs SET target='${signal}' WHERE id=4998;` : '';
    write(`BEGIN; ${prune} ${change} ${row(5003 + pass)} COMMIT;`);
    const result = await lookup();
    assert.ok(result);
    if (pass >= 1) assert.ok(result.has(ids[2]), 'replay from a matching point covers the gap');
    assert.equal(result.has(ids[0]), false);
  }
  Worker.prototype.postMessage = post;
  const after = getInProcessTuiDiagnostics();
  assert.equal(after.pruneRecoveries - before.pruneRecoveries, 6);
  assert.equal(after.deltas - before.deltas, 13);
  assert.equal(after.scans, before.scans, 'pruning does not restart a daily scan');
  assert.equal(count() - initialQueries, 26, 'one tail query and one delta per poll');
  if (writer) {
    assert.ok(statements.length >= 2);
    for (const sql of statements) {
      const plan = writer.prepare('EXPLAIN QUERY PLAN ' + sql).all().map(row => row.detail).join(' ');
      assert.doesNotMatch(plan, /SCAN logs\b/, 'sample points must not introduce a full scan');
      assert.match(plan, /SEARCH logs USING INTEGER PRIMARY KEY/);
    }
  }

  // Keep the database quiet. Neither more appends nor unchanged polls can
  // postpone the first unverified negative's deadline.
  clock = start + 59_999;
  const queries = count();
  await lookup();
  assert.equal(count(), queries);
  assert.equal(needsInProcessTuiRecheck([file]), false);
  assert.equal(needsInProcessTuiRecheck([file], start - 1), true, 'a clock rollback cannot extend a miss');
  clock++;
  const other = file + '.absent';
  assert.equal(needsInProcessTuiRecheck([other]), false);
  assert.equal(needsInProcessTuiRecheck([other, file]), true);
  assert.deepEqual(await lookup(), new Set([ids[1], ids[2]]));
  assert.equal(count() - queries, 3, 'a scheduled recheck batches unresolved PIDs on an unchanged database');
  assert.equal(getInProcessTuiDiagnostics().lastReason, 'negativeRecheck');
  assert.equal(needsInProcessTuiRecheck([file], clock + 120_000), false);

  // A changed backup invalidates continuity even if the previous tip
  // remains, and is distinguishable from a deletion or a rewind.
  write(`BEGIN; UPDATE logs SET ts_nanos=1 WHERE id=4999; ${row(5016)} COMMIT;`);
  assert.deepEqual(await lookup(), new Set([ids[1], ids[2]]));
  assert.equal(getInProcessTuiDiagnostics().lastReason, 'anchorChanged');
  write('DELETE FROM logs WHERE id>4500;');
  assert.deepEqual(await lookup(), new Set([ids[1]]));
  assert.equal(getInProcessTuiDiagnostics().lastReason, 'rewind');
  if (writer) {
    // Append just after the tail was sampled, beyond the full scan's bound.
    // A racing write must leave a pending recheck even on a cold lookup.
    invalidateInProcessTuis(file);
    write('UPDATE logs SET ts_nanos=11 WHERE id=900;');
    let raced = false;
    Worker.prototype.postMessage = function (message, ...args) {
      if (!raced && message.statements?.some(sql => sql.includes('SELECT 1 FROM logs INDEXED BY'))) {
        raced = true;
        write(`BEGIN; ${row(4501, ids[0])} UPDATE logs SET target='${signal}' WHERE id=4501; COMMIT;`);
      }
      return post.call(this, message, ...args);
    };
    await lookup();
    Worker.prototype.postMessage = post;
    assert.ok(raced);
    assert.equal(needsInProcessTuiRecheck([file], clock + 60_000), true);
    assert.deepEqual(await lookup(), new Set([ids[0], ids[1]]));
  }
  console.log('test-in-process-tuis-pruning: PASS');
} finally {
  Date.now = originalNow;
  Worker.prototype.postMessage = post;
  await releaseIdleSqliteWorker();
  writer?.close();
  for (const name of Object.keys(process.env)) if (!(name in env)) delete process.env[name];
  Object.assign(process.env, env);
  fs.rmSync(root, { recursive: true, force: true });
}
