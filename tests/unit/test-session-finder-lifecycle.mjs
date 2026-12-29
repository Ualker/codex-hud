import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { availableRollout, SessionFinder } from '../../dist/collectors/session-finder.js';
import { getInProcessTuiDiagnostics, needsInProcessTuiRecheck } from '../../dist/collectors/in-process-tuis.js';
import { getSqliteWorkerResources, releaseIdleSqliteWorker } from '../../dist/collectors/sqlite.js';
import { getProbeDiagnostics } from '../../dist/utils/probe-latency.js';
import { getCodexDataNamespace } from '../../dist/utils/codex-path.js';
import { resolveHudStateFile } from '../../dist/utils/state-dir.js';
import { executeSql } from '../helpers/sqlite.mjs';
import { freezeFileRevision } from '../helpers/frozen-file-revision.mjs';

// Codex 0.170: /clear starts a thread before its first rollout exists. Its
// old thread can log teardown a minute later. Neither mtime nor persistence
// rank identifies the thread currently selected by this TUI.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-lifecycle-'));
const saved = { ...process.env };
const oldId = '01a10000-0000-7000-8000-000000000001';
const newId = '01a10000-0000-7000-8000-000000000002';
const home = path.join(root, 'codex');
const cwd = path.join(root, 'project');
fs.mkdirSync(home, { recursive: true });
fs.mkdirSync(cwd);
process.env.CODEX_HOME = home;
process.env.CODEX_HUD_MAIN_PANE = '%1';
process.env.HOME = root;
process.env.XDG_STATE_HOME = path.join(root, 'state');
delete process.env.CODEX_SESSIONS_PATH;
const db = path.join(home, 'logs_2.sqlite');
const schema = `CREATE TABLE logs (id INTEGER PRIMARY KEY, ts INTEGER, ts_nanos INTEGER,
  level TEXT, target TEXT, feedback_log_body TEXT, thread_id TEXT, process_uuid TEXT);`;
executeSql(db, schema);
const quote = value => `'${String(value).replaceAll("'", "''")}'`;
let sequence = 0;
function log(request, threadId, { method = 'thread/start', client = 'codex-tui',
  pid = process.pid, connection = 0, target = 'codex_core::shell_snapshot', notification = false } = {}) {
  const ms = Date.now() + sequence++;
  const body = `app_server.request{rpc.method="${method}" rpc.transport="in-process" ` +
    `rpc.request_id=${request} app_server.connection_id=${connection} app_server.client_name="${client}"}:` +
    (notification ? 'app_server.thread_start.notify_started{}: app-server event: thread/started targeted_connections=0' : 'handled');
  executeSql(db, `INSERT INTO logs VALUES (${sequence}, ${Math.floor(ms / 1000)}, ${(ms % 1000) * 1e6},
    'INFO', ${quote(target)}, ${quote(body)}, ${threadId ? quote(threadId) : 'NULL'}, ${quote(`pid:${pid}:fixture`)});`);
  return ms;
}
function turnOutput(threadId, startedAt) {
  const stamp = Math.trunc(startedAt).toString(16).padStart(12, '0');
  const turnId = `${stamp.slice(0, 8)}-${stamp.slice(8)}-7000-8000-000000000001`;
  const body = `session_loop{thread_id=${threadId}}:submission_dispatch{codex.op="turn_input"}:` +
    `codex.turn_input{conversation.id=${threadId} turn.id="${turnId}"}:turn{}: output`;
  const ms = Math.max(Date.now() + sequence++, startedAt + 1);
  executeSql(db, `INSERT INTO logs VALUES (${sequence}, ${Math.floor(ms / 1000)}, ${(ms % 1000) * 1e6},
    'INFO', 'codex_core::session::world_state', ${quote(body)}, ${quote(threadId)}, ${quote(`pid:${process.pid}:fixture`)});`);
}
function rollout(id, source = 'cli') {
  const now = new Date();
  const dir = path.join(home, 'sessions', String(now.getFullYear()),
    String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0'));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `rollout-2026-11-18T16-27-21-${id}.jsonl`);
  fs.writeFileSync(file, JSON.stringify({ type: 'session_meta', timestamp: now.toISOString(),
    payload: { id, cwd, source, originator: 'codex-tui' } }) + '\n');
  return fs.realpathSync(file);
}
const changes = [];
function finder(Finder = SessionFinder, pid = process.pid) {
  const value = new Finder(cwd, session => changes.push(session?.sessionId ?? null), new Date());
  // Only OS ownership discovery is faked. Ledger SQL, ordering, metadata,
  // binding callbacks and rollout discovery use the real implementation.
  const tree = { processIds: [String(pid)], commands: ['/usr/local/bin/codex'],
    codexPids: [String(pid)], tuiPids: [String(pid)], daemonPids: [] };
  value.getPanePid = async () => String(pid);
  value.getProcessTree = async () => tree;
  return value;
}
try {
  const oldPath = rollout(oldId);
  const temporary = '01a10000-0000-7000-8000-000000000005';
  const helperOnlyPid = process.ppid;
  const tentative = finder(SessionFinder, helperOnlyPid);
  log(1, temporary, { pid: helperOnlyPid, method: 'turn/start' });
  assert.equal((await tentative.check(true))?.sessionId, temporary, 'the first row carries no helper evidence');
  log('temporary-structured-work', temporary, { pid: helperOnlyPid });
  assert.equal(await tentative.check(), null, 'late proof must revoke a tentative binding with no alternative');
  tentative.setIdleFor(600_000);
  assert.equal(tentative.discovery.limitMs, 12_000, 'deep idle alone cannot prove thread ownership');
  assert.equal(tentative.discovery.quiet, false);
  assert.equal(await finder(SessionFinder, helperOnlyPid).check(true), null,
    'when only a helper survives, process history must not bind it as a new session');
  log(26, oldId);
  const live = finder();
  assert.equal((await live.check(true))?.path, oldPath);
  const shared = resolveHudStateFile(`shared-in-process-${process.pid}-ledger-${getCodexDataNamespace()}.json`);
  const firstSnapshot = fs.readFileSync(shared);
  const sqlCount = () => getProbeDiagnostics().sqlite?.count ?? 0;
  live.discovery.intervalMs = 12_000;
  for (const [quiet, expected] of [[29_999, 12_000], [30_000, 18_000], [120_000, 30_000], [300_000, 45_000],
    [600_000, 60_000], [0, 12_000]]) {
    live.setIdleFor(quiet);
    assert.equal(live.discovery.intervalMs, expected, 'process scan budget for ' + quiet);
  }
  live.setIdleFor(600_000);
  await releaseIdleSqliteWorker();
  const idleQueries = sqlCount();
  // Exercise both the frequent poll and the expensive cadence becoming due.
  await live.check();
  live.discovery.lastAt = 0;
  assert.equal((await live.check())?.path, oldPath);
  assert.equal(sqlCount(), idleQueries, 'unchanged deep-idle binding issues no SQLite query');
  assert.equal(getSqliteWorkerResources().active, false, 'a retired worker stays retired');
  // A different process can be very busy in the same database. We need a
  // watermark, but not a second query for this connection's request text.
  log(1, newId, { pid: process.pid + 100000, method: 'thread/resume' });
  const probes = sqlCount();
  assert.equal((await live.check())?.path, oldPath);
  assert.equal(sqlCount() - probes, 1, 'one bounded query for an unrelated append');
  assert.equal(live.getDiagnostics().daemonLogRowId, sequence, 'publish the newly verified cursor');
  // An older selection followed by enough noise to fill the shared window
  // still has to be consumed, not acknowledged via a truncated tail.
  log(32, newId, { method: 'thread/resume' });
  executeSql(db, Array.from({ length: 135 }, () =>
    `INSERT INTO logs VALUES (${++sequence}, 1, 0, 'INFO', 'fixture', 'unrelated', NULL, 'pid:0:noise');`).join('\n'));
  assert.equal((await live.check())?.sessionId, newId);
  log(33, oldId, { method: 'thread/resume' });
  assert.equal((await live.check())?.path, oldPath);
  live.setIdleFor(0);
  log(41, null, { target: 'codex_app_server::outgoing_message', notification: true });
  log(41, newId);
  // Delayed output on an old request must not move the UI backwards.
  log(26, oldId);
  assert.equal((await live.check(true))?.sessionId, newId,
    'a successful /clear selects the new log-backed thread over the old persisted rollout');
  assert.equal(live.getDiagnostics().awaitingFirstTurn, true);
  const readDir = fs.readdirSync;
  const exists = fs.existsSync;
  fs.existsSync = file => {
    assert.ok(!String(file).startsWith('codex-log://'), 'a log-only binding has no filesystem path to check');
    return exists(file);
  };
  let repeatedScans = 0;
  fs.readdirSync = (dir, ...args) => {
    if (dir === path.dirname(oldPath)) repeatedScans++;
    return readDir(dir, ...args);
  };
  syncBuiltinESMExports();
  try {
    live.threadFactsCache.get(newId).fetchedAt = Date.now();
    assert.equal((await live.check(true))?.sessionId, newId);
    assert.equal(availableRollout(live.getCurrentSession()), null);
    assert.equal(repeatedScans, 0, 'a pending log-only thread reuses a recent negative file lookup');
  } finally {
    fs.existsSync = exists;
    fs.readdirSync = readDir;
    syncBuiltinESMExports();
  }
  assert.equal((await finder().check(true))?.sessionId, newId,
    'a cold HUD must recover the same selection from request order');

  // No lifecycle event on task completion, /status or Ctrl+L: normal polling
  // must retain the completed task, even with a plain "Ready" TUI footer.
  const stableChanges = changes.length;
  await live.check(true);
  assert.equal(changes.length, stableChanges);
  const success = { notification: true, target: 'codex_app_server::outgoing_message' };
  log('temporary-structured-work', null, success);
  assert.equal((await live.check())?.sessionId, newId, 'a temporary thread/started cannot clear the main prompt');
  log('temporary-structured-work', temporary);
  log('"temporary-structured-turn-work"', temporary, { method: 'turn/start' });
  assert.equal((await live.check())?.sessionId, newId, 'the real empty prompt survives temporary work');
  assert.equal(changes.length, stableChanges, 'no transient rebinding or parser reset');
  rollout(temporary);
  turnOutput(temporary, Date.now() + sequence);
  assert.equal((await live.check())?.sessionId, newId, 'turn recovery also excludes known helper IDs');
  log(42, null); // request begun is not a successful creation
  log(42, null, { notification: true }); // same words in an unrelated log target
  log(42, null, { ...success, method: 'thread/read' });
  log(90, null, { ...success, pid: process.pid + 100000 }); // another pane in this cwd
  log(90, null, { ...success, client: 'vscode', connection: 1 });
  assert.equal((await live.check(true))?.sessionId, newId);
  assert.equal(live.isAwaitingSessionId(), false);

  // Exercise the incremental path while full resolution is deeply idle.
  live.setIdleFor(600_000);
  live.discovery.lastAt = Date.now();
  live.discovery.intervalMs = 60000;
  live.getProcessTree = async () => { throw new Error('fast polling must not rescan processes'); };
  log(43, null, success);
  assert.equal(await live.check(), null);
  assert.equal(live.isAwaitingSessionId(), true);
  assert.equal(live.getPreviousSessionId(), newId);
  const pendingChanges = changes.length;
  log('"temporary-structured-pending"', null, success);
  log('temporary-structured-pending', temporary);
  assert.equal(await live.check(), null, 'a helper cannot resolve a pending /clear');
  assert.equal(changes.length, pendingChanges);
  log(41, newId); // late snapshot from before clear
  await live.check();
  assert.equal(changes.length, pendingChanges, 'old events cannot undo or repeat a clear');
  assert.equal((await finder().check(true)), null, 'cold reload retains a pending successful start');
  log(44, null, success);
  await live.check();
  assert.equal(changes.length, pendingChanges + 2, 'two consecutive clears have distinct generations (plus cold binding)');
  log(43, newId); // ID for the skipped intermediate session
  assert.equal(await live.check(), null);
  const thirdId = '01a10000-0000-7000-8000-000000000003';
  const thirdPath = rollout(thirdId);
  log(44, thirdId);
  log(45, thirdId, { method: 'turn/start' }); // user typed immediately after /clear
  assert.equal((await live.check())?.path, thirdPath);
  assert.equal(live.isAwaitingSessionId(), false);
  log(44, null, success); // delayed notification cannot wipe an already-known thread
  assert.equal((await live.check())?.sessionId, thirdId);
  log(46, oldId, { method: 'thread/resume' });
  assert.equal((await live.check())?.path, oldPath, '/resume can intentionally return to an older ID');
  const sideId = '01a10000-0000-7000-8000-000000000004';
  log(47, sideId, { method: 'thread/fork' });
  log(48, sideId, { method: 'turn/start' });
  assert.equal((await live.check())?.sessionId, oldId, 'a transient side conversation cannot steal the main pane');

  const clearedAt = log(50, thirdId);
  turnOutput(oldId, clearedAt - 60000);
  assert.equal((await live.check())?.sessionId, thirdId,
    'late output of a turn begun before /clear cannot replace the fresh thread');
  // Real 0.170 incident: 1000-row pruning removed the resume and turn/start
  // requests, but current user-turn spans still identify the resumed root.
  turnOutput(oldId, clearedAt + 1);
  assert.equal((await live.check())?.sessionId, oldId, 'a newer root user turn recovers a pruned resume request');
  assert.equal((await finder().check(true))?.sessionId, oldId, 'cold reload recovers the active root, not an old empty start');
  const pendingAt = log(51, null, success);
  turnOutput(oldId, clearedAt + 1);
  turnOutput(sideId, pendingAt + 1);
  assert.equal(await live.check(), null,
    'after another clear, late old output and newer /side output both leave the fresh prompt intact');

  // A missing JSONL does not prove the thread is new. Resumed threads
  // and started turns can also have unavailable or delayed history.
  const freshId = '01a10000-0000-7000-8000-000000000006';
  const firstTurnFinder = finder();
  log(52, newId, { method: 'thread/resume' });
  assert.equal((await firstTurnFinder.check(true))?.sessionId, newId);
  assert.equal(firstTurnFinder.getDiagnostics().awaitingFirstTurn, false);
  firstTurnFinder.setIdleFor(600_000);
  assert.equal(firstTurnFinder.discovery.quiet, false, 'a resumed thread without a file is not a new prompt');
  log(53, freshId);
  assert.equal((await firstTurnFinder.check(true))?.sessionId, freshId);
  assert.equal(firstTurnFinder.getDiagnostics().awaitingFirstTurn, true);
  firstTurnFinder.setIdleFor(600_000);
  assert.equal(firstTurnFinder.discovery.quiet, true);
  log(54, freshId, { method: 'turn/start' });
  assert.equal((await firstTurnFinder.check(true))?.sessionId, freshId);
  assert.equal(firstTurnFinder.getDiagnostics().awaitingFirstTurn, false);
  assert.equal(firstTurnFinder.discovery.quiet, false, 'the first turn exits idle before the rollout exists');
  firstTurnFinder.setIdleFor(600_000);
  assert.equal(firstTurnFinder.discovery.quiet, false, 'a delayed file cannot restore idle after the turn');
  const firstPath = rollout(freshId);
  await firstTurnFinder.noteRolloutAppeared(firstPath);
  assert.equal(availableRollout(await firstTurnFinder.check(true))?.path, firstPath);
  assert.equal(firstTurnFinder.getDiagnostics().awaitingFirstTurn, false);

  const prunedId = '01a10000-0000-7000-8000-000000000007';
  const prunedAt = log(55, prunedId);
  turnOutput(prunedId, prunedAt + 1);
  assert.equal((await firstTurnFinder.check(true))?.path, 'codex-log://' + prunedId);
  assert.equal(firstTurnFinder.getDiagnostics().awaitingFirstTurn, false,
    'user turn evidence survives a missing turn/start request and a missing file');

  // After a repair the database name, daemon PID, log UUID and connection
  // number can all match the previous epoch. A cold HUD sees its shared cache.
  const recovered = finder();
  log(90, oldId);
  assert.equal((await recovered.check(true))?.path, oldPath);
  const oldInode = fs.statSync(db).ino;
  fs.renameSync(db, db + '.old');
  executeSql(db, schema);
  assert.notEqual(fs.statSync(db).ino, oldInode);
  const newPath = rollout(newId);
  sequence = 0;
  log(1, newId);
  log(2, newId);
  fs.writeFileSync(shared, firstSnapshot);
  const coldModule = new URL('../../dist/collectors/session-finder.js?after-replacement', import.meta.url);
  const cold = finder((await import(coldModule.href)).SessionFinder);
  assert.equal((await cold.check(true))?.path, newPath, 'old snapshot cannot restore a higher-priority selection across inodes');
  assert.equal((await recovered.check(true))?.path, newPath, 'a warm forced check restarts its cursor in the new database');

  sequence = 1000;
  log(999, newId);
  await recovered.check(true);
  const beforeRewind = new URL('../../dist/collectors/session-finder.js?before-rewind', import.meta.url);
  await finder((await import(beforeRewind.href)).SessionFinder).check(true);
  const highSnapshot = fs.readFileSync(shared);
  executeSql(db, 'DELETE FROM logs');
  assert.equal(await recovered.check(), null, 'a verified empty database cannot retain the old binding');
  sequence = 0;
  log(1, oldId);
  fs.writeFileSync(shared, highSnapshot);
  const afterRewind = new URL('../../dist/collectors/session-finder.js?after-rewind', import.meta.url);
  assert.equal((await finder((await import(afterRewind.href)).SessionFinder).check(true))?.path, oldPath,
    'same-inode snapshots beyond the current watermark cannot restore old facts');
  assert.equal((await recovered.check(true))?.path, oldPath);

  recovered.setIdleFor(600_000);
  executeSql(db, 'ALTER TABLE logs RENAME TO saving_logs');
  await recovered.check();
  const failedQueries = sqlCount();
  assert.equal((await recovered.check())?.path, oldPath);
  assert.ok(sqlCount() > failedQueries, 'a failed watermark probe never certifies an unchanged database');
  executeSql(db, 'ALTER TABLE saving_logs RENAME TO logs');

  let DatabaseSync;
  try { ({ DatabaseSync } = await import('node:sqlite')); }
  catch (error) { if (error.code !== 'ERR_UNKNOWN_BUILTIN_MODULE') throw error; }
  if (DatabaseSync) {
    const writer = new DatabaseSync(db);
    const restore = [];
    try {
      writer.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; UPDATE logs SET level='DEBUG';");
      log(2, oldId);
      for (const suffix of ['', '-wal', '-shm']) restore.push(freezeFileRevision(db + suffix));
      await recovered.check();
      await releaseIdleSqliteWorker();
      assert.equal((await recovered.check())?.path, oldPath);
      assert.equal(getSqliteWorkerResources().active, false);
      const open = fs.openSync;
      const indexPath = fs.realpathSync(db + '-shm');
      fs.openSync = (file, ...args) => {
        if (file === indexPath) throw Object.assign(new Error('unreadable WAL index'), { code: 'EACCES' });
        return open(file, ...args);
      };
      syncBuiltinESMExports();
      try {
        await recovered.check();
        const uncertainQueries = sqlCount();
        await recovered.check();
        assert.ok(sqlCount() > uncertainQueries, 'an unreadable WAL index cannot suppress the next probe');
      } finally {
        fs.openSync = open;
        syncBuiltinESMExports();
      }
      const header = fs.readFileSync(db).subarray(0, 32);
      log(3, null, success);
      assert.deepEqual(fs.readFileSync(db).subarray(0, 32), header);
      assert.equal(await recovered.check(), null, 'a WAL-only /clear is detected even with frozen file metadata');
      assert.equal(recovered.isAwaitingSessionId(), true);
    } finally {
      for (const reset of restore.reverse()) reset();
      writer.close();
    }
  }
  log(4, oldId);
  assert.equal((await recovered.check(true))?.path, oldPath);
  const source = { subagent: { thread_spawn: { parent_thread_id: oldId, depth: 1 } } };
  const child = '01a10000-0000-7000-8000-000000000006';
  rollout(child, source);
  turnOutput(child, Date.now() + sequence);
  assert.equal((await recovered.check())?.path, oldPath,
    'a newer child turn cannot take over its parent on an install without a state database');
  assert.equal((await finder().check(true))?.path, oldPath, 'cold recovery also excludes the typed child');
  assert.equal((await recovered.check(true))?.path, oldPath, 'a full verification still follows the parent');
  const movedPath = path.join(path.dirname(oldPath), `rollout-2026-11-18T17-30-00-${oldId}.jsonl`);
  fs.copyFileSync(oldPath, movedPath);
  const state = path.join(home, 'state_5.sqlite');
  const stateSchema = `
    CREATE TABLE threads(id TEXT, rollout_path TEXT, thread_source TEXT, archived INTEGER);
    CREATE TABLE thread_spawn_edges(child_thread_id TEXT);`;
  executeSql(state, `${stateSchema}
    INSERT INTO threads VALUES (${quote(oldId)}, ${quote(movedPath)}, 'cli', 0);`);
  recovered.discovery.lastAt = 0;
  assert.equal((await recovered.check())?.path, movedPath, 'an unchanged logs DB cannot hide a new authoritative rollout path');
  const lateEdge = '01a10000-0000-7000-8000-000000000007';
  const latePath = rollout(lateEdge, source);
  executeSql(state, `INSERT INTO threads VALUES (${quote(lateEdge)}, ${quote(latePath)}, 'cli', 0);`);
  turnOutput(lateEdge, Date.now() + sequence);
  assert.equal((await recovered.check())?.path, movedPath, 'typed metadata excludes a child before its edge is committed');
  const edgeOnly = '01a10000-0000-7000-8000-000000000008';
  const edgePath = rollout(edgeOnly);
  executeSql(state, `INSERT INTO thread_spawn_edges VALUES (${quote(edgeOnly)});`);
  const newer = path.join(home, 'state_6.sqlite');
  executeSql(newer, `${stateSchema}
    INSERT INTO threads VALUES (${quote(edgeOnly)}, ${quote(edgePath)}, 'cli', 0);`);
  fs.utimesSync(newer, new Date(), new Date(Date.now() + 1000));
  turnOutput(edgeOnly, Date.now() + sequence);
  assert.equal((await finder().check(true))?.path, movedPath,
    'a partial newer schema must not hide an older index path or spawn edge');
  log(5, newId, { method: 'thread/resume' });
  assert.equal((await recovered.check())?.path, newPath, 'an actual root can still take over');

  // Restoring a backup in place can leave all filesystem identities and
  // the highest row number intact. Preserve an old snapshot as a stale peer.
  log(99, oldId);
  recovered.daemonLink.ledger.sharedWriteAt = -Infinity;
  assert.equal((await recovered.check(true))?.path, movedPath);
  const beforeRestore = fs.readFileSync(shared);
  const restoredInode = fs.statSync(db).ino;
  executeSql(db, `UPDATE logs SET thread_id=${quote(newId)} WHERE id=${sequence};`);
  assert.equal((await recovered.check(true))?.path, newPath, 'changed sampled rows invalidate an equal-watermark cursor');
  const tip = sequence;
  executeSql(db, 'DELETE FROM logs');
  sequence = 0;
  log(1, oldId);
  sequence = tip;
  log(1, newId, { pid: process.pid + 100000 });
  assert.equal(fs.statSync(db).ino, restoredInode);
  assert.equal((await recovered.check(true))?.path, movedPath, 'a higher watermark cannot conceal a restored database');
  fs.writeFileSync(shared, beforeRestore);
  recovered.daemonLink.ledger.sharedReadAt = -Infinity;
  log(2, newId);
  assert.equal((await recovered.check(true))?.path, newPath, 'a stale peer cannot reintroduce a disproved high-order request');
  executeSql(db, `UPDATE logs SET process_uuid='pid:0:restored' WHERE id=1 OR id=${sequence};`);
  assert.equal(await recovered.check(true), null, 'a restore that removed all connection evidence must revoke the binding');

  // Two generations both contain this live process and connection. Only one
  // is open by the process, while the newer file shows a different thread.
  const multi = path.join(root, 'multiple-logs');
  fs.mkdirSync(multi);
  process.env.CODEX_HOME = multi;
  process.env.CODEX_SESSIONS_PATH = path.join(home, 'sessions');
  const active = path.join(multi, 'logs_1.sqlite'), copy = path.join(multi, 'logs_2.sqlite');
  for (const file of [active, copy]) executeSql(file, schema);
  const writer = spawn(process.execPath, ['-e',
    'require("node:fs").openSync(process.argv[1], "r+"); process.stdout.write("ready"); process.stdin.resume()', active],
    { stdio: ['pipe', 'pipe', 'inherit'] });
  const exited = once(writer, 'exit');
  try {
    await once(writer.stdout, 'data');
    const uuid = quote(`pid:${writer.pid}:fixture`);
    for (const [file, thread] of [[active, oldId], [copy, newId]]) {
      executeSql(file, `INSERT INTO logs VALUES (1, ${Math.floor(Date.now() / 1000)}, 0,
        'INFO', 'codex_core', 'legacy process event', ${quote(thread)}, ${uuid});`);
    }
    assert.equal((await finder(SessionFinder, writer.pid).check(true))?.sessionId, oldId,
      'legacy process rows use the database actually opened by the TUI');
    const body = 'app_server.request{rpc.method="thread/start" rpc.request_id=1 app_server.connection_id=0 app_server.client_name="codex-tui"}: handled';
    for (const file of [active, copy]) executeSql(file, `UPDATE logs SET feedback_log_body=${quote(body)};`);
    const owner = finder(SessionFinder, writer.pid);
    assert.equal((await owner.check(true))?.sessionId, oldId, 'duplicated connection evidence is settled by a real OS descriptor');
    owner.setIdleFor(600_000);
    await releaseIdleSqliteWorker();
    const multiQueries = sqlCount();
    owner.discovery.lastAt = 0;
    assert.equal((await owner.check())?.sessionId, oldId);
    assert.equal(sqlCount(), multiQueries, 'unchanged alternative schemas cause no deep-idle SQLite queries');
    assert.equal(getSqliteWorkerResources().active, false);

    // A second live client has no server evidence. After an unrelated
    // append, its negative must be rechecked even if the active database
    // then goes quiet and the ordinary full resolve is still backed off.
    const tree = await owner.getProcessTree();
    tree.tuiPids.push(String(process.pid));
    tree.daemonPids.push(String(process.ppid));
    assert.equal((await owner.check(true))?.sessionId, oldId);
    executeSql(active, "INSERT INTO logs VALUES (2, 1, 0, 'INFO', 'other', 'noise', NULL, 'pid:0:other');");
    assert.equal((await owner.check(true))?.sessionId, oldId);
    const actualNow = Date.now;
    const due = actualNow() + 60_001;
    const canonical = fs.realpathSync(active);
    assert.equal(needsInProcessTuiRecheck([canonical], due), true);
    const prior = getInProcessTuiDiagnostics().rechecks;
    try {
      Date.now = () => due;
      owner.discovery.lastAt = due;
      assert.equal((await owner.check())?.sessionId, oldId);
      assert.ok(getInProcessTuiDiagnostics().rechecks > prior);
      assert.equal(needsInProcessTuiRecheck([canonical], due), false);
    } finally { Date.now = actualNow; }
  } finally {
    writer.stdin.end();
    await exited;
  }

  const waitingHome = path.join(root, 'waiting');
  fs.mkdirSync(waitingHome);
  process.env.CODEX_HOME = waitingHome;
  const pendingLogs = path.join(waitingHome, 'logs_2.sqlite');
  const pid = quote(`pid:${process.pid}:fixture`);
  executeSql(pendingLogs, `${schema}
    INSERT INTO logs VALUES (1, ${Math.floor(Date.now() / 1000)}, 0, 'INFO', 'codex_tui', 'connected app-server', NULL, ${pid});`);
  const waiting = finder();
  const probe = waiting.getProcessTree;
  let pendingProbes = 0;
  waiting.getProcessTree = async () => { pendingProbes++; return probe(); };
  assert.equal(await waiting.check(), null);
  assert.equal(waiting.getDiagnostics().waitingReason, 'Waiting for confirmed connection ownership');
  assert.equal(waiting.getDiagnostics().reliability, 'pending');
  for (const expected of [6000, 9000, 12000, 12000]) {
    waiting.discovery.lastAt = 0;
    assert.equal(await waiting.check(), null);
    assert.equal(waiting.discovery.intervalMs, expected);
  }
  waiting.discovery.lastAt = Date.now() - 4001;
  await waiting.check();
  assert.equal(pendingProbes, 5, 'an unchanged pending client avoids the four-second full ps scan');
  executeSql(pendingLogs, "INSERT INTO logs VALUES (2, 1, 0, 'INFO', 'other', 'noise', NULL, 'pid:0:other');");
  await waiting.check();
  assert.equal(pendingProbes, 5, 'an unrelated append does not wake a full process scan');
  assert.equal(waiting.discovery.intervalMs, 12000);
  await waiting.check(true);
  assert.equal(pendingProbes, 6, 'a watcher can always request a fresh probe');
  assert.equal(waiting.discovery.intervalMs, 4000);
  waiting.pendingOwnership.pids.push('2147483647');
  await waiting.check();
  assert.equal(pendingProbes, 7, 'a disconnected process bypasses the backoff');
  const start = 'app_server.request{rpc.method="thread/start" rpc.request_id=1 app_server.connection_id=0 app_server.client_name="codex-tui"}: handled';
  executeSql(pendingLogs, `INSERT INTO logs VALUES (3, ${Math.floor(Date.now() / 1000)}, 0, 'INFO',
    'codex_core', ${quote(start)}, ${quote(newId)}, ${pid});`);
  assert.equal((await waiting.check())?.path, newPath, 'new connection evidence immediately rechecks the pane');
  assert.equal(pendingProbes, 8);
  assert.equal(waiting.pendingOwnership, undefined);
  assert.equal(waiting.getDiagnostics().reliability, 'verified');
} finally {
  for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
  Object.assign(process.env, saved);
  fs.rmSync(root, { recursive: true, force: true });
}
console.log('Session lifecycle binding tests passed');
