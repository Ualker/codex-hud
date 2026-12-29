import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SessionFinder } from '../../dist/collectors/session-finder.js';
import { verifiedSelection } from '../../dist/observer/session-state.js';
import { readSqliteRevision, releaseIdleSqliteWorker, getSqliteWorkerResources } from '../../dist/collectors/sqlite.js';
import { DatabaseLedger } from '../../dist/collectors/database-ledger.js';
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
// Synthetic whole-second requests must not predate a fractional /proc birth.
const stamp = Math.ceil(Date.now() / 1000);
const quote = s => "'" + s.replaceAll("'", "''") + "'";
const schema = `CREATE TABLE logs(id INTEGER PRIMARY KEY, ts INTEGER, ts_nanos INTEGER,
    level TEXT, target TEXT, feedback_log_body TEXT, thread_id TEXT, process_uuid TEXT);
    CREATE INDEX idx_logs_ts ON logs(ts);
    CREATE INDEX idx_logs_process_uuid_threadless_ts ON logs(process_uuid, ts) WHERE thread_id IS NULL;`;

function fixture(name, managed = false) {
  // Keep each CODEX_HOME separate from the Linux HUD cache in XDG_STATE_HOME.
  const home = path.join(root, `codex-${name}`);
  fs.mkdirSync(home);
  process.env.CODEX_HOME = home;
  const db = path.join(home, 'logs_2.sqlite');
  executeSql(db, schema);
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

  for (const managed of [false, true]) {
    const { db, request, connect, finder, rollout } = fixture('unreadable-' + managed, managed);
    if (managed) connect(1, stamp);
    rollout(main);
    rollout(side);
    request(2, 'thread/start', main);
    const owner = finder();
    assert.equal((await owner.check(true))?.sessionId, main);
    const proved = owner.getDiagnostics();
    assert.equal(verifiedSelection(proved), true);

    // Make queries fail on the same database inode after a real switch.
    // This exercises the lock/error path without a timing-sensitive timeout.
    request(3, 'thread/resume', side);
    executeSql(db, 'ALTER TABLE logs RENAME TO unavailable;');
    for (const force of [false, true, false]) {
      assert.equal((await owner.check(force))?.sessionId, main, 'retain the last selection for recovery');
      const pending = owner.getDiagnostics();
      assert.equal(pending.reliability, 'pending');
      assert.equal(verifiedSelection(pending), false, 'old details must stay hidden on query failure');
      assert.equal(pending.lastCheckAt, proved.lastCheckAt);
    }
    executeSql(db, 'ALTER TABLE unavailable RENAME TO logs;');
    assert.equal((await owner.check())?.sessionId, side);
    assert.equal(verifiedSelection(owner.getDiagnostics()), true);
    for (const method of ['getPanePid', 'getProcessTree']) {
      const probe = owner[method];
      owner[method] = async () => null;
      await owner.check(true);
      assert.equal(verifiedSelection(owner.getDiagnostics()), false, 'missing ' + method + ' cannot renew ownership');
      owner[method] = probe;
      await owner.check();
      assert.equal(verifiedSelection(owner.getDiagnostics()), true);
    }
  }

  {
    const { home, db, request, connect, finder, rollout } = fixture('missing-logs', true);
    const previous = process.env.TMUX;
    process.env.TMUX = path.join(root, 'socket') + ',9213,0';
    const snapshots = path.join(home, 'shell_snapshots');
    fs.mkdirSync(snapshots);
    fs.writeFileSync(path.join(snapshots, side + '.' + BigInt(Date.now()) * 1_000_000n + '.sh'),
      "export TMUX='" + process.env.TMUX + "'\nexport TMUX_PANE='%3'\n");
    rollout(main);
    rollout(side);
    connect(1, stamp);
    request(2, 'thread/start', main);
    const warm = finder();
    assert.equal((await warm.check(true))?.sessionId, main);
    const birth = warm.getDiagnostics().tuiStartedAt;
    await releaseIdleSqliteWorker();
    fs.renameSync(db, db + '.away');
    for (let i = 0; i < 2; i++) {
      assert.equal(await warm.check(true), null, 'a known connection cannot use a sibling snapshot without logs');
      assert.equal(verifiedSelection(warm.getDiagnostics()), false);
    }
    assert.equal((await finder().check(true))?.sessionId, side, 'an unrelated daemon cannot veto legacy pane snapshots');
    const dir = path.join(home, 'log', 'tui');
    fs.mkdirSync(dir, { recursive: true });
    const writer = fs.openSync(path.join(dir, main + '.1.log'), 'w');
    try {
      fs.writeSync(writer, new Date(birth + 1000).toISOString() +
        ' DEBUG connected app-server platform has_platform_family=true has_platform_os=true\n');
      const cold = finder();
      assert.equal(await cold.check(true), null, 'a process-owned connect log also rules out snapshots on cold start');
      assert.equal(verifiedSelection(cold.getDiagnostics()), false);
      fs.renameSync(db + '.away', db);
      for (const owner of [cold, warm]) assert.equal((await owner.check(true))?.sessionId, main);
    } finally {
      fs.closeSync(writer);
      if (previous === undefined) delete process.env.TMUX;
      else process.env.TMUX = previous;
    }
  }

  for (const managed of [false, true]) {
    const { home, request, connect, finder, rollout, changes } = fixture('rapid-resume-' + managed, managed);
    const state = path.join(home, 'state_5.sqlite');
    const first = rollout(main);
    const moved = rollout(main, '02');
    const peer = rollout(side, '01');
    executeSql(state, `CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT);
      CREATE TABLE thread_spawn_edges(child_thread_id TEXT);
      INSERT INTO threads VALUES (${quote(main)}, ${quote(first)}), (${quote(side)}, ${quote(peer)});`);
    if (managed) connect(1, stamp);
    request(2, 'thread/start', main);
    const owner = finder();
    assert.equal((await owner.check(true))?.path, first);
    request(3, 'thread/resume', side);
    assert.equal((await owner.check())?.path, peer);
    executeSql(state, `UPDATE threads SET rollout_path=${quote(moved)} WHERE id=${quote(main)};`);
    request(4, 'thread/resume', main);
    assert.equal((await owner.check(true))?.path, moved, 'the first check must validate the returning target');
    request(5, 'thread/resume', side);
    assert.equal((await owner.check())?.path, peer);
    executeSql(state, `INSERT INTO thread_spawn_edges VALUES (${quote(main)});`);
    request(6, 'thread/resume', main);
    assert.equal((await owner.check())?.path, peer, 'an inactive thread may since have gained a child edge');

    for (let i = 0; i < 4; i++) await owner.check(true);
    owner.setIdleFor(600_000);
    assert.equal(owner.discovery.intervalMs, 60_000);
    const before = changes.length;
    if (!managed) executeSql(state, `DELETE FROM threads WHERE id=${quote(side)};`);
    fs.unlinkSync(peer);
    assert.equal(await owner.check(), null, 'a missed unlink cannot leave an absent file verified for a minute');
    assert.equal(verifiedSelection(owner.getDiagnostics()), false);
    assert.equal(await owner.check(true), null, 'a removed file cannot become a log-only first-turn prompt');
    assert.deepEqual(changes.slice(before), [null], 'only withdraw the published session once');
    rollout(side, '01');
    assert.equal(await owner.noteRolloutAppeared(peer), true);
    assert.equal(owner.getCurrentSession()?.path, peer);
    assert.deepEqual(changes.slice(before), [null, side]);
  }

  // A verified empty thread has a real owner but no JSONL. Replaying 30
  // two-second polls must keep SQL asleep and still consume new evidence.
  for (const managed of [false, true]) {
    const { home, request, connect, finder, rollout } = fixture('empty-idle-' + managed, managed);
    const state = path.join(home, 'state_5.sqlite');
    executeSql(state, 'CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT); CREATE TABLE thread_spawn_edges(child_thread_id TEXT);');
    if (managed) connect(1, stamp);
    request(2, 'thread/start', main);
    const owner = finder();
    const probe = owner.getProcessTree;
    let scans = 0;
    owner.getProcessTree = async () => { scans++; return probe(); };
    for (let i = 0; i < 4; i++) assert.equal((await owner.check(true))?.path, 'codex-log://' + main);
    assert.equal(owner.getDiagnostics().reliability, 'verified');
    assert.equal(owner.getDiagnostics().awaitingFirstTurn, true);
    owner.setIdleFor(600_000);
    await releaseIdleSqliteWorker();
    const sql = getSqliteDiagnostics().access.attempts;
    const realNow = Date.now;
    const start = realNow();
    scans = 0;
    try {
      for (let tick = 1; tick <= 30; tick++) {
        Date.now = () => start + tick * 2000;
        assert.equal((await owner.check())?.sessionId, main);
        assert.equal(owner.getDiagnostics().lastCheckAt, Date.now());
      }
      const queries = getSqliteDiagnostics().access.attempts - sql;
      console.log('waiting for first turn', { managed, polls: 30, scans, queries });
      assert.equal(scans, 1, 'keep a one-minute process check on a verified idle start');
      assert.equal(queries, 0, 'a missing file alone must not wake SQLite');
      assert.equal(getSqliteWorkerResources().active, false);
      // Pick up the first file when the watcher is absent. The state row
      // can also point outside the calendar window used by rollout discovery.
      const file = rollout(main);
      if (managed) {
        const indexed = path.join(home, path.basename(file));
        fs.renameSync(file, indexed);
        executeSql(state, 'INSERT INTO threads VALUES (' + quote(main) + ',' + quote(indexed) + ');');
        assert.equal((await owner.check())?.path, indexed, 'a new state row bypasses the missing-file TTL');
      } else {
        Date.now = () => start + 66_000;
        assert.equal((await owner.check())?.path, file, 'a missed add event cannot cost a full minute');
      }
      assert.equal(owner.getDiagnostics().awaitingFirstTurn, false);
    } finally { Date.now = realNow; }
    await releaseIdleSqliteWorker();
  }

  // A committed child edge invalidates a verified empty selection on
  // the next incremental check, including a newly created state database.
  {
    const { home, request, finder } = fixture('empty-child');
    request(1, 'thread/start', main);
    const owner = finder();
    assert.equal((await owner.check(true))?.sessionId, main);
    owner.setIdleFor(600_000);
    assert.equal(owner.discovery.quiet, true);
    executeSql(path.join(home, 'state_5.sqlite'), `CREATE TABLE thread_spawn_edges(child_thread_id TEXT);
      INSERT INTO thread_spawn_edges VALUES (${quote(main)});`);
    assert.equal(await owner.check(), null);
    assert.equal(owner.discovery.quiet, false);
    assert.equal(owner.getDiagnostics().error, null);
  }

  // Other panes commit to the same state DB. The first turn must bypass
  // any negative cache even if no watcher or index row announces the file.
  {
    const { home, request, connect, finder, rollout } = fixture('empty-burst', true);
    const state = path.join(home, 'state_5.sqlite');
    executeSql(state, 'CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT);');
    connect(1, stamp);
    request(2, 'thread/start', main);
    const owner = finder();
    for (let i = 0; i < 4; i++) assert.equal((await owner.check(true))?.sessionId, main);
    owner.setIdleFor(600_000);
    const realNow = Date.now;
    const start = realNow();
    const sql = getSqliteDiagnostics().access.attempts;
    try {
      for (let tick = 1; tick <= 8; tick++) {
        Date.now = () => start + tick * 2000;
        executeSql(state, `INSERT INTO threads VALUES ('peer-${tick}', '');`);
        assert.equal((await owner.check())?.sessionId, main);
      }
      assert.ok(getSqliteDiagnostics().access.attempts - sql <= 6, 'coalesce repeated unrelated state writes');
      const file = rollout(main);
      request(3, 'turn/start', main);
      assert.equal((await owner.check())?.path, file);
      assert.equal(owner.getDiagnostics().awaitingFirstTurn, false);
      assert.equal(owner.discovery.quiet, false);
    } finally { Date.now = realNow; }
    await releaseIdleSqliteWorker();
  }

  // Codex 0.180 persists /side in paginated histories. The connection and
  // the fork's parent stay loaded even when the side writer disappears.
  for (const managed of [false, true]) {
    for (const evidence of ['index', 'header']) {
      const { home, request, connect, finder, rollout, changes } = fixture('attached-' + managed + evidence, managed);
      const state = path.join(home, 'state_5.sqlite');
      const locks = path.join(home, 'thread-writer-locks');
      fs.mkdirSync(locks);
      for (const id of ['.coordination', main, side, child]) fs.writeFileSync(path.join(locks, id + '.lock'), '');
      if (managed) connect(1, stamp);
      const original = rollout(main);
      request(2, 'thread/resume', main);
      const warm = finder();
      assert.equal((await warm.check(true))?.path, original);
      const fork = rollout(child, '01');
      const writeFork = (file, id, from, source) => {
        const payload = { id, cwd: root, source: 'vscode', forked_from_id: from, thread_source: source };
        if (source === 'tui_side_chat') payload.attached_thread = true;
        fs.writeFileSync(file, JSON.stringify({ type: 'session_meta', payload }) + '\n');
      };
      writeFork(fork, child, main, 'user');
      request(3, 'thread/fork', child);
      assert.equal((await warm.check())?.path, fork, 'an ordinary /fork really changes the current thread');
      const attached = rollout(side, '02');
      if (evidence === 'header') writeFork(attached, side, child, 'tui_side_chat');
      else executeSql(state, `CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, thread_source TEXT,
        attached_thread_parent_id TEXT, archived INTEGER);
        INSERT INTO threads VALUES ('${side}',${quote(attached)},'tui_side_chat','${child}',0);`);
      request(4, 'thread/fork', side);
      request(5, 'turn/start', side);
      assert.equal((await warm.check())?.path, fork, 'an attached chat cannot replace its parent');
      assert.equal((await finder().check(true))?.path, fork, 'cold selection skips the persisted side turn');
      request(6, 'thread/archive', side);
      fs.unlinkSync(path.join(locks, side + '.lock'));
      const archived = path.join(home, 'archived_sessions', path.basename(attached));
      fs.mkdirSync(path.dirname(archived));
      fs.renameSync(attached, archived);
      if (evidence === 'index') executeSql(state, `UPDATE threads SET rollout_path=${quote(archived)}, archived=1;`);
      for (const instance of [warm, finder()]) {
        assert.equal((await instance.check(true))?.sessionId, child, 'archive returns to the fork, not its ancestor');
        assert.equal(verifiedSelection(instance.getDiagnostics()), true);
      }
      assert.ok(!changes.includes(side), 'no transient publication of a side chat');
      request(7, 'thread/resume', main);
      assert.equal((await warm.check(true))?.path, original, 'explicit resume still supersedes the fork');
    }
  }

  {
    // A quiet root can sit behind a long run of archived /side requests.
    // One unrelated commit must not trigger one SQLite round trip per chat.
    const { home, finder } = fixture('side-burst');
    const state = path.join(home, 'state_5.sqlite');
    const chats = Array.from({ length: 64 }, (_, i) =>
      '019fffff-0000-7000-8000-' + String(100 + i).padStart(12, '0'));
    executeSql(state, `CREATE TABLE threads(id TEXT PRIMARY KEY, thread_source TEXT);
      INSERT INTO threads VALUES ('${main}', 'user'), ${chats.map(id => "('" + id + "', 'tui_side_chat')").join(', ')};`);
    const events = [main, ...chats].map((threadId, i) => ({ threadId, atMs: stamp * 1000 + i, method: 'thread/fork' }));
    const client = finder();
    for (const phase of ['cold', 'unchanged', 'unrelated write']) {
      if (phase === 'unrelated write') executeSql(state, `INSERT INTO threads VALUES ('${child}', 'user');`);
      const start = getProbeDiagnostics().sqlite?.count ?? 0;
      assert.equal((await client.selectConnectionEvent(events))?.threadId, main);
      const reads = getProbeDiagnostics().sqlite.count - start;
      assert.ok(reads <= (phase === 'unchanged' ? 0 : 5), phase + ': ' + reads + ' queries for 64 side chats');
    }
    const fresh = { threadId: null, method: 'thread/start', atMs: events[0].atMs + 1 };
    assert.equal(await client.selectConnectionEvent([events[0], fresh, ...events.slice(1)]), fresh,
      'batched lookups cannot cross a new empty prompt');
    const resumed = { threadId: child, method: 'thread/resume', atMs: fresh.atMs };
    assert.equal(await client.selectConnectionEvent([events[0], resumed, ...events.slice(1)]), resumed);
  }

  {
    const { request, finder, rollout, changes } = fixture('persisted-side-only');
    const attached = rollout(side);
    fs.writeFileSync(attached, JSON.stringify({ type: 'session_meta', payload: {
      id: side, cwd: root, source: 'vscode', thread_source: 'tui_side_chat', forked_from_id: main,
    } }) + '\n');
    rollout(main);
    request(1, 'thread/fork', side);
    request(2, 'turn/start', side);
    assert.equal(await finder().check(true), null, 'a side chat cannot prove ownership of its pruned parent');
    assert.ok(!changes.includes(side) && !changes.includes(main));
  }

  {
    const { request, finder, rollout } = fixture('side-only');
    request(1, 'thread/fork', side);
    request(2, 'turn/start', side);
    const cold = finder();
    assert.equal(await cold.check(true), null, 'a pruned parent must not expose /side via process fallback');
    assert.equal(cold.getDiagnostics().error, null);
    const file = rollout(side);
    assert.equal(await cold.noteRolloutAppeared(file), true);
    assert.equal(cold.getCurrentSession()?.path, file, 'an ordinary fork becomes selectable when its rollout appears');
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
    assert.deepEqual(client.getDiagnostics().history.map(({ from, to, reason }) => [from, to, reason]), [
      ['unbound', main.slice(-8), 'connect-line'],
      ['session-ready', 'unbound', 'Waiting for confirmed connection ownership'],
      ['unbound', 'session-ready', 'startup-timing'],
    ]);
  }

  // Feed OS birth observations explicitly to exercise the same generations
  // on /proc and ps. Ledger reads, rollout discovery and selection are real.
  for (const kind of ['local', 'shared', 'same-pid', 'at-birth']) {
    const { db, request, connect, finder, rollout } = fixture('same-second-' + kind, true);
    const client = finder();
    const t = stamp - 5, restart = t * 1000 + 900, birth = (t - 10) * 1000;
    const starts = new Map([[pid, birth], [daemon, restart]]);
    const discover = client.findDaemonConnection.bind(client);
    client.findDaemonConnection = (tree, pid, modes, file, now) => discover(tree, pid, modes, file, now, starts);
    rollout(main);
    rollout(side);
    connect(1, t);
    request(2, 'thread/start', main, 5, t, kind === 'same-pid' ? daemon : '2147483647');
    request(3, 'thread/resume', side, 2, t + 1);
    request(4, 'thread/resume', main, 3, t + 2);
    executeSql(db, `UPDATE logs SET process_uuid=replace(process_uuid, ':fixture', ':old') WHERE id=2;
      UPDATE logs SET ts_nanos=CASE id WHEN 1 THEN 800000000 WHEN 2 THEN 820000000
        WHEN 3 THEN 100000000 ELSE 200000000 END;`);
    if (kind === 'at-birth') {
      connect(5, t);
      executeSql(db, 'UPDATE logs SET ts_nanos=900000000 WHERE id=5;');
    }
    if (kind === 'shared') {
      // A peer running an older HUD already treated the old connect line as
      // proof for #2. Neither the line nor its cached owner can survive.
      const dbIdentity = readSqliteRevision(db).identity;
      const { sharedName } = new DatabaseLedger(daemon, db, dbIdentity, 'daemon', restart);
      const firstMs = t * 1000 + 1100;
      writeSharedSnapshot(sharedName, { dbPath: db, dbIdentity, ledger: {
        processUuid: `pid:${daemon}:fixture`, confirmedOwners: true, lastRowId: 4,
        connectedAtMs: [[pid, t * 1000 + 800]],
        connections: [[2, { firstMs, lastMs: firstMs, client: 'codex-tui', owner: { pid, startMs: birth },
          events: [{ method: 'thread/resume', threadId: side, atMs: firstMs }] }]],
      } });
    }
    const atBirth = kind === 'at-birth';
    assert.equal((await client.check(true))?.sessionId, atBirth ? side : main, kind);
    assert.equal(client.getDiagnostics().evidence, atBirth ? 'connect-line' : 'reconnect', kind);
    assert.equal(client.daemonLink.ledger.connectedAtMs.get(pid), atBirth ? restart : undefined);
    assert.equal(client.daemonLink.ledger.connections.get(2).owner?.pid, atBirth ? pid : undefined);
  }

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
    client.discovery.lastAt = Date.now();
    assert.equal(await client.check(), null, 'a late competing resume invalidates the owner before the full check');
    assert.deepEqual(changes, [main, null], 'the ambiguous /new must not reach the renderer');
    assert.equal(client.getDiagnostics().reliability, 'pending');
    assert.equal(client.getDiagnostics().history[0].reason, 'Multiple connections match this pane');
    assert.equal(link.ledger.connections.get(2).owner, undefined, 'do not republish the disputed owner');
    assert.equal(new Map(snapshot().ledger.connections).get(2).owner, undefined,
      'withdraw the shared pairing without waiting for a successful bind or the next 30s publication');
    writeSharedSnapshot(link.ledger.sharedName, stale);
    link.ledger.sharedReadAt = -Infinity;
    assert.equal(await finder().findDaemonConnection(tree, pid, new Set(), db, Date.now(), starts), 'unpaired',
      'merging an older peer must not reintroduce the disputed owner');
  }

  for (const copies of [0, 5]) {
    const { home, db, request, connect, finder, rollout } = fixture('long-reconnect-' + copies, true);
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
    if (copies) {
      // Newer, valid schema copies carry only initialize for this daemon.
      // They exceed the normal ledger cache before we revisit the writer.
      for (let i = 0; i < copies; i++) {
        const copy = path.join(home, 'logs_' + (3 + i) + '.sqlite');
        executeSql(copy, schema + `INSERT INTO logs VALUES (1, ${restart + 1}, 1, 'INFO',
          'codex_app_server::outgoing_message',
          'app_server.request{rpc.method="initialize" rpc.request_id=1 app_server.connection_id=2 app_server.client_name="codex-tui"}',
          NULL, 'pid:${daemon}:fixture');`);
        fs.utimesSync(copy, new Date(), new Date(Date.now() + 5000));
      }
      const discover = client.findDaemonConnection.bind(client);
      client.findDaemonConnection = (tree, pid, modes, file, now) => discover(tree, pid, modes, file, now, starts);
      assert.equal(await client.check(true), null);
      assert.match(client.getDiagnostics().waitingReason, /catching up/i);
      assert.equal((await client.check())?.sessionId, main, 'schema churn must not restart a pending scan');
      assert.equal(client.getDiagnostics().evidence, 'reconnect');
      // Retire this group of fixture homes before the worker reaches its
      // descriptor budget and intentionally disables revision caching.
      await releaseIdleSqliteWorker();
      continue;
    }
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

  for (const kind of ['conflict', 'conflict-cross-schema', 'unconfirmed', 'known']) {
    const { home, db, request, connect, finder, rollout, changes } = fixture('in-process-birth-' + kind, true);
    // The synthetic PID has no /proc entry or ps observation on either OS.
    const tui = kind === 'known' ? pid : '2147483646';
    const client = finder();
    client.targetStartTime = new Date((stamp - 200) * 1000);
    const tree = await client.getProcessTree();
    tree.tuiPids = tree.codexPids = tree.processIds = [tui];
    client.getPanePid = async () => tui;
    rollout(main);
    rollout(side);
    request(1, 'thread/start', main, 0, stamp - 100, tui);
    connect(2, kind === 'unconfirmed' ? stamp - 100 : stamp + 1);
    executeSql(db, `UPDATE logs SET process_uuid='pid:${tui}:${kind === 'unconfirmed' ? 'fixture' : 'new'}' WHERE id=2;`);
    if (kind !== 'unconfirmed') request(3, 'thread/start', side, 2, stamp + 1);
    if (kind === 'conflict-cross-schema') {
      const other = path.join(home, 'logs_3.sqlite');
      fs.copyFileSync(db, other);
      executeSql(other, 'DELETE FROM logs WHERE id=1;');
      executeSql(db, 'DELETE FROM logs WHERE id<>1;');
    }
    const session = await client.check(true);
    if (kind.startsWith('conflict')) {
      assert.equal(session, null, 'a retired in-process server cannot override a different TUI incarnation');
      assert.equal(client.getDiagnostics().reliability, 'pending');
      assert.match(client.getDiagnostics().waitingReason, /TUI start time/);
      assert.deepEqual(changes, [], 'do not publish the old session even provisionally');
    } else if (kind === 'unconfirmed') {
      assert.equal(session?.sessionId, main, 'keep a sole uncontradicted in-process candidate');
      assert.equal(client.getDiagnostics().reliability, 'inferred');
      assert.equal(client.getDiagnostics().evidence, 'unverified-start');
    } else {
      assert.equal(session?.sessionId, side);
      assert.equal(client.getDiagnostics().evidence, 'connect-line');
      assert.equal(client.getDiagnostics().reliability, 'verified');
    }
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
    owner.setIdleFor(600_000);
    assert.equal((await owner.check())?.path, file);
    fs.unlinkSync(writer);
    assert.equal(await owner.check(), null, 'native unload takes effect before the idle backoff expires');
    assert.match(owner.getDiagnostics().waitingReason, /loaded session/);
    owner.discovery.lastAt = 0;
    assert.equal(await owner.check(), null, 'a full idle check must not resurrect the unloaded session');
    assert.deepEqual(changes, [main, null]);
    fs.writeFileSync(writer, '');
    assert.equal((await owner.check())?.path, file, 'a loaded root can be selected again without new log rows');
    assert.equal(owner.getDiagnostics().waitingReason, undefined);
  }

  {
    const { request, finder, rollout } = fixture('binding-history');
    rollout(main);
    rollout(side);
    const client = finder();
    assert.deepEqual(client.getDiagnostics().history, []);
    const start = Date.now();
    for (let i = 1; i <= 6; i++) {
      const thread = i % 2 ? main : side;
      request(i, 'thread/resume', thread);
      assert.equal((await client.check())?.sessionId, thread);
      const { history } = client.getDiagnostics();
      assert.equal(history.length, Math.min(i, 4));
      assert.equal(history[0].from, i === 1 ? 'unbound' : (i % 2 ? side : main).slice(-8));
      assert.equal(history[0].to, thread.slice(-8));
      assert.equal(history[0].reason, 'in-process-connection');
      assert.ok(history[0].at >= start && history[0].at <= Date.now());
      await client.check(true);
      assert.deepEqual(client.getDiagnostics().history, history, 'stable probes do not duplicate transitions');
      assert.ok(!JSON.stringify(history).includes(thread));
    }
    request(7, 'thread/start', null);
    assert.equal(await client.check(), null);
    assert.equal(client.getDiagnostics().history[0].to, 'session-ready');
    assert.equal(client.getDiagnostics().history[1].to, side.slice(-8));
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
    await warm.threadFactsCache.annotate(warm.currentThreadId, [{ threadId: side, lastTs: Date.now() }]);
    assert.equal(getProbeDiagnostics().sqlite.count - queries, 2, 'the next lookup uses one query per unchanged database');
    const moved = rollout(main, '01');
    executeSql(state, `UPDATE threads SET rollout_path=${quote(moved)};`);
    request(2, 'thread/start', child);
    assert.equal((await warm.check(true))?.sessionId, main);
    assert.equal(warm.threadFactsCache.get(child).auxiliary, 'subagent', 'an edge-only schema still protects the parent');
    warm.setIdleFor(600_000);
    warm.discovery.lastAt = 0;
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
