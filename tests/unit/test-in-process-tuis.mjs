import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { findInProcessTuis } from '../../dist/collectors/in-process-tuis.js';
import { releaseIdleSqliteWorker } from '../../dist/collectors/sqlite.js';
import { getProbeDiagnostics } from '../../dist/utils/probe-latency.js';
import { resolveHudStateFile } from '../../dist/utils/state-dir.js';
import { executeSql } from '../helpers/sqlite.mjs';
import { freezeFileRevision } from '../helpers/frozen-file-revision.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-tui-evidence-'));
const originalEnv = { ...process.env };
Object.assign(process.env, { HOME: root, CODEX_HOME: root, XDG_STATE_HOME: path.join(root, 'state') });
const file = path.join(root, 'logs.sqlite');
const schema = `CREATE TABLE logs (id INTEGER PRIMARY KEY, ts INTEGER, ts_nanos INTEGER,
  target TEXT, feedback_log_body TEXT, thread_id TEXT, process_uuid TEXT);
  CREATE INDEX idx_logs_ts ON logs(ts DESC, ts_nanos DESC, id DESC);
  CREATE INDEX idx_logs_process_uuid_threadless_ts ON logs(process_uuid, ts DESC, ts_nanos DESC, id DESC)
    WHERE thread_id IS NULL;`;
const now = Math.floor(Date.now() / 1000);
const since = (now - 86400) * 1000;
const pids = ['41', '42', '43', '44'];
const starts = new Map(pids.map(pid => [pid, since - 60_000]));
const row = (id, pid, { ts = now, threaded = true, server = false, target = 'client' } = {}) =>
  `INSERT INTO logs VALUES (${id}, ${ts}, 0, '${target}',
  '${server ? 'app_server.request{app_server.connection_id=1}' : 'ordinary TUI output'} PRIVATE_MARKER',
  ${threaded ? "'t'" : 'NULL'}, 'pid:${pid}:test');`;
const find = () => findInProcessTuis(pids, file, starts, since);
const expect = async (...ids) => assert.deepEqual(await find(), new Set(ids));
const count = () => getProbeDiagnostics().sqlite?.count ?? 0;
let DatabaseSync;
try { ({ DatabaseSync } = await import('node:sqlite')); }
catch (error) { if (error.code !== 'ERR_UNKNOWN_BUILTIN_MODULE') throw error; }

try {
  executeSql(file, schema + row(1, '41', { server: true, ts: now - 86401 }) + row(2, '42') + row(3, '43'));
  await expect();
  const cold = count();
  await expect();
  assert.equal(count(), cold, 'an unchanged database does not trigger another lookup');

  // A cold miss must not hide either kind of evidence arriving later.
  executeSql(file, row(4, '41', { server: true }) +
    row(5, '42', { threaded: false, target: 'codex_app_server::outgoing_message' }) + row(6, '43'));
  const statements = [];
  const post = Worker.prototype.postMessage;
  Worker.prototype.postMessage = function (message, ...args) {
    if (message.statements) statements.push(...message.statements);
    return post.call(this, message, ...args);
  };
  try { await expect('41', '42'); }
  finally { Worker.prototype.postMessage = post; }
  assert.equal(count() - cold, 2, 'one tail check plus one incremental query for all candidates');
  if (DatabaseSync) {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const sample = statements.find(sql => sql.includes('WHERE id IN ('));
      assert.ok(sample);
      const samplePlan = db.prepare('EXPLAIN QUERY PLAN ' + sample).all().map(row => row.detail).join(' ');
      assert.match(samplePlan, /INTEGER PRIMARY KEY \(rowid=\?\)/, 'request fingerprints only read the sampled row IDs');
      assert.doesNotMatch(samplePlan, /SCAN logs\b/);
      const incremental = statements.find(sql => sql.includes('FROM logs NOT INDEXED'));
      assert.ok(incremental);
      const plan = db.prepare('EXPLAIN QUERY PLAN ' + incremental).all().map(row => row.detail).join(' ');
      assert.match(plan, /INTEGER PRIMARY KEY \(rowid>\? AND rowid<\?\)/,
        'incremental mode searches a bounded id range even with a timestamp index');
    } finally { db.close(); }
  }

  executeSql(file, 'DELETE FROM logs WHERE id IN (4, 5);' + row(7, '42'));
  await expect('41', '42'); // Pruning the original proof does not change a live process's mode.
  starts.set('41', (now + 10) * 1000);
  executeSql(file, row(8, '41', { server: true }));
  await expect('42'); // A reused PID cannot inherit its old role or its old rows.
  executeSql(file, row(9, '41', { ts: now + 11, server: true }));
  await expect('41', '42');

  // No id change: the new revision must invalidate a prior negative lookup.
  executeSql(file, "UPDATE logs SET target='codex_app_server::message_processor' WHERE id=3;");
  await expect('41', '42', '43');
  executeSql(file, 'DELETE FROM logs;' + row(1, '44', { server: true }));
  await expect('44');
  // A restore may grow beyond the old high-water mark before the next poll.
  executeSql(file, 'DELETE FROM logs;' + row(1, '42', { server: true }) + row(3, '41'));
  await expect('42');
  fs.renameSync(file, file + '.retired');
  executeSql(file, schema + row(1, '43', { server: true }) + row(3, '41') + row(4, '41'));
  await expect('43'); // Matching prior tail in a different file cannot carry a cursor.
  executeSql(file, 'ALTER TABLE logs RENAME TO offline;');
  assert.equal(await find(), null, 'an unreadable log table cannot certify a negative lookup');
  executeSql(file, 'ALTER TABLE offline RENAME TO logs;' + row(5, '44', { server: true }));
  await expect('43', '44');

  if (DatabaseSync) {
    await releaseIdleSqliteWorker();
    const writer = new DatabaseSync(file);
    const restore = [];
    try {
      writer.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; UPDATE logs SET ts_nanos=1 WHERE id=3;");
      await expect('43', '44');
      for (const suffix of ['', '-wal', '-shm']) restore.push(freezeFileRevision(file + suffix));
      writer.exec(row(6, '42', { server: true }));
      await expect('42', '43', '44');
      writer.exec("UPDATE logs SET target='codex_app_server::outgoing_message', ts=" + (now + 12) + " WHERE id=3;");
      await expect('41', '42', '43', '44');
    } finally {
      for (const reset of restore.reverse()) reset();
      writer.close();
    }
  }

  // An unreadable process birth can never carry a positive identity across
  // checks. Its broader negative lookup still covers the scanned rows.
  const unidentified = () => findInProcessTuis(['77'], file, new Map(), since);
  assert.deepEqual(await unidentified(), new Set());
  const reads = count();
  assert.deepEqual(await unidentified(), new Set());
  assert.equal(count(), reads);
  executeSql(file, row(10, '77', { server: true }));
  assert.deepEqual(await unidentified(), new Set(['77']));
  executeSql(file, 'DELETE FROM logs WHERE id = 10;' + row(11, '77'));
  assert.deepEqual(await unidentified(), new Set());

  const directory = path.dirname(resolveHudStateFile('probe'));
  for (const name of fs.readdirSync(directory)) {
    assert.doesNotMatch(fs.readFileSync(path.join(directory, name), 'utf8'), /PRIVATE_MARKER/,
      'raw log content must never enter the shared metadata cache');
  }
  console.log('test-in-process-tuis: PASS');
} finally {
  await releaseIdleSqliteWorker();
  for (const name of Object.keys(process.env)) if (!(name in originalEnv)) delete process.env[name];
  Object.assign(process.env, originalEnv);
  fs.rmSync(root, { recursive: true, force: true });
}
