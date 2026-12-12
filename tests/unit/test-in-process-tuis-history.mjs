import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { readSqliteRevision, releaseIdleSqliteWorker } from '../../dist/collectors/sqlite.js';
import { getProbeDiagnostics } from '../../dist/utils/probe-latency.js';
import { resolveHudStateFile } from '../../dist/utils/state-dir.js';
import { executeSql } from '../helpers/sqlite.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-tui-history-'));
const saved = { ...process.env };
Object.assign(process.env, { HOME: root, CODEX_HOME: root, XDG_STATE_HOME: path.join(root, 'state') });
const file = path.join(root, 'logs.sqlite');
const now = Math.floor(Date.now() / 1000);
const since = (now - 3600) * 1000;
const pids = ['900001', '900002', '900003'];
const starts = new Map(pids.map(pid => [pid, since]));
const schema = `CREATE TABLE logs (id INTEGER PRIMARY KEY, ts INTEGER, ts_nanos INTEGER,
  target TEXT, feedback_log_body TEXT, thread_id TEXT, process_uuid TEXT);
  CREATE INDEX idx_logs_ts ON logs(ts DESC, ts_nanos DESC, id DESC);
  CREATE INDEX idx_logs_process_uuid_threadless_ts ON logs(process_uuid, ts DESC, ts_nanos DESC, id DESC)
    WHERE thread_id IS NULL;`;
const signal = 'codex_app_server::outgoing_message';
function row(id, pid, server = false) {
  return `INSERT INTO logs VALUES (${id}, ${now - 10}, 0, '${server ? signal : 'client'}',
    'PRIVATE_BODY', 't', 'pid:${pid}:PRIVATE_UUID');`;
}
let serial = 0;
const peer = () => import(`../../dist/collectors/in-process-tuis.js?isolated=${++serial}`);
const lookup = (reader, ids = pids, births = starts, window = since) =>
  reader.findInProcessTuis(ids, file, births, window);
const count = () => getProbeDiagnostics().sqlite?.count ?? 0;
let DatabaseSync;
try { ({ DatabaseSync } = await import('node:sqlite')); }
catch (error) { if (error.code !== 'ERR_UNKNOWN_BUILTIN_MODULE') throw error; }

try {
  // Sparse ids model a pruned log. 900001 has only an old threaded span,
  // 900002 only a client mention, 900003 a recent server span.
  executeSql(file, schema + row(1, pids[0], true) + row(2, pids[1]) + row(5000, pids[2], true));
  const recent = await peer();
  assert.deepEqual(await lookup(recent, [pids[2]]), new Set([pids[2]]));
  assert.equal(recent.getInProcessTuiDiagnostics().scans, 0, 'recent evidence avoids history');

  const readers = await Promise.all(Array.from({ length: 7 }, peer));
  const answers = await Promise.all(readers.map((r, i) => lookup(r, i % 2 ? [...pids].reverse() : pids)));
  for (const result of answers) assert.deepEqual(result, new Set([pids[0], pids[2]]));
  const sum = field => readers.reduce((total, r) => total + r.getInProcessTuiDiagnostics()[field], 0);
  assert.equal(sum('scans'), 1, 'one cold historical scan serves all seven readers');
  assert.equal(sum('sharedHits'), 6, 'private results bind the sorted process generations');
  const directory = path.dirname(resolveHudStateFile('history'));
  const [snapshot] = fs.readdirSync(directory).filter(name => /^shared-process-history-.*\.json$/.test(name));
  const shared = path.join(directory, snapshot);
  const encoded = fs.readFileSync(shared, 'utf8');
  assert.doesNotMatch(encoded, /PRIVATE_|pid:|logs\.sqlite/);
  assert.equal(fs.statSync(shared).mode & 0o777, 0o600);
  const damaged = JSON.parse(encoded);
  damaged.value.hits = '01';
  fs.writeFileSync(shared, JSON.stringify(damaged));
  const independent = await peer();
  assert.deepEqual(await lookup(independent), answers[0], 'a corrupted result cannot transfer a false identity');
  assert.equal(independent.getInProcessTuiDiagnostics().scans, 1);
  const narrow = await peer();
  assert.deepEqual(await lookup(narrow, pids.slice(0, 2), starts, (now - 9) * 1000), new Set(),
    'a peer cannot use historical positives outside its search window');
  assert.deepEqual(await lookup(narrow), answers[0], 'a narrower negative cannot hide an older span');
  assert.equal(narrow.getInProcessTuiDiagnostics().lastReason, 'expandedWindow');

  const missingBirth = await peer();
  assert.deepEqual(await lookup(missingBirth, pids, new Map()), answers[0]);
  assert.equal(missingBirth.getInProcessTuiDiagnostics().sharedHits, 0);
  const reused = new Map(starts).set(pids[0], now * 1000);
  assert.deepEqual(await lookup(independent, pids, reused), new Set([pids[2]]));
  assert.equal(independent.getInProcessTuiDiagnostics().lastReason, 'newGeneration');

  // A sibling is about to publish a negative. Commit a same-id mutation
  // while a reader is waiting and then publish the now obsolete answer.
  const waiter = await peer();
  const claim = shared + '.collecting';
  fs.renameSync(shared, claim);
  const waiting = lookup(waiter);
  for (let attempt = 0; attempt < 200 && !waiter.getInProcessTuiDiagnostics().waits; attempt++) await delay(5);
  assert.equal(waiter.getInProcessTuiDiagnostics().waits, 1);
  executeSql(file, `UPDATE logs SET target='${signal}' WHERE id=2;`);
  fs.renameSync(claim, shared);
  assert.deepEqual(await waiting, new Set(pids));
  assert.equal(waiter.getInProcessTuiDiagnostics().sharedHits, 0);
  assert.deepEqual(await lookup(await peer()), new Set(pids));
  assert.deepEqual(await lookup(readers[0]), new Set(pids));
  assert.equal(readers[0].getInProcessTuiDiagnostics().reasons.sameWatermark, 1);
  executeSql(file, 'DELETE FROM logs;' + row(1, pids[1], true) + row(4000, pids[2], true));
  assert.deepEqual(await lookup(readers[0]), new Set([pids[1], pids[2]]));
  assert.equal(readers[0].getInProcessTuiDiagnostics().lastReason, 'rewind');
  fs.renameSync(file, file + '.retired');
  executeSql(file, schema + row(1, pids[0], true) + row(2, pids[1]) + row(4000, pids[2], true));
  assert.deepEqual(await lookup(readers[0]), answers[0]);
  assert.equal(readers[0].getInProcessTuiDiagnostics().lastReason, 'replacement');
  executeSql(file, row(4001, pids[1], true));
  assert.deepEqual(await lookup(readers[0]), new Set(pids));
  assert.equal(readers[0].getInProcessTuiDiagnostics().deltas, 1);

  if (DatabaseSync) {
    await releaseIdleSqliteWorker();
    const writer = new DatabaseSync(file);
    try {
      writer.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; DELETE FROM logs WHERE id=4001;");
      const reader = await peer();
      assert.deepEqual(await lookup(reader), answers[0]);
      const before = readSqliteRevision(file);
      const queries = count();
      assert.ok(before.walCommit);
      // On Linux, opening the shared WAL can change only its inode ctime.
      // Reproduce the metadata change independently of filesystem precision.
      const stat = fs.statSync;
      fs.statSync = (name, ...args) => {
        const info = stat(name, ...args);
        if (name === file + '-wal' && typeof info?.ctimeNs === 'bigint') info.ctimeNs += 1n;
        return info;
      };
      syncBuiltinESMExports();
      try {
        const changed = readSqliteRevision(file);
        assert.notEqual(changed.version, before.version);
        assert.equal(changed.walCommit, before.walCommit, 'WAL ctime alone is not a commit');
        assert.deepEqual(await lookup(reader), answers[0]);
        assert.equal(count(), queries, 'metadata alone cannot trigger a history lookup');
      } finally {
        fs.statSync = stat;
        syncBuiltinESMExports();
      }
      writer.exec('PRAGMA wal_checkpoint(PASSIVE);');
      const checkpoint = readSqliteRevision(file);
      assert.notEqual(checkpoint.version, before.version);
      assert.equal(checkpoint.walCommit, before.walCommit);
      assert.deepEqual(await lookup(reader), answers[0]);
      assert.equal(count(), queries, 'checkpoint alone cannot cause a repeated daily scan');
      writer.exec(`UPDATE logs SET target='${signal}' WHERE id=2;`);
      assert.notEqual(readSqliteRevision(file).walCommit, before.walCommit);
      assert.deepEqual(await lookup(reader), new Set(pids), 'a WAL-only historical update is visible');
    } finally { writer.close(); }
  }
  console.log('test-in-process-tuis-history: PASS');
} finally {
  await releaseIdleSqliteWorker();
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  fs.rmSync(root, { recursive: true, force: true });
}
