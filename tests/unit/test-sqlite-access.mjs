import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { setTimeout as wait } from 'node:timers/promises';
import { executeSql } from '../helpers/sqlite.mjs';
import { getSqliteDiagnostics as stats, recentSqliteActivity, sqliteErrorCode } from '../../dist/utils/sqlite-probe.js';
import { querySqlite, getSqliteWorkerResources as resources, releaseIdleSqliteWorker, setSqliteDeepIdle } from '../../dist/collectors/sqlite.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-access-'));
const file = path.join(root, 'PRIVATE.sqlite');
const other = path.join(root, 'other.sqlite');
Object.assign(process.env, { HOME: root, XDG_STATE_HOME: root, CODEX_HUD_LOG_FILE: 'off' });
const read = (db, sql = 'SELECT 1') => querySqlite(db, [sql]);
const post = Worker.prototype.postMessage;
const timer = globalThis.setTimeout;
try {
  assert.equal(await read(file), null);
  const native = resources().active;
  const missing = native ? 'open' : 'cli';
  assert.equal(stats().access.byStage[missing], 1);
  assert.equal(stats().statements, 0);
  assert.equal(stats().failures, 1);
  assert.ok(stats().access.lastFailure.at > 0);
  assert.ok(stats().lastErrorCode);
  assert.equal(await read(file), null);
  assert.equal(stats().access.consecutiveFailures, 2);

  executeSql(other, 'CREATE TABLE control(n);');
  assert.equal(await read(other), '1');
  assert.equal(stats().access.consecutiveFailures, 2, 'a different DB does not certify recovery');
  executeSql(file, 'CREATE TABLE data(n); INSERT INTO data VALUES (42);');
  const query = 'SELECT n FROM data';
  const before = stats().access.attempts;
  assert.deepEqual(await Promise.all([read(file, query), read(file, query)]), ['42', '42']);
  assert.equal(stats().access.attempts, before + 1);
  assert.equal(stats().access.coalesced, 1);
  assert.equal(stats().access.consecutiveFailures, 0);
  assert.ok(stats().access.lastRecoveryAt >= stats().access.lastFailure.at);
  assert.equal(await read(file, query), '42');
  assert.equal(stats().access.cacheHits, 1);
  assert.equal(await read(file, 'SELECT * FROM PRIVATE_TABLE'), null);
  assert.equal(stats().failures, 3, 'a statement failure is counted once, including worker diagnostics');
  assert.equal(stats().access.lastFailure.stage, native ? 'statement' : 'cli');
  assert.equal(recentSqliteActivity().failures, 3);
  assert.doesNotMatch(JSON.stringify(stats()), /PRIVATE|SELECT|\\.sqlite/);
  assert.equal(sqliteErrorCode({ code: 'bad query PRIVATE' }), 'UNKNOWN');
  assert.equal(sqliteErrorCode({ code: 3 }), 'EXIT_3');

  if (native) {
    assert.equal(await read(file, 'SELECT 2'), '2');
    // Force the existing deadline to fire before a reply. No long-running
    // SQL or race against a real timeout is needed to exercise the queue.
    Worker.prototype.postMessage = function(msg, ...args) {
      if (msg.statements) return;
      return post.call(this, msg, ...args);
    };
    globalThis.setTimeout = (fn, ms, ...args) => timer(fn, ms === 8000 ? 10 : ms, ...args);
    assert.deepEqual(await Promise.all([read(file, 'SELECT 3'), read(file, 'SELECT 4')]), [null, null]);
    globalThis.setTimeout = timer;
    for (let n = 0; n < 100 && resources().reason === 'stopping'; n++) await wait(10);
    assert.equal(stats().access.byStage.timeout, 1);
    assert.equal(stats().failures, 4, 'timeout, cancelled peers and exit are one incident');
    assert.equal(resources().pending, 0);
    Worker.prototype.postMessage = function(msg, ...args) {
      if (msg.statements) { void this.terminate(); return; }
      return post.call(this, msg, ...args);
    };
    assert.equal(await read(file, 'SELECT 5'), null);
    Worker.prototype.postMessage = post;
    for (let n = 0; n < 100 && resources().reason === 'stopping'; n++) await wait(10);
    assert.equal(stats().access.byStage.worker, 1, 'unexpected exit is visible');
    assert.equal(await read(file, 'SELECT 6'), '6');
    assert.equal(stats().access.consecutiveFailures, 0);
    assert.equal(stats().failures, 5);
    await releaseIdleSqliteWorker();
    assert.equal(stats().failures, 5, 'planned retirement is not a failure');
    // The idle worker sets its page cache target before preparing SQL.
    // A malformed header fails here, after open and before the statement.
    const bad = path.join(root, 'broken.sqlite');
    fs.writeFileSync(bad, 'bad'.repeat(1000));
    setSqliteDeepIdle(true);
    assert.equal(await read(bad), null);
    assert.equal(stats().access.byStage.init, 1);
    assert.equal(stats().failures, 6);
    fs.unlinkSync(bad);
    executeSql(bad, 'CREATE TABLE recovered(n);');
    assert.equal(await read(bad), '1');
    assert.equal(stats().access.consecutiveFailures, 0);
  }
  assert.equal(stats().failures, stats().access.failures);
  console.log('test-sqlite-access: PASS', native ? 'native' : 'CLI');
} finally {
  Worker.prototype.postMessage = post;
  globalThis.setTimeout = timer;
  await releaseIdleSqliteWorker();
  fs.rmSync(root, { recursive: true, force: true });
}
