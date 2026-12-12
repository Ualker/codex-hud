import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { executeSql } from '../helpers/sqlite.mjs';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-sqlite-worker-'));
process.env.HOME = root;
process.env.XDG_STATE_HOME = path.join(root, 'state');
process.env.CODEX_HUD_LOG_FILE = path.join(root, 'hud.log');
const { querySqlite, readSqliteRevision, releaseIdleSqliteWorker, getSqliteWorkerResources, setSqliteDeepIdle } = await import('../../dist/collectors/sqlite.js');
const { getSqliteDiagnostics } = await import('../../dist/utils/sqlite-probe.js');
const { resolveHudStateFile } = await import('../../dist/utils/state-dir.js');
const file = path.join(root, 'test.sqlite');

async function checkReaderLock() {
  const dbPath = path.join(root, 'reader-lock.sqlite');
  executeSql(dbPath, 'PRAGMA journal_mode=WAL; CREATE TABLE facts(value); INSERT INTO facts VALUES (1);');
  const exclusive = () => execFileSync(process.execPath, ['--no-warnings', '-e', `
    const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]);
    try {
      db.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; ROLLBACK');
      console.log('acquired');
    } catch (error) {
      if (error.errcode !== 5) throw error;
      console.log('busy');
    } finally { db.close(); }
  `, dbPath], { encoding: 'utf8' }).trim();
  await releaseIdleSqliteWorker();
  assert.equal(await querySqlite(dbPath, ['SELECT value FROM facts']), '1');
  try {
    for (let i = 0; i < 10; i++) assert.ok(readSqliteRevision(dbPath)?.version);
    assert.equal(exclusive(), 'busy', 'a header probe cannot release another thread’s live WAL reader lock');
    const extra = path.join(root, 'overflow.sqlite');
    executeSql(extra, 'CREATE TABLE facts(value); INSERT INTO facts VALUES (2);');
    for (let i = 0; i < 30; i++) {
      const copy = path.join(root, 'copy-' + i);
      fs.copyFileSync(extra, copy);
      readSqliteRevision(copy);
    }
    assert.equal(readSqliteRevision(extra).version, null, 'header retention is bounded');
    assert.equal(await querySqlite(extra, ['SELECT value FROM facts']), '2', 'uncached SQL remains available');
    assert.equal(exclusive(), 'busy', 'file pressure cannot evict a locked descriptor');
  } finally {
    await releaseIdleSqliteWorker();
  }
  assert.equal(exclusive(), 'acquired', 'retiring the worker releases file locks');
  assert.ok(readSqliteRevision(dbPath).version);
}

async function checkReplacedWalFiles(DatabaseSync) {
  const dbPath = path.join(root, 'rotated.sqlite');
  const read = () => querySqlite(dbPath, ['SELECT value FROM facts']);
  const first = new DatabaseSync(dbPath);
  const originalInode = fs.statSync(dbPath).ino;
  try {
    first.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE facts(value TEXT);
      INSERT INTO facts VALUES ('original');
      PRAGMA wal_checkpoint(TRUNCATE);`);
    assert.equal(await read(), 'original');
  } finally {
    first.close();
  }

  // The writer has stopped, but the HUD worker still has its reader open.
  for (const suffix of ['-wal', '-shm']) {
    const sidecar = dbPath + suffix;
    if (fs.existsSync(sidecar)) fs.renameSync(sidecar, sidecar + '.old');
  }
  const next = new DatabaseSync(dbPath);
  try {
    next.exec("PRAGMA wal_autocheckpoint=0; UPDATE facts SET value='resumed';");
    assert.equal(fs.statSync(dbPath).ino, originalInode);
    assert.equal(await read(), 'resumed', 'a warm reader must follow the replacement WAL');
  } finally {
    next.close();
  }
}

try {
  const logs = path.join(root, 'logs.sqlite');
  executeSql(logs, "CREATE TABLE logs (feedback_log_body TEXT); INSERT INTO logs VALUES ('SYNTHETIC_QUERY_MARKER');");
  const name = createHash('sha256').update(logs).digest('hex').slice(0, 20);
  const shared = resolveHudStateFile(`shared-sqlite-${name}.json`);
  const readBody = () => querySqlite(logs, ['SELECT substr(feedback_log_body, 1, 1500) FROM logs']);
  assert.equal(await readBody(), 'SYNTHETIC_QUERY_MARKER');
  assert.ok(!fs.existsSync(shared), 'a raw query does not create an on-disk snapshot');
  const count = getSqliteDiagnostics().statements;
  assert.equal(await readBody(), 'SYNTHETIC_QUERY_MARKER');
  assert.equal(getSqliteDiagnostics().statements, count, 'sensitive queries still coalesce in memory');
  fs.writeFileSync(shared, JSON.stringify({ writtenAt: Date.now(), value: [
    { key: 'legacy', at: Date.now(), value: 'OLD_QUERY_MARKER' },
  ] }));
  assert.equal(await querySqlite(logs, ['SELECT COUNT(*) FROM logs'], 'metadata'), '1');
  const snapshot = fs.readFileSync(shared, 'utf8');
  assert.doesNotMatch(snapshot, /QUERY_MARKER/, 'sharing metadata must not also publish local or legacy raw entries');
  assert.deepEqual(JSON.parse(snapshot).value.map(entry => entry.value), ['1']);

  executeSql(file, 'CREATE TABLE facts (value TEXT); INSERT INTO facts VALUES ("first");'.replaceAll('"', "'"));
  assert.equal(await querySqlite(file, ['SELECT value FROM facts']), 'first');
  const before = getSqliteDiagnostics().statements;
  assert.equal(await querySqlite(file, ['SELECT value FROM facts']), 'first');
  assert.equal(getSqliteDiagnostics().statements, before, 'short-lived unchanged result is shared');
  executeSql(file, "UPDATE facts SET value='updated';");
  assert.equal(await querySqlite(file, ['SELECT value FROM facts']), 'updated', 'database writes invalidate cached results');
  // Container filesystems can expose identical stat versions for consecutive
  // same-size commits. Freeze only timestamps to make that case deterministic.
  const originalFstat = fs.fstatSync;
  const originalStat = fs.statSync;
  const freezeTimes = stat => {
    for (const key of ['size', 'mtimeMs', 'ctimeMs', 'mtimeNs', 'ctimeNs']) {
      if (key in stat) stat[key] = typeof stat[key] === 'bigint' ? 1n : 1;
    }
    return stat;
  };
  fs.fstatSync = (...args) => freezeTimes(originalFstat(...args));
  fs.statSync = (...args) => freezeTimes(originalStat(...args));
  syncBuiltinESMExports();
  try {
    for (const value of ['first-a', 'first-b', 'first-c']) {
      executeSql(file, `UPDATE facts SET value='${value}';`);
      assert.equal(await querySqlite(file, ['SELECT value FROM facts']), value,
        'commit counters invalidate same-size writes with identical timestamps');
    }
  } finally {
    fs.fstatSync = originalFstat;
    fs.statSync = originalStat;
    syncBuiltinESMExports();
  }
  let beats = 0;
  const timer = setInterval(() => beats++, 5);
  const statementsBefore = getSqliteDiagnostics().statements;
  try {
    const results = await Promise.all(Array.from({ length: 4 }, () => querySqlite(file,
      ['WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<1000000) SELECT sum(x) FROM n'])));
    assert.deepEqual(results, Array(4).fill('500000500000'));
  } finally { clearInterval(timer); }
  if (statementsBefore > 0) assert.equal(getSqliteDiagnostics().statements, statementsBefore + 1, 'simultaneous identical reads share one query');
  assert.ok(beats >= 3, `UI heartbeat must continue during SQL; got ${beats}`);
  await releaseIdleSqliteWorker();
  assert.equal(getSqliteWorkerResources().active, false, 'idle worker releases its heap and database handles');
  assert.equal(await querySqlite(file, ['SELECT value FROM facts WHERE 1=1']), 'first-c', 'a query recreates the worker after retirement');
  const next = path.join(root, 'next.sqlite');
  executeSql(next, "CREATE TABLE facts (value TEXT); INSERT INTO facts VALUES ('replacement');");
  fs.renameSync(next, file);
  assert.equal(await querySqlite(file, ['SELECT value FROM facts']), 'replacement');
  assert.equal(await querySqlite(file, ['SELECT * FROM missing_table']), null);
  assert.equal(await querySqlite(file, ['SELECT value FROM facts']), 'replacement', 'failure does not poison later queries');
  const wal = path.join(root, 'wal.sqlite');
  executeSql(wal, "PRAGMA journal_mode=WAL; CREATE TABLE facts(value); INSERT INTO facts VALUES ('before WAL write');");
  assert.equal(await querySqlite(wal, ['SELECT value FROM facts']), 'before WAL write');
  executeSql(wal, "UPDATE facts SET value='after WAL write';");
  assert.equal(await querySqlite(wal, ['SELECT value FROM facts']), 'after WAL write', 'WAL changes invalidate cached reads');
  let DatabaseSync;
  try { ({ DatabaseSync } = await import('node:sqlite')); }
  catch (error) { if (error.code !== 'ERR_UNKNOWN_BUILTIN_MODULE') throw error; }
  if (DatabaseSync) {
    await checkReaderLock();
    const locked = path.join(root, 'brief-lock.sqlite');
    const holder = new DatabaseSync(locked);
    try {
      holder.exec("CREATE TABLE facts(value); INSERT INTO facts VALUES ('old');");
      assert.equal(await querySqlite(locked, ['SELECT value FROM facts']), 'old');
      holder.exec("BEGIN EXCLUSIVE; UPDATE facts SET value='after lock';");
      const released = new Promise(resolve => setTimeout(() => { holder.exec('COMMIT'); resolve(); }, 30));
      const observed = await querySqlite(locked, ['SELECT value FROM facts LIMIT 1']);
      await released;
      assert.equal(observed, 'after lock', 'a brief writer lock must not fail a reader');
    } finally {
      holder.close();
    }
    await checkReplacedWalFiles(DatabaseSync);
    const writer = new DatabaseSync(wal);
    writer.exec('PRAGMA wal_autocheckpoint=0');
    const databaseHeader = fs.readFileSync(wal).subarray(0, 32);
    fs.fstatSync = (...args) => freezeTimes(originalFstat(...args));
    fs.statSync = (...args) => freezeTimes(originalStat(...args));
    syncBuiltinESMExports();
    try {
      for (const value of ['wal-one', 'wal-two', 'wal-end']) {
        writer.exec(`UPDATE facts SET value='${value}'`);
        assert.deepEqual(fs.readFileSync(wal).subarray(0, 32), databaseHeader,
          'WAL-only commits leave the database header unchanged');
        assert.equal(await querySqlite(wal, ['SELECT value FROM facts']), value,
          'wal-index commits invalidate unchanged database and WAL stat versions');
      }
    } finally {
      fs.fstatSync = originalFstat;
      fs.statSync = originalStat;
      syncBuiltinESMExports();
      writer.close();
    }
  }
  const query = sql => querySqlite(file, [sql]);
  const activePages = Number(await query('PRAGMA cache_size'));
  const worker = getSqliteWorkerResources();
  if (worker.active) {
    assert.equal(worker.reason, 'idle-timeout');
    assert.equal(worker.lastQueryKind, 'other');
    assert.ok(worker.lastQueryAt > 0);
  }
  setSqliteDeepIdle(true);
  assert.equal(getSqliteWorkerResources().cacheEntries, 0, 'idle transition releases prior local results');
  if (worker.active) {
    assert.equal(await query('PRAGMA cache_size /* idle */'), '-256', 'per-connection idle page budget');
    assert.equal(getSqliteWorkerResources().starts, worker.starts, 'frequent idle checks do not churn workers');
    await releaseIdleSqliteWorker();
    assert.equal(getSqliteWorkerResources().reason, 'stopped');
    assert.equal(await query('PRAGMA cache_size /* restarted */'), '-256', 'newly created workers inherit idle mode');
  }
  setSqliteDeepIdle(false);
  assert.equal(Number(await query('PRAGMA cache_size /* awake */')), activePages, 'wake restores the original connection default');
  console.log(`test-sqlite-worker: PASS (UI heartbeats=${beats})`);
} finally { fs.rmSync(root, { recursive: true, force: true }); }
