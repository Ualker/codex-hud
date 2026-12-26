import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SessionFinder } from '../../dist/collectors/session-finder.js';
import { releaseIdleSqliteWorker } from '../../dist/collectors/sqlite.js';
import { getSqliteDiagnostics } from '../../dist/utils/sqlite-probe.js';
import { getProbeDiagnostics } from '../../dist/utils/probe-latency.js';
import { readSharedSnapshot, writeSharedSnapshot } from '../../dist/utils/shared-snapshot.js';
import { executeSql } from '../helpers/sqlite.mjs';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hud-ownership-')));
const saved = { ...process.env };
const main = '019fffff-0000-7000-8000-000000000001';
const side = '019fffff-0000-7000-8000-000000000002';
const child = '019fffff-0000-7000-8000-000000000003';
const pid = String(process.pid);
const daemon = String(process.ppid);
const stamp = Math.floor(Date.now() / 1000);
const quote = s => "'" + s.replaceAll("'", "''") + "'";

function fixture(name, managed = false) {
  // Keep each CODEX_HOME separate from the Linux HUD cache in XDG_STATE_HOME.
  const home = path.join(root, `codex-${name}`);
  fs.mkdirSync(home);
  process.env.CODEX_HOME = home;
  const db = path.join(home, 'logs_2.sqlite');
  executeSql(db, `CREATE TABLE logs(id INTEGER PRIMARY KEY, ts INTEGER, ts_nanos INTEGER,
    level TEXT, target TEXT, feedback_log_body TEXT, thread_id TEXT, process_uuid TEXT);
    CREATE INDEX idx_logs_ts ON logs(ts);
    CREATE INDEX idx_logs_process_uuid_threadless_ts ON logs(process_uuid, ts) WHERE thread_id IS NULL;`);
  const changes = [];
  const finder = () => {
    const value = new SessionFinder(root, session => changes.push(session?.sessionId ?? null), new Date());
    const tree = { processIds: [pid], commands: ['/usr/local/bin/codex'], codexPids: [pid],
      tuiPids: [pid], daemonPids: managed ? [daemon] : [] };
    value.getPanePid = async () => pid;
    value.getProcessTree = async () => tree;
    return value;
  };
  const request = (id, method, thread, connection = 0, ts = stamp, owner = managed ? daemon : pid) => {
    const body = `app_server.request{rpc.method="${method}" rpc.request_id=${id} app_server.connection_id=${connection} app_server.client_name="codex-tui"}: ` +
      (thread ? 'handled' : 'app-server event: thread/started');
    executeSql(db, `INSERT INTO logs VALUES (${id}, ${ts}, ${id}, 'INFO', 'codex_app_server::outgoing_message',
      ${quote(body)}, ${thread ? quote(thread) : 'NULL'}, 'pid:${owner}:fixture');`);
  };
  const connect = (id, ts) => executeSql(db, `INSERT INTO logs VALUES (${id}, ${ts}, ${id}, 'INFO',
    'codex_tui', 'connected app-server', NULL, 'pid:${pid}:client');`);
  const rollout = (id, hour = '00') => {
    const now = new Date();
    const dir = path.join(home, 'sessions', String(now.getFullYear()), String(now.getMonth() + 1).padStart(2, '0'),
      String(now.getDate()).padStart(2, '0'));
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `rollout-2026-12-19T${hour}-00-00-${id}.jsonl`);
    fs.writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { id, cwd: root, source: 'cli' } }) + '\n');
    return file;
  };
  return { home, db, request, connect, finder, changes, rollout };
}

try {
  process.env.HOME = root;
  process.env.XDG_STATE_HOME = path.join(root, 'state');
  process.env.CODEX_HUD_MAIN_PANE = '%3';
  delete process.env.CODEX_SESSIONS_PATH;

  {
    const { request, finder, rollout } = fixture('side-only');
    request(1, 'thread/fork', side);
    request(2, 'turn/start', side);
    const cold = finder();
    assert.equal(await cold.check(true), null, 'a pruned parent must not expose /side via process fallback');
    assert.equal(cold.getDiagnostics().error, null);
    const file = rollout(side);
    assert.equal(await cold.noteRolloutAppeared(file), true);
    assert.equal(cold.getCurrentSession()?.path, file, 'a persisted fork becomes selectable');
  }

  {
    const { request, finder, rollout } = fixture('side-interleaved');
    const file = rollout(main);
    const warm = finder();
    request(1, 'thread/start', main);
    assert.equal((await warm.check(true))?.path, file);
    request(2, 'thread/fork', side);
    request(3, 'turn/start', side);
    request(4, 'turn/start', main);
    request(5, 'turn/start', side);
    assert.equal((await warm.check())?.path, file, 'interleaved main and side turns retain their origin');
    assert.equal((await finder().check(true))?.path, file);
    request(6, 'thread/resume', side);
    assert.equal((await warm.check())?.sessionId, side, 'explicit resume is a new selection');
  }

  {
    const { db, request, connect, finder, changes, rollout } = fixture('managed', true);
    const client = finder();
    const discover = client.getProcessTree;
    let scans = 0;
    client.getProcessTree = async () => { scans++; return discover(); };
    request(1, 'thread/start', null);
    assert.equal(await client.check(true), null);
    assert.equal(client.isAwaitingSessionId(), true);
    assert.equal(client.getDiagnostics().reliability, 'inferred');
    assert.equal(client.getDiagnostics().evidence, 'startup-timing');
    assert.equal(client.daemonLink.ledger.connections.get(0).owner, undefined);
    executeSql(db, `INSERT INTO logs VALUES (2, ${stamp}, 2, 'INFO', 'codex_tui', 'unrelated', NULL, 'pid:2147483647:other');`);
    assert.equal(await client.check(), null);
    assert.equal(scans, 1, 'an unrelated write does not force new ownership discovery');
    executeSql(db, `INSERT INTO logs VALUES (3, ${stamp}, 3, 'INFO', 'codex_tui', 'connected app-server', NULL, 'pid:2147483647:other');`);
    assert.equal(await client.check(), null, 'a competing connect line must revoke a startup guess immediately');
    assert.equal(client.isAwaitingSessionId(), false);
    assert.equal(client.getDiagnostics().source, 'unbound');
    assert.equal(client.getDiagnostics().reliability, 'pending');
    assert.match(client.getDiagnostics().waitingReason, /confirmed connection/);
    await client.check(true);
    assert.deepEqual(changes, [null, null], 'enter and revoke the fresh prompt exactly once each');
    const file = rollout(main);
    connect(4, stamp + 5);
    request(5, 'thread/start', main, 1, stamp + 5);
    assert.equal((await client.check())?.path, file);
    assert.equal(client.getDiagnostics().reliability, 'verified');
    assert.equal(client.getDiagnostics().evidence, 'connect-line');
  }

  // Feed OS birth observations explicitly to exercise the same generations
  // on /proc and ps. Ledger reads, rollout discovery and selection are real.
  for (const kind of ['delayed-resume', 'side', 'persisted-fork']) {
    const { db, request, connect, finder, rollout } = fixture('restart-' + kind, true);
    const client = finder();
    const tree = await client.getProcessTree();
    const oldDaemon = '2147483647';
    const birth = stamp - 100, restart = stamp - 5;
    const starts = new Map([[pid, birth * 1000], [daemon, restart * 1000]]);
    const lookup = () => client.findDaemonConnection(tree, pid, new Set(), db, Date.now(), starts);
    rollout(main);
    connect(1, birth + 1);
    request(2, 'thread/start', main, 5, birth + 1, oldDaemon);
    if (kind !== 'delayed-resume') {
      request(3, 'thread/fork', side, 5, birth + 5, oldDaemon);
      request(4, 'turn/start', side, 5, birth + 6, oldDaemon);
    }
    if (kind === 'persisted-fork') rollout(side);
    request(5, 'initialize', null, 2, restart + 1);
    if (kind === 'delayed-resume') {
      assert.equal(await lookup(), 'unpaired', 'initialize alone cannot prove the new owner');
    }
    const selected = kind === 'persisted-fork' ? side : main;
    request(6, 'thread/resume', selected, 2, restart + 2);
    const link = await lookup();
    assert.equal(link.connectionId, 2, kind + ' must recover on the first poll with a resume');
    assert.equal(link.inferred, false);
    assert.equal(link.evidence, 'reconnect');
    assert.equal((await client.connectionBinding(link)).threadId, selected);
  }

  {
    const { db, request, connect, finder, rollout, changes } = fixture('duplicate-late', true);
    const client = finder();
    const tree = await client.getProcessTree();
    const birth = stamp - 100, restart = stamp - 5;
    const starts = new Map([[pid, birth * 1000], [daemon, restart * 1000]]);
    const discover = client.findDaemonConnection.bind(client);
    client.findDaemonConnection = (tree, pid, modes, file, now) => discover(tree, pid, modes, file, now, starts);
    rollout(main);
    rollout(side);
    connect(1, birth + 1);
    request(2, 'thread/start', main, 5, birth + 1, '2147483647');
    request(3, 'thread/resume', main, 2, restart + 1);
    assert.equal((await client.check(true))?.sessionId, main);
    assert.equal(client.getDiagnostics().evidence, 'reconnect');
    const link = client.daemonLink;
    assert.equal(link.connectionId, 2);
    assert.equal(link.ledger.connections.get(2).owner.pid, pid);
    const snapshot = () => readSharedSnapshot(link.ledger.sharedName, 60_000, raw => raw);
    const stale = snapshot();
    assert.equal(new Map(stale.ledger.connections).get(2).owner.pid, pid);
    // The second resume appears on a later poll, before either client
    // starts another task. A previously published owner cannot decide it.
    request(4, 'thread/resume', main, 3, restart + 2);
    request(5, 'thread/start', side, 2, restart + 3);
    client.lastFullResolveAt = Date.now();
    assert.equal(await client.check(), null, 'a late competing resume invalidates the owner before the full check');
    assert.deepEqual(changes, [main, null], 'the ambiguous /new must not reach the renderer');
    assert.equal(client.getDiagnostics().reliability, 'pending');
    assert.equal(link.ledger.connections.get(2).owner, undefined, 'do not republish the disputed owner');
    assert.equal(new Map(snapshot().ledger.connections).get(2).owner, undefined,
      'withdraw the shared pairing without waiting for a successful bind or the next 30s publication');
    writeSharedSnapshot(link.ledger.sharedName, stale);
    link.ledger.sharedReadAt = -Infinity;
    assert.equal(await finder().findDaemonConnection(tree, pid, new Set(), db, Date.now(), starts), 'unpaired',
      'merging an older peer must not reintroduce the disputed owner');
  }

  {
    const { db, request, connect, finder, rollout } = fixture('long-reconnect', true);
    const client = finder();
    const tree = await client.getProcessTree();
    const birth = stamp - 100, restart = stamp - 5;
    const starts = new Map([[pid, birth * 1000], [daemon, restart * 1000]]);
    const lookup = () => client.findDaemonConnection(tree, pid, new Set(), db, Date.now(), starts);
    rollout(main);
    connect(1, birth + 1);
    request(2, 'thread/start', main, 5, birth + 1, '2147483647');
    executeSql(db, `WITH RECURSIVE n(i) AS (VALUES(3) UNION ALL SELECT i+1 FROM n WHERE i<10001)
      INSERT INTO logs SELECT i, ${birth + 5}, i, 'INFO', 'codex_core',
        'app_server.request{rpc.method="thread/read" rpc.request_id=' || i || ' app_server.connection_id=2 app_server.client_name="codex-tui"}: handled',
        printf('019fffff-0000-7000-8000-%012d', 100+(i%24)), 'pid:2147483601:noise' FROM n;`);
    request(10002, 'thread/resume', main, 2, restart + 1);
    assert.equal(await lookup(), 'catching-up', 'do not authorize a unique match from a partial historical prefix');
    assert.equal((await lookup()).connectionId, 2, 'continue after the first 10,000 historical rows');
    const before = getProbeDiagnostics().sqlite.count;
    assert.equal((await lookup()).connectionId, 2);
    assert.equal(getProbeDiagnostics().sqlite.count, before, 'completed history is reused');
  }

  {
    const { db, request, finder, rollout } = fixture('corrected-method');
    const a = rollout(main), b = rollout(side);
    request(1, 'thread/start', main);
    request(2, 'thread/read', side);
    const client = finder();
    assert.equal((await client.check(true))?.path, a);
    executeSql(db, "UPDATE logs SET feedback_log_body=replace(feedback_log_body, 'thread/read', 'thread/resume') WHERE id=2;");
    assert.equal((await client.check(true))?.path, b,
      'same id, timestamp and thread with a corrected request method invalidates local and shared selection');
  }

  {
    const { db, finder, rollout } = fixture('legacy-candidates');
    rollout(main);
    const file = rollout(side);
    const row = (id, ts, nanos, thread) =>
      `INSERT INTO logs VALUES (${id}, ${ts}, ${nanos}, 'INFO', 'codex_core::session', 'log', '${thread}', 'pid:${pid}:fixture');`;
    executeSql(db, row(1, stamp - 1, 900000000, main) + row(2, stamp, 100000000, main) +
      row(3, stamp, 800000000, side));
    assert.equal((await finder().check(true))?.path, file, 'compare seconds and nanoseconds from the same row');
    for (let i = 0; i < 8; i++) {
      const id = child.slice(0, -2) + (10 + i);
      const source = { subagent: { thread_spawn: { parent_thread_id: side, depth: 1 } } };
      fs.writeFileSync(rollout(id), JSON.stringify({ type: 'session_meta', payload: { id, cwd: root, source } }) + '\n');
      executeSql(db, row(4 + i, stamp + 1, i, id));
    }
    assert.equal((await finder().check(true))?.path, file, 'an entire page of newer child rows cannot hide a root');
    const busy = finder();
    const tree = await busy.getProcessTree();
    tree.processIds = [...Array.from({ length: 32 }, (_, i) => String(1000000000 + i)), pid];
    assert.equal((await busy.check(true))?.path, file, 'background jobs cannot crowd the owner out of the process query');
  }

  {
    const { db, request, connect, finder, rollout } = fixture('reused-pid', true);
    const client = finder();
    const tree = await client.getProcessTree();
    const starts = new Map([[pid, (stamp - 100) * 1000], [daemon, (stamp - 500) * 1000]]);
    const lookup = () => client.findDaemonConnection(tree, pid, new Set(), db, Date.now(), starts);
    rollout(main);
    rollout(side);
    connect(1, stamp - 99);
    request(2, 'thread/start', main, 5, stamp - 99);
    const first = await lookup();
    assert.equal(first.ledger.connections.get(5).owner.startMs, starts.get(pid));
    request(3, 'thread/start', side, 6, stamp - 4);
    starts.delete(pid);
    assert.equal(await lookup(), 'unpaired', 'an old owner and connect line cannot prove a PID with unknown birth');
    starts.set(pid, (stamp - 5) * 1000);
    assert.equal((await lookup()).connectionId, 6, 'the next process generation selects its own connection');
  }

  {
    const { home, request, connect, finder, rollout, changes } = fixture('idle-lock', true);
    const locks = path.join(home, 'thread-writer-locks');
    const writer = path.join(locks, main + '.lock');
    fs.mkdirSync(locks);
    fs.writeFileSync(path.join(locks, '.coordination.lock'), '');
    fs.writeFileSync(writer, '');
    connect(1, stamp);
    request(2, 'thread/resume', main);
    const file = rollout(main);
    const owner = finder();
    assert.equal((await owner.check(true))?.path, file);
    owner.setDeepIdle(true);
    assert.equal((await owner.check())?.path, file);
    fs.unlinkSync(writer);
    assert.equal(await owner.check(), null, 'native unload takes effect before the idle backoff expires');
    assert.match(owner.getDiagnostics().waitingReason, /loaded session/);
    owner.lastFullResolveAt = 0;
    assert.equal(await owner.check(), null, 'a full idle check must not resurrect the unloaded session');
    assert.deepEqual(changes, [main, null]);
    fs.writeFileSync(writer, '');
    assert.equal((await owner.check())?.path, file, 'a loaded root can be selected again without new log rows');
    assert.equal(owner.getDiagnostics().waitingReason, undefined);
  }

  {
    const { home, request, finder, rollout } = fixture('state');
    const state = path.join(home, 'state_6.sqlite');
    const oldPath = rollout(main);
    executeSql(state, `CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT);
      INSERT INTO threads VALUES (${quote(main)}, ${quote(oldPath)});`);
    executeSql(path.join(home, 'state_5.sqlite'), `CREATE TABLE thread_spawn_edges(child_thread_id TEXT);
      INSERT INTO thread_spawn_edges VALUES (${quote(child)});`);
    const before = getSqliteDiagnostics().access.failures;
    const warm = finder();
    request(1, 'thread/start', main);
    assert.equal((await warm.check(true))?.path, oldPath);
    assert.equal(warm.threadFactsCache.get(main).rank, 2, 'a path does not require the thread_source column');
    const queries = getProbeDiagnostics().sqlite.count;
    await warm.annotateCandidates([{ threadId: side, lastTs: Date.now() }]);
    assert.equal(getProbeDiagnostics().sqlite.count - queries, 2, 'the next lookup uses one query per unchanged database');
    const moved = rollout(main, '01');
    executeSql(state, `UPDATE threads SET rollout_path=${quote(moved)};`);
    request(2, 'thread/start', child);
    assert.equal((await warm.check(true))?.sessionId, main);
    assert.equal(warm.threadFactsCache.get(child).isSubagent, true, 'an edge-only schema still protects the parent');
    warm.setDeepIdle(true);
    warm.lastFullResolveAt = 0;
    assert.equal((await warm.check())?.path, moved, 'looking up a child cannot renew the parent state revision');
    assert.equal(getSqliteDiagnostics().access.failures, before, 'missing optional state fields are not failed reads');
  }

  {
    const { db, request, finder, changes, rollout } = fixture('watermark');
    rollout(main);
    const file = rollout(side);
    request(1, 'thread/start', main);
    executeSql(db, `WITH RECURSIVE n(i) AS (VALUES(2) UNION ALL SELECT i+1 FROM n WHERE i<40000)
      INSERT INTO logs SELECT i, ${stamp}, i, 'INFO', 'codex_core',
        'app_server.request{rpc.method="thread/read" rpc.request_id=' || i || ' app_server.connection_id=0 app_server.client_name="codex-tui"}: handled',
        printf('019fffff-0000-7000-8000-%012d', 100+(i%50)), 'pid:${pid}:fixture' FROM n;`);
    request(40001, 'thread/resume', side);
    const cold = finder();
    assert.equal(await cold.check(true), null, 'a 40,000-row prefix must not publish a stale selection');
    assert.equal(cold.getDiagnostics().reliability, 'pending');
    assert.match(cold.getDiagnostics().waitingReason, /catching up/i);
    assert.deepEqual(changes, []);
    assert.equal((await cold.check())?.path, file, 'the next poll resumes before the usual backoff expires');
    assert.deepEqual(changes, [side]);
    assert.equal(cold.getDiagnostics().daemonLogRowId, 40001);
    request(40002, 'thread/resume', main);
    executeSql(db, `INSERT INTO logs SELECT id+40001, ts, ts_nanos, level, target, feedback_log_body, thread_id,
      process_uuid FROM logs WHERE id BETWEEN 2 AND 40000;`);
    request(80002, 'thread/resume', side);
    assert.equal((await cold.check())?.path, file, 'a warm binding holds its last verified selection');
    assert.equal(cold.getDiagnostics().daemonLogRowId, 40001, 'a partial page cannot advance the published cursor');
    assert.equal(cold.getDiagnostics().reliability, 'pending');
    assert.equal((await cold.check())?.path, file);
    assert.equal(cold.getDiagnostics().daemonLogRowId, 80002);
    assert.deepEqual(changes, [side], 'no transient switch while the cursor is catching up');
  }
} finally {
  await releaseIdleSqliteWorker();
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  fs.rmSync(root, { recursive: true, force: true });
}
console.log('test-session-ownership-regressions: PASS');
