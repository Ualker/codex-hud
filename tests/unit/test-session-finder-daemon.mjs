import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  DaemonLedger,
  isInteractiveCodexCommand,
  isManagedDaemonCommand,
  mapConnectionsToClients,
  mapReconnectedClients,
  parseConnectionSpan,
  reviveLedgerSnapshot,
} from '../../dist/collectors/codex-daemon.js';
import { SessionFinder } from '../../dist/collectors/session-finder.js';
import { getCodexDataNamespace } from '../../dist/utils/codex-path.js';
import { resolveHudStateFile } from '../../dist/utils/state-dir.js';
import { executeSql } from '../helpers/sqlite.mjs';

// With features.daemon_auto_start (Codex 0.156+) every TUI is a client of one
// `codex app-server --managed-daemon`: the daemon writes the rollouts and every
// thread_id log row, the TUIs none. Shapes below are from three Linux hosts
// (2026-09-23), where panes showed no session, or another pane's.

const DAEMON = '/root/.codex/packages/app-server-daemon/releases/0.156.1-x86_64-unknown-linux-musl/bin/codex';
const NATIVE = '/root/.local/nodejs/lib/node_modules/@openai/codex/vendor/x86_64-unknown-linux-musl/bin/codex';
const WRAPPER = 'node /root/.local/nodejs/bin/codex';
const THREAD_START_BODY =
  'app_server.request{otel.kind="server" otel.name="thread/start" rpc.system="jsonrpc" ' +
  'rpc.method="thread/start" rpc.transport="unix_socket" rpc.request_id=25 ' +
  'app_server.connection_id=2 app_server.api_version="v2" app_server.client_name="codex-tui" ' +
  'app_server.client_version="0.156.1"}:app_server.thread_start.create_thread{otel.name=' +
  '"app_server.thread_start.create_thread" thread_start.dynamic_tool_count=0}:shell_snapshot' +
  '{thread_id=01a0cd66-960e-7300-85f4-a302e3c3e015}: Shell snapshot successfully created';

function span(method, connectionId, client = 'codex-tui', requestId = 7) {
  return (
    `app_server.request{otel.kind="server" otel.name="${method}" rpc.system="jsonrpc" ` +
    `rpc.method="${method}" rpc.transport="unix_socket" rpc.request_id=${requestId} ` +
    `app_server.connection_id=${connectionId} app_server.api_version="v2" ` +
    `app_server.client_name="${client}" app_server.client_version="0.156.1"}: handled`
  );
}

// ---------------------------------------------------------------- commands

assert.equal(isManagedDaemonCommand(`${DAEMON} app-server --listen unix:// --managed-daemon`), true);
assert.equal(
  isManagedDaemonCommand(`${DAEMON} app-server daemon pid-update-loop`),
  false,
  'the updater launched alongside the daemon is not the daemon'
);
assert.equal(isManagedDaemonCommand(`${NATIVE} app-server`), false, 'an editor app-server is not managed');
assert.equal(isInteractiveCodexCommand(`${NATIVE} --ask-for-approval never --sandbox danger-full-access`), true);
assert.equal(isInteractiveCodexCommand(`${WRAPPER} resume --last`), true);
assert.equal(isInteractiveCodexCommand(`${DAEMON} app-server --listen unix:// --managed-daemon`), false);
assert.equal(isInteractiveCodexCommand(`${NATIVE} exec "run tests"`), false);
assert.equal(isInteractiveCodexCommand('-zsh'), false);
for (const flags of ['--model gpt-5', '-m gpt-5 -p custom', '--cd=/tmp', '-c features.hooks=true', '--enable hooks', '--image picture.png']) {
  assert.equal(isInteractiveCodexCommand(`${NATIVE} ${flags} exec run tests`), false, flags);
}
for (const prompt of ['explain app-server startup', 'explain app-server --managed-daemon', '-- app-server --managed-daemon']) {
  assert.equal(isInteractiveCodexCommand(`${NATIVE} ${prompt}`), true, prompt);
  assert.equal(isManagedDaemonCommand(`${NATIVE} ${prompt}`), false, prompt);
}
assert.equal(isManagedDaemonCommand(`${DAEMON} -c features.test=true app-server --listen unix:// --managed-daemon`), true);


// ---------------------------------------------------------------- spans

assert.deepEqual(parseConnectionSpan(THREAD_START_BODY), {
  connectionId: 2,
  method: 'thread/start',
  client: 'codex-tui',
  requestId: '25',
});
assert.deepEqual(parseConnectionSpan(span('account/rateLimits/read', 8)), {
  connectionId: 8,
  method: 'account/rateLimits/read',
  client: 'codex-tui',
  requestId: '7',
});
for (const body of [
  '',
  'TurnDiffEvent: diff --git a/tests/reconnect.mjs b/tests/reconnect.mjs\n+' + THREAD_START_BODY,
  'app-server request: initialize connection_id=ConnectionId(15) request_id=Integer(1)',
  'session_loop{thread_id=01a0cd68-193f-70f1-a693-f34605672562}: Submission',
  'app_server.request{otel.kind="server" rpc.method="x"}: no connection id',
]) {
  assert.equal(parseConnectionSpan(body), null, body);
}

// ---------------------------------------------------------------- ledger

{
  // Codex 0.178 runs a temporary structured request on the foreground TUI's
  // connection. Both the request ID and the thread ID can arrive unquoted.
  const row = (id, method, request, threadId) => ({ id, tsMs: id * 1000, threadId,
    processUuid: 'pid:42:one', body: span(method, 7, 'codex-tui', request) });
  const root = row(1, 'thread/start', 'startup-thread-start-original', 'root');
  const helper = row(2, 'thread/start', 'temporary-structured-16467069-21df-4b82-9528-0dc22f343c59', 'helper');
  const turn = row(3, 'turn/start', '"temporary-structured-turn-another"', 'helper');
  const ledger = new DaemonLedger('42');
  const threads = book => book.connections.get(7).events.map(event => event.threadId);
  ledger.ingest([root, helper]);
  assert.deepEqual(threads(ledger), ['root'],
    'an unquoted temporary request must leave the main thread selected');
  ledger.ingest([turn, row(4, 'turn/start', 2, 'helper')]);
  assert.deepEqual(threads(ledger), ['root'], 'later helper work is still private');
  assert.equal(ledger.lastRowId, 4);
  assert.equal(ledger.connections.get(7).lastMs, 4000, 'the connection is still active');

  // The old parser discarded bare IDs. Only the temporary row is still in
  // SQLite, while the real startup survives solely in the shared snapshot.
  const stale = { processUuid: root.processUuid, lastRowId: 2, connectedAtMs: [],
    connections: [[7, { firstMs: 1000, lastMs: 2000, client: 'codex-tui',
      events: [root, helper].map(r => ({ atMs: r.tsMs, method: 'thread/start', threadId: r.threadId })) }]] };
  const cold = new DaemonLedger('42');
  cold.ingest([helper]);
  assert.equal(cold.connections.get(7).initial, undefined, 'a helper cannot anchor a reconnect');
  cold.merge(reviveLedgerSnapshot(stale));
  assert.deepEqual(threads(cold), ['root'], 'old cached helper cannot reappear on reload');
  assert.equal(cold.connections.get(7).initial.threadId, 'root');
  const peer = new DaemonLedger('42');
  peer.processUuid = root.processUuid;
  peer.merge(reviveLedgerSnapshot(stale));
  peer.merge(reviveLedgerSnapshot(JSON.parse(JSON.stringify(cold.snapshot()))));
  assert.deepEqual(threads(peer), threads(cold), 'a clean snapshot also corrects an older peer after log rotation');
  peer.ingest([row(5, 'thread/start', 3, 'new'), { ...root, id: 6, tsMs: 6000 }]);
  assert.equal(threads(peer).at(-1), 'new', 'a late bare startup request cannot reverse /new');
  peer.ingest([{ ...row(7, 'thread/resume', 4, 'root'), body:
    span('thread/resume', 7, 'codex-tui', 4) + ' rpc.request_id=temporary-structured-mention' }]);
  assert.equal(threads(peer).at(-1), 'root', 'marker text outside the request span cannot hide a real /resume');
  peer.ingest([{ ...row(8, 'thread/start', 1, 'helper'), processUuid: 'pid:42:next' }]);
  assert.equal(threads(peer).at(-1), 'helper', 'a new process generation has its own evidence');
}

{
  const ledger = new DaemonLedger('42');
  const row = (id, request, threadId, uuid = 'one') => ({ id, tsMs: id * 1000, threadId,
    processUuid: `pid:42:${uuid}`, body: span('thread/start', 0, 'codex-tui', request) });
  ledger.ingest([row(1, '"startup-thread-start-first"', 'old'), row(2, '1', 'new'),
    row(3, '"startup-thread-start-first"', 'old')]);
  assert.equal(ledger.connections.get(0).events.at(-1).threadId, 'new',
    'late string-ID startup work cannot reverse the first numeric request');
  ledger.ingest([row(4, '1', 'replacement', 'two')]);
  assert.deepEqual(ledger.connections.get(0).events.map(event => event.threadId), ['replacement'],
    'a reused PID and connection number cannot retain another process incarnation');
}

{
  const ledger = new DaemonLedger('49747');
  ledger.ingest([
    { id: 1, tsMs: 1000, threadId: '', processUuid: 'pid:49030:u', body: 'connected app-server platform has_platform_family=true' },
    { id: 2, tsMs: 1100, threadId: '', processUuid: 'pid:49747:u', body: span('thread/start', 2) },
    { id: 3, tsMs: 13000, threadId: 'aaaa', processUuid: 'pid:49747:u', body: THREAD_START_BODY },
    { id: 4, tsMs: 40000, threadId: 'bbbb', processUuid: 'pid:49747:u',
      body: span('thread/resume', 2, 'codex-tui', 26) },
    // previewing another session does not move the connection
    { id: 5, tsMs: 50000, threadId: 'cccc', processUuid: 'pid:49747:u', body: span('thread/read', 2) },
    { id: 6, tsMs: 90000, threadId: '', processUuid: 'pid:49747:u', body: span('account/rateLimits/read', 2) },
    // another app-server (an editor's) has its own connection numbering
    { id: 7, tsMs: 95000, threadId: 'dddd', processUuid: 'pid:31747:u', body: span('thread/start', 2, 'vscode') },
  ]);
  const connection = ledger.connections.get(2);
  assert.equal(ledger.lastRowId, 7);
  assert.equal(connection.firstMs, 1100);
  assert.equal(connection.lastMs, 90000);
  assert.equal(connection.client, 'codex-tui');
  assert.deepEqual(connection.events.map((e) => [e.method, e.threadId]), [
    ['thread/start', 'aaaa'],
    ['thread/resume', 'bbbb'],
  ]);
  assert.equal(ledger.connectedAtMs.get('49030'), 1000);
  assert.deepEqual(connection.events.map(event => event.threadId), ['aaaa', 'bbbb']);
  assert.equal(ledger.processUuid, 'pid:49747:u');
}

{
  // Rows of one stay fold into the latest; switches are all kept.
  const ledger = new DaemonLedger('49747');
  ledger.ingest(
    [[1, 1000, 'aaaa'], [2, 1500, 'aaaa'], [3, 2000, 'bbbb'], [4, 2500, 'aaaa'], [5, 2600, 'aaaa']].map(
      ([id, tsMs, threadId]) => ({ id, tsMs, threadId, processUuid: 'pid:49747:u', body: span('thread/start', 2) })
    )
  );
  assert.deepEqual(ledger.connections.get(2).events.map((e) => [e.atMs, e.threadId]), [
    [1500, 'aaaa'], [2000, 'bbbb'], [2600, 'aaaa'],
  ]);
}

{
  const ledger = new DaemonLedger('49747');
  const row = (id, method) => ({ id, tsMs: id * 1000, threadId: 'fork',
    processUuid: 'pid:49747:u', body: span(method, 2) });
  ledger.ingest([row(1, 'thread/fork'), row(2, 'turn/start')]);
  const snapshot = reviveLedgerSnapshot(JSON.parse(JSON.stringify(ledger.snapshot())));
  assert.equal(snapshot.connections[0][1].events[0].forked, true,
    'fork origin survives compaction and the shared snapshot');
  const reloaded = new DaemonLedger('49747');
  reloaded.ingest([row(3, 'turn/start')]);
  assert.equal(reloaded.merge(snapshot), true);
  assert.equal(reloaded.connections.get(2).events[0].forked, true,
    'merging retained history restores fork origin after its log row was pruned');
  reloaded.ingest([row(4, 'thread/resume')]);
  assert.equal(reloaded.connections.get(2).events[0].forked, undefined,
    'an explicit resume selects the thread independently of its fork origin');
}

{
  // A snapshot handed to the next HUD process: pruned rows only live on there.
  const DAY = 24 * 60 * 60_000;
  const now = 10 * DAY;
  const row = (id, tsMs, connection, method, threadId = '') => ({
    id, tsMs, threadId, processUuid: 'pid:49747:u', body: span(method, connection),
  });
  const old = new DaemonLedger('49747');
  old.ingest([
    { id: 1, tsMs: now - 3_600_000, threadId: '', processUuid: 'pid:49030:u', body: 'connected app-server platform' },
    row(2, now - 3_599_900, 2, 'account/read'),
    row(3, now - 3_599_000, 2, 'thread/start', 'aaaa'),
    row(4, now - 1_800_000, 2, 'thread/resume', 'bbbb'),
    row(5, now - 2 * DAY, 9, 'thread/start', 'gone'),
  ]);
  const saved = old.snapshot();
  assert.equal(saved.processUuid, 'pid:49747:u');
  assert.deepEqual(reviveLedgerSnapshot(JSON.parse(JSON.stringify(saved))), saved, 'survives the JSON round trip');

  // What a fresh ledger reads after Codex pruned: 2's first rows and the
  // resume row of the long session it moved to are gone.
  const fresh = new DaemonLedger('49747');
  assert.equal(fresh.merge(saved), false, 'nothing is merged before the daemon process is known');
  fresh.ingest([
    { id: 1, tsMs: now - 3_600_000, threadId: '', processUuid: 'pid:49030:u', body: 'connected app-server platform' },
    row(3, now - 3_599_000, 2, 'thread/start', 'aaaa'),
    row(7, now - 60_000, 2, 'account/rateLimits/read'),
  ]);
  assert.equal(fresh.connections.get(2).events.at(-1).threadId, 'aaaa', 'the pruned view is stale');
  assert.equal(fresh.merge(saved), true);
  const merged = fresh.connections.get(2);
  assert.equal(merged.firstMs, now - 3_599_900);
  assert.equal(merged.lastMs, now - 60_000);
  assert.equal(merged.events.at(-1).threadId, 'bbbb');
  assert.equal(fresh.lastRowId, 7);
  fresh.merge({ ...saved, lastRowId: 1000 });
  assert.equal(fresh.lastRowId, 7, 'sharing facts does not skip unread rows');

  // Another daemon process (same pid, new uuid) shares nothing.
  const other = new DaemonLedger('49747');
  other.ingest([{ ...row(8, now, 2, 'thread/start', 'cccc'), processUuid: 'pid:49747:v' }]);
  assert.equal(other.merge(saved), false);
  assert.equal(other.connections.get(2).events.at(-1).threadId, 'cccc');

  // Old unowned history expires; live owners are covered by the idle test.
  fresh.connectedAtMs.set('11111', now - 2 * DAY);
  fresh.prune(now);
  assert.deepEqual([...fresh.connections.keys()].sort((a, b) => a - b), [2]);
  assert.deepEqual([...fresh.connectedAtMs.keys()], ['49030']);
  fresh.connectedAtMs.set('49030', now - 2 * DAY);
  fresh.connections.get(2).firstMs = now - 2 * DAY + 300;
  fresh.prune(now);
  assert.deepEqual([...fresh.connectedAtMs.keys()], ['49030'], "kept while it meets a live connection's first request");

  for (const junk of [null, 'x', {}, { ...saved, processUuid: 'nope' }, { ...saved, lastRowId: 'x' }]) {
    assert.equal(reviveLedgerSnapshot(junk), null);
  }
  const partial = reviveLedgerSnapshot({
    ...saved,
    connections: [[2, saved.connections[0][1]], ['x', {}], [3, { firstMs: 1 }]],
    connectedAtMs: [['49030', 5], ['bad', 6], ['7', 'x']],
  });
  assert.deepEqual(partial.connections.map(([id]) => id), [2]);
  assert.deepEqual(partial.connectedAtMs, [['49030', 5]]);
}

// ---------------------------------------------------------------- pairing

const T = Date.UTC(2026, 8, 23, 3, 38, 20);
const NOW = T + 25_000_000;
// A session connection: it started a thread right after connecting.
function book(spec) {
  return new Map(
    Object.entries(spec).map(([id, [firstMs, lastMs, client]]) => [
      Number(id),
      {
        firstMs,
        lastMs: lastMs ?? NOW - 30_000,
        client,
        events: [{ atMs: firstMs + 100, method: 'thread/start', threadId: `thread-${id}` }],
      },
    ])
  );
}
// A TUI's startup probe: one experimentalFeature/list, never a thread.
const probe = (atMs) => ({ firstMs: atMs, lastMs: atMs, client: 'codex-tui', events: [] });
const asObject = (pairs) => Object.fromEntries([...pairs].sort());

{
  // Trainh3: every TUI logged its connect line, 0.08-0.13s before the daemon
  // saw that connection's first request.
  const clients = [
    { pid: '49030', startMs: T + 10_590 },
    { pid: '50926', startMs: T + 14_980 },
    { pid: '52175', startMs: T + 19_460 },
  ];
  const conns = book({
    2: [T + 14_880, null, 'codex-tui'],
    5: [T + 16_760, null, 'codex-tui'],
    8: [T + 21_200, null, 'codex-tui'],
  });
  const connected = new Map([['49030', T + 14_800], ['50926', T + 16_630], ['52175', T + 21_100]]);
  assert.deepEqual(asObject(mapConnectionsToClients(clients, conns, connected, NOW)), {
    49030: 2, 50926: 5, 52175: 8,
  });
}

{
  // Train2: 2 and 5 belong to panes that exited long ago; 6904 never logged
  // its connect line. Its neighbours' exact evidence bounds its identity.
  const clients = [
    { pid: '6904', startMs: T },
    { pid: '7803', startMs: T + 2_750 },
    { pid: '27437', startMs: T + 480_000 },
  ];
  const conns = book({
    2: [T - 411_000, T - 411_000, 'codex-tui'],
    5: [T - 401_000, T - 389_000, 'codex-tui'],
    9: [T + 1_740, null, 'codex-tui'],
    12: [T + 4_530, null, 'codex-tui'],
    15: [T + 481_740, null, 'codex-tui'],
  });
  const expected = { 27437: 15, 6904: 9, 7803: 12 };
  const connected = new Map([['7803', T + 4_390], ['27437', T + 481_620]]);
  assert.deepEqual(asObject(mapConnectionsToClients(clients, conns, connected, NOW)), expected);
  assert.deepEqual(asObject(mapConnectionsToClients(clients, conns, new Map(), NOW)), { 27437: 15 },
    'overlapping startup windows without connect evidence remain unbound');
}

{
  // B opened and closed between A and C. Without ownership evidence, recent
  // activity cannot prove which of the overlapping connections belongs to C.
  const clients = [{ pid: 'A', startMs: T }, { pid: 'C', startMs: T + 62_000 }];
  const conns = book({
    2: [T + 1_000, null, 'codex-tui'],
    5: [T + 61_500, T + 70_000, 'codex-tui'],
    8: [T + 63_000, null, 'codex-tui'],
  });
  assert.deepEqual(asObject(mapConnectionsToClients(clients, conns, new Map(), NOW)), {});
  assert.deepEqual(asObject(mapConnectionsToClients(clients, conns, new Map([['A', T + 1000]]), NOW)), { A: 2 },
    'known identity is kept while the ambiguous neighbour stays unbound');
}

{
  // A's own connection is missing from the logs: it must not reach past B's
  // id for C's connection.
  const clients = [
    { pid: 'A', startMs: T },
    { pid: 'B', startMs: T + 1_000 },
    { pid: 'C', startMs: T + 2_000 },
  ];
  const conns = book({ 5: [T + 1_500, null, 'codex-tui'], 8: [T + 4_000, null, 'codex-tui'] });
  assert.deepEqual(
    asObject(mapConnectionsToClients(clients, conns, new Map([['B', T + 1_400]]), NOW)),
    { B: 5, C: 8 }
  );
}

{
  // Two TUIs connecting within the tolerance of each other: their start
  // order cannot disambiguate the overlapping connection evidence.
  const clients = [{ pid: 'A', startMs: T }, { pid: 'B', startMs: T + 500 }];
  const conns = book({ 2: [T + 1_100, null, 'codex-tui'], 5: [T + 1_700, null, 'codex-tui'] });
  const connected = new Map([['A', T + 1_000], ['B', T + 1_600]]);
  assert.deepEqual(asObject(mapConnectionsToClients(clients, conns, connected, NOW)), {});
}

{
  const clients = [{ pid: 'Y', startMs: T - 100 }, { pid: 'X', startMs: T }];
  const conns = book({ 2: [T + 1000, null, 'codex-tui'], 5: [T + 1900, null, 'codex-tui'] });
  const logs = new Map([['Y', T + 200], ['X', T + 1000]]);
  assert.deepEqual(asObject(mapConnectionsToClients(clients, conns, logs, NOW)), {},
    'X is a possible owner of both spans: its competing claim prevents Y taking 2 after its own rows were pruned');
  assert.deepEqual(asObject(mapConnectionsToClients(clients, conns, logs, NOW, new Map([['X', 2]]))), { X: 2 },
    'ambiguous neighbours cannot evict a previously proved owner or acquire its connection');
  assert.deepEqual(asObject(mapConnectionsToClients([clients[0]], conns, logs, NOW)), {},
    'a departed neighbour still owns its old connect line');
}

{
  // Panes launched a couple of seconds apart (Trainh3: 1.88s between the two
  // connections): the connect lines alone still pair every pane.
  const clients = [{ pid: 'A', startMs: Number.NaN }, { pid: 'B', startMs: Number.NaN }];
  const conns = book({ 2: [T + 14_880, null, 'codex-tui'], 5: [T + 16_760, null, 'codex-tui'] });
  const connected = new Map([['A', T + 14_800], ['B', T + 16_630]]);
  assert.deepEqual(asObject(mapConnectionsToClients(clients, conns, connected, NOW)), { A: 2, B: 5 });
}

{
  // A remembered pairing is kept, but a fresh connect line corrects it.
  const clients = [{ pid: 'A', startMs: T }, { pid: 'B', startMs: T + 30_000 }];
  const conns = book({ 2: [T + 1_100, null, 'codex-tui'], 5: [T + 31_200, null, 'codex-tui'] });
  assert.deepEqual(
    asObject(
      mapConnectionsToClients(
        clients, conns, new Map([['A', T + 1_000], ['B', T + 31_000]]), NOW,
        new Map([['A', 5], ['B', 2]])
      )
    ),
    { A: 2, B: 5 }
  );
  assert.deepEqual(
    asObject(mapConnectionsToClients(clients, conns, new Map(), NOW, new Map([['A', 2]]))),
    { A: 2, B: 5 }
  );
}

{
  // Other clients of the daemon are not panes; a TUI without a start time
  // still pairs by its connect line; one whose connection never appeared stays
  // unpaired.
  const conns = book({ 3: [T + 1_000, null, 'vscode'], 4: [T + 1_200, null, 'codex-tui'] });
  assert.deepEqual(
    asObject(mapConnectionsToClients([{ pid: 'A', startMs: T }], conns, new Map([['A', T + 1_100]]), NOW)),
    { A: 4 }
  );
  assert.deepEqual(
    asObject(mapConnectionsToClients([{ pid: 'A', startMs: Number.NaN }], conns, new Map([['A', T + 1_100]]), NOW)),
    { A: 4 }
  );
  assert.deepEqual(
    asObject(mapConnectionsToClients([{ pid: 'A', startMs: T }], book({ 2: [T + 900_000, null, 'codex-tui'] }), new Map(), NOW)),
    {}
  );
}

{
  // Train_52, 12:48:31: TUI 1054 opened probe connection 7, then 8; its
  // connect line came 45ms after the probe's request and 14ms after 8's
  // first. The probe took the pane (connect line ambiguous, lower id first
  // in order) and kept it unbound for 15 minutes.
  const S = Date.UTC(2026, 8, 23, 12, 48, 31, 500);
  const now = S + 60_000;
  const conns = book({ 2: [S - 8_590_000, S + 55_000, 'codex-tui'], 8: [S + 1_511, now - 5_000, 'codex-tui'] });
  conns.set(7, probe(S + 1_480));
  const clients = [{ pid: '1054', startMs: S }];
  const connected = new Map([['1054', S + 1_525]]);
  assert.deepEqual(asObject(mapConnectionsToClients(clients, conns, connected, now)), { 1054: 8 });
  assert.deepEqual(asObject(mapConnectionsToClients(clients, conns, new Map(), now)), { 1054: 8 });
  // Until 8's thread row is read the pane waits instead of taking the probe.
  conns.get(8).events = [];
  assert.deepEqual(asObject(mapConnectionsToClients(clients, conns, connected, now)), {});
}

{
  // Three panes opened ten-odd seconds apart while the ones they replace are
  // closing: every new TUI brings a probe, and the old connections stay live.
  const S = Date.UTC(2026, 8, 23, 12, 46, 51, 950);
  const now = S + 120_000;
  const conns = book({
    9: [S - 33_860_000, S + 73_000, 'codex-tui'],
    12: [S - 33_858_000, S + 44_000, 'codex-tui'],
    15: [S - 33_380_000, S + 45_000, 'codex-tui'],
    29: [S + 1_300, now - 5_000, 'codex-tui'],
    32: [S + 18_100, now - 5_000, 'codex-tui'],
    35: [S + 29_500, now - 5_000, 'codex-tui'],
  });
  conns.set(28, probe(S + 1_200));
  conns.set(31, probe(S + 18_000));
  conns.set(34, probe(S + 29_400));
  const clients = [
    { pid: '15107', startMs: S },
    { pid: '16839', startMs: S + 17_130 },
    { pid: '18096', startMs: S + 27_520 },
  ];
  const connected = new Map([['15107', S + 1_350], ['16839', S + 18_150], ['18096', S + 29_560]]);
  const expected = { 15107: 29, 16839: 32, 18096: 35 };
  assert.deepEqual(asObject(mapConnectionsToClients(clients, conns, connected, now)), expected);
  assert.deepEqual(asObject(mapConnectionsToClients(clients, conns, new Map(), now)), {},
    'without connect evidence these startup windows overlap');
}

// A restarted daemon renumbers connections in reconnect order, not TUI order.
{
  const clients = [{ pid: '44777', startMs: T }, { pid: '48152', startMs: T + 66_000 },
    { pid: '49427', startMs: T + 73_000 }];
  const restart = T + 148_000;
  const old = new DaemonLedger('20501');
  const rows = [];
  let rowId = 0;
  for (const [i, c] of clients.entries()) {
    rows.push({ id: ++rowId, tsMs: c.startMs + 1_000, threadId: '', processUuid: `pid:${c.pid}:u`, body: 'connected app-server platform' });
    rows.push({ id: ++rowId, tsMs: c.startMs + 1_100, threadId: `old-${i}`, processUuid: 'pid:20501:u', body: span('thread/start', 43 + i * 3) });
  }
  old.ingest(rows);
  const conns = new Map([2, 0, 1].map((oldIndex, i) => [i + 1, {
    firstMs: restart + 9_000 + i * 10, lastMs: restart + 10_000,
    client: 'codex-tui', events: [{ atMs: restart + 9_100, method: 'thread/resume', threadId: `old-${oldIndex}` }],
  }]));
  const lifecycle = { daemonStartedAtMs: restart };
  assert.deepEqual(asObject(mapConnectionsToClients(clients, conns, new Map(), restart + 15_000, undefined, lifecycle)), {},
    'missing reconnect evidence must not use original process order');
  const recover = (connections, previous = [old]) =>
    mapReconnectedClients(clients, connections, previous, restart, async events => events.at(-1));
  const recovered = await recover(conns);
  assert.deepEqual(asObject(recovered), { 44777: 2, 48152: 3, 49427: 1 });
  assert.deepEqual(asObject(mapConnectionsToClients(clients, conns, new Map(), restart + 15_000, recovered, lifecycle)),
    asObject(recovered), 'a verified continuity chain restores the reordered connections');
  assert.deepEqual(asObject(await recover(conns, [])), {}, 'pruned history stays unbound');
  const duplicate = new Map(conns);
  duplicate.set(4, structuredClone(conns.get(2)));
  assert.ok(!(await recover(duplicate)).has('44777'), 'duplicate readers are ambiguous');
  const late = new Map([[2, { ...conns.get(2), events: [{ atMs: restart + 90_000, method: 'thread/resume', threadId: 'old-0' }] }]]);
  assert.deepEqual(asObject(await recover(late)), {}, 'a later manual resume cannot prove connection identity');
  const fresh = [{ pid: 'new', startMs: restart + 20_000 }];
  assert.deepEqual(asObject(mapConnectionsToClients(fresh, book({ 9: [restart + 21_000] }), new Map(), restart + 25_000, undefined, lifecycle)),
    { new: 9 }, 'new processes after daemon startup can still use startup pairing');
}

// ---------------------------------------------------------------- SessionFinder

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-daemon-'));
const home = path.join(root, 'codex-home');
const cwd = path.join(root, 'project');
const binDir = path.join(root, 'bin');
fs.mkdirSync(home, { recursive: true });
fs.mkdirSync(cwd, { recursive: true });
fs.mkdirSync(binDir, { recursive: true });

const THREAD_A = '01a0cd66-960e-7300-85f4-a302e3c3e015';
const THREAD_B = '01a0cd70-1111-7222-8333-944455556666';
const THREAD_C = '01a0cdc2-dd83-7832-884b-aa0a34d4aeff';
// The session %2's TUI started on before moving to B.
const THREAD_X = '01a0cd66-0000-7000-8000-000000000001';
const THREAD_D = '01a0cd77-3333-7444-8555-a66677778888';
const T0 = Date.now() - 3_600_000;
// Linux reads /proc even with our fake ps. Keep synthetic PIDs outside the
// real PID range so unrelated host processes cannot supply their start times.
const fixturePid = (id) => 1_000_000_000 + id;

// Pane %1's Codex launched the daemon; %4's TUI never shows up in its logs.
const table = [
  `${fixturePid(100)} 1 -zsh`,
  `${fixturePid(101)} ${fixturePid(100)} ${WRAPPER} --sandbox danger-full-access`,
  `${fixturePid(102)} ${fixturePid(101)} ${NATIVE} --sandbox danger-full-access`,
  `${fixturePid(103)} ${fixturePid(102)} ${DAEMON} app-server --listen unix:// --managed-daemon`,
  `${fixturePid(104)} ${fixturePid(102)} ${DAEMON} app-server daemon pid-update-loop`,
  `${fixturePid(200)} 1 -zsh`,
  `${fixturePid(202)} ${fixturePid(200)} ${NATIVE} --sandbox danger-full-access`,
  `${fixturePid(300)} 1 -zsh`,
  `${fixturePid(302)} ${fixturePid(300)} ${NATIVE} --sandbox danger-full-access`,
  `${fixturePid(400)} 1 -zsh`,
  `${fixturePid(402)} ${fixturePid(400)} ${NATIVE} --sandbox danger-full-access`,
  `${fixturePid(500)} 1 -zsh`,
  `${fixturePid(502)} ${fixturePid(500)} ${NATIVE} --sandbox danger-full-access`,
].join('\n');
fs.writeFileSync(path.join(root, 'table'), `${table}\n`);
fs.writeFileSync(path.join(root, 'starts'), '');
fs.writeFileSync(
  path.join(binDir, 'ps'),
  `#!/usr/bin/env bash
if [[ "\${1:-}" == "-o" && "\${2:-}" == pid=,lstart= ]]; then cat ${JSON.stringify(path.join(root, 'starts'))}; exit 0; fi
# The HUD pane exports COLUMNS; procps then cuts each line at that width unless
# asked for unlimited width (-ww). Without it the daemon loses --managed-daemon.
case "$1" in
  *ww*) cat ${JSON.stringify(path.join(root, 'table'))} ;;
  *) cut -c1-100 ${JSON.stringify(path.join(root, 'table'))} ;;
esac
`
);
fs.writeFileSync(
  path.join(binDir, 'tmux'),
  `#!/usr/bin/env bash
target=""
while [[ "\${1:-}" != "" ]]; do
  if [[ "$1" == "-t" ]]; then shift; target="\${1:-}"; fi
  shift || true
done
case "$target" in
  %1) echo ${fixturePid(100)} ;; %2) echo ${fixturePid(200)} ;; %3) echo ${fixturePid(300)} ;;
  %4) echo ${fixturePid(400)} ;; %5) echo ${fixturePid(500)} ;;
  *) exit 1 ;;
esac
`
);
fs.chmodSync(path.join(binDir, 'ps'), 0o755);
fs.chmodSync(path.join(binDir, 'tmux'), 0o755);

function writeRollout(threadId, modifiedAt) {
  const now = new Date();
  const dir = path.join(
    home, 'sessions', String(now.getFullYear()),
    String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')
  );
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `rollout-2026-09-23T08-34-07-${threadId}.jsonl`);
  fs.writeFileSync(
    filePath,
    JSON.stringify({
      timestamp: new Date().toISOString(),
      type: 'session_meta',
      payload: { id: threadId, cwd, originator: 'codex-tui', cli_version: '0.156.1', source: 'vscode' },
    }) + '\n'
  );
  fs.utimesSync(filePath, modifiedAt, modifiedAt);
  return fs.realpathSync(filePath);
}

const q = (value) => String(value).replaceAll("'", "''");
const dbPath = path.join(home, 'logs_2.sqlite');
executeSql(dbPath, `CREATE TABLE logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  ts_nanos INTEGER NOT NULL,
  level TEXT NOT NULL,
  target TEXT NOT NULL,
  feedback_log_body TEXT,
  thread_id TEXT,
  process_uuid TEXT
);`);
function log(atMs, pid, body, threadId = null, target = 't') {
  executeSql(
    dbPath,
    `INSERT INTO logs (ts, ts_nanos, level, target, feedback_log_body, thread_id, process_uuid)
     VALUES (${Math.floor(atMs / 1000)}, ${(atMs % 1000) * 1_000_000}, 'INFO', '${q(target)}', '${q(body)}',
       ${threadId ? `'${q(threadId)}'` : 'NULL'}, 'pid:${fixturePid(pid)}:uuid-${fixturePid(pid)}');`
  );
}

// Each TUI opens a probe connection just before its real one (Train_52).
log(T0 + 4_790, 103, span('experimentalFeature/list', 1));
log(T0 + 4_800, 102, 'connected app-server platform has_platform_family=true');
log(T0 + 4_880, 103, span('thread/start', 2));
log(T0 + 6_600, 103, span('experimentalFeature/list', 4));
log(T0 + 6_630, 202, 'connected app-server platform has_platform_family=true');
log(T0 + 6_760, 103, span('thread/start', 5));
log(T0 + 7_000, 103, span('thread/start', 5), THREAD_X);
log(T0 + 11_100, 302, 'connected app-server platform has_platform_family=true');
log(T0 + 11_200, 103, span('thread/start', 8));
// %5's Codex runs its own app-server (in-process mode, as on the Mac): it
// logs that app-server's spans and its thread itself, and its connect line
// lands next to %3's connection.
log(T0 + 11_150, 502, 'connected app-server platform has_platform_family=true');
log(T0 + 11_160, 502, span('thread/start', 1));
log(T0 + 12_000, 502, span('thread/start', 1), THREAD_D);
log(T0 + 17_000, 103, span('thread/start', 2), THREAD_A);
log(T0 + 26_000, 103, span('thread/start', 5), THREAD_B);
log(T0 + 34_000, 103, span('thread/start', 8), THREAD_C);
const heartbeatMs = Date.now() - 30_000 + 0.5;
for (const connection of [2, 5, 8]) {
  log(heartbeatMs, 103, span('account/rateLimits/read', connection));
}
// Same integer millisecond, wrong process and plain body text are three
// distinct near misses when a later HUD verifies connection 8's old lastMs.
log(heartbeatMs - 0.25, 103, span('account/read', 8));
log(heartbeatMs, 777, span('account/read', 8));
log(heartbeatMs, 103, 'previous request mentioned app_server.connection_id=8');
// Real SQLite timestamps have nanoseconds. The persisted JS millisecond
// number rounds this fraction and cannot reproduce the original ts_nanos.
executeSql(dbPath, `UPDATE logs SET ts_nanos = ts_nanos + 137
  WHERE ts = ${Math.floor(heartbeatMs / 1000)} AND ts_nanos = ${(heartbeatMs % 1000) * 1_000_000};`);
// Rows a daemon client does log can name other panes' threads: %3's TUI
// mentions A, and %4's agents overview lists A and B (Train2, 12:49).
log(Date.now() - 20_000, 302, 'thread named by the TUI', THREAD_A);
for (const threadId of [THREAD_A, THREAD_B]) {
  log(Date.now() - 20_000, 402, 'agents overview row', threadId, 'codex_tui::app::agents_overview_threads');
}

const rolloutA = writeRollout(THREAD_A, new Date(Date.now() - 20 * 60_000));
const rolloutB = writeRollout(THREAD_B, new Date(Date.now() - 60_000));
const rolloutD = writeRollout(THREAD_D, new Date(Date.now() - 120_000));
// The daemon writes every shell snapshot; the one naming %4 belongs to B.
fs.mkdirSync(path.join(home, 'shell_snapshots'), { recursive: true });
fs.writeFileSync(
  path.join(home, 'shell_snapshots', `${THREAD_B}.${BigInt(Date.now()) * 1_000_000n}.sh`),
  "export TMUX_PANE='%4'\n"
);

const saved = {
  PATH: process.env.PATH,
  CODEX_HOME: process.env.CODEX_HOME,
  CODEX_SESSIONS_PATH: process.env.CODEX_SESSIONS_PATH,
  CODEX_HUD_MAIN_PANE: process.env.CODEX_HUD_MAIN_PANE,
  HOME: process.env.HOME,
  XDG_STATE_HOME: process.env.XDG_STATE_HOME,
};
process.env.PATH = `${binDir}${path.delimiter}${process.env.PATH ?? ''}`;
process.env.CODEX_HOME = home;
delete process.env.CODEX_SESSIONS_PATH;
// HUDs share their daemon ledger through a state file: keep it out of the real home.
process.env.HOME = path.join(root, 'home');
process.env.XDG_STATE_HOME = path.join(root, 'state');

async function resolve(pane, finder = new SessionFinder(cwd, undefined, new Date(T0))) {
  process.env.CODEX_HUD_MAIN_PANE = pane;
  return { finder, session: await finder.check(true) };
}

try {
  const otherDaemon = `${fixturePid(703)} 1 ${DAEMON} app-server --listen unix:// --managed-daemon`;
  const tablePath = path.join(root, 'table');
  const started = () => new SessionFinder(cwd, undefined, new Date(T0));
  const otherDb = path.join(home, 'logs_1.sqlite');
  fs.copyFileSync(dbPath, otherDb);
  // Both databases contain the same exact daemon UUID and selected thread.
  // The fake PID has no OS descriptor to distinguish these copies.
  assert.equal((await resolve('%2', started())).session, null, 'competing log databases cannot establish an owner');
  executeSql(otherDb, 'DELETE FROM logs');
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(otherDb, later, later);
  const proven = (await resolve('%2', started())).finder;
  assert.equal(proven.getCurrentSession()?.path, rolloutB, 'a newer empty log database cannot hide the actual connection');
  assert.equal((await resolve('%5', started())).session?.path, rolloutD, 'in-process evidence also falls through unrelated schemas');
  const schemaSnapshot = file => resolveHudStateFile(`shared-daemon-ledger-${getCodexDataNamespace()}-${path.basename(file)}.json`);
  assert.equal(JSON.parse(fs.readFileSync(schemaSnapshot(dbPath))).value.dbPath, fs.realpathSync(dbPath));
  fs.renameSync(dbPath, dbPath + '.saved');
  fs.renameSync(otherDb, dbPath);
  fs.renameSync(dbPath + '.saved', otherDb);
  assert.equal((await resolve('%2', proven)).session?.path, rolloutB, 'a replaced proved file is rediscovered under its new name');
  assert.equal(JSON.parse(fs.readFileSync(schemaSnapshot(otherDb))).value.dbPath, fs.realpathSync(otherDb));
  fs.unlinkSync(dbPath);
  fs.renameSync(otherDb, dbPath);
  log(T0 + 70_000, 206, span('thread/start', 6), THREAD_D);
  fs.writeFileSync(tablePath, table + `\n${fixturePid(206)} ${fixturePid(202)} ${NATIVE} --model gpt-5 exec run tests\n`);
  assert.equal((await resolve('%2', started())).session?.path, rolloutB, 'the noninteractive child cannot replace the pane owner');
  fs.writeFileSync(tablePath, table.replace(`${fixturePid(202)} ${fixturePid(200)} ${NATIVE} --sandbox danger-full-access`,
    `${fixturePid(202)} ${fixturePid(200)} ${NATIVE} explain app-server --managed-daemon`) + '\n');
  assert.equal((await resolve('%2', started())).session?.path, rolloutB, 'an initial prompt cannot turn the TUI into a daemon');
  fs.writeFileSync(tablePath, table + '\n');

  for (const arranged of [[otherDaemon, table], [table, otherDaemon]]) {
    fs.writeFileSync(tablePath, arranged.join('\n') + '\n');
    assert.equal((await resolve('%1')).session?.path, rolloutA,
      'another CODEX_HOME daemon cannot hide this pane regardless of ps order');
  }
  log(T0 + 4_850, 703, span('thread/start', 2), THREAD_X);
  assert.equal((await resolve('%1')).session, null, 'two plausible daemon connections cannot prove ownership');
  fs.writeFileSync(tablePath, table + '\n');
  executeSql(dbPath, `DELETE FROM logs WHERE process_uuid = 'pid:${fixturePid(703)}:uuid-${fixturePid(703)}'`);

  const a = await resolve('%1');
  assert.equal(
    a.session?.path, rolloutA,
    "the pane that launched the daemon follows its own connection, not the daemon's newest session"
  );

  const b = await resolve('%2');
  assert.equal(
    b.session?.path, rolloutB,
    'a pane outside the daemon tree binds through its connection, not its TUI probe'
  );

  const c = await resolve('%3');
  assert.equal(
    c.session?.path, `codex-log://${THREAD_C}`,
    "a new session without a rollout yet is followed through the logs, not the TUI's own rows," +
      " and an in-process TUI connecting alongside takes no part in the pairing"
  );

  assert.equal(c.finder.getDiagnostics().awaitingFirstTurn, true);

  const e = await resolve('%5');
  assert.equal(e.session?.path, rolloutD, 'an in-process TUI binds by its own rows');

  const d = await resolve('%4');
  assert.equal(
    d.session, null,
    'an unpaired daemon client stays unbound: no agents-overview row, cwd guess or daemon-written snapshot'
  );

  // Train1009: /side forked through the main TUI's connection, ran without
  // a persisted session, then shut down while the original task kept going.
  // Its thread/fork span must not replace the main conversation in the HUD.
  const FORK = '01a1537c-683d-7b90-9f86-6349129288aa';
  log(Date.now() - 15_000, 103, span('thread/fork', 2), FORK);
  assert.equal((await resolve('%1', a.finder)).session?.path, rolloutA,
    'a transient fork on the same connection must not steal the running session');
  log(Date.now() - 14_000, 103, span('turn/start', 2), FORK);
  assert.equal((await resolve('%1', a.finder)).session?.path, rolloutA,
    'compacting subsequent turn/start rows must retain the transient fork evidence');
  log(Date.now() - 13_000, 103, span('thread/unsubscribe', 2), FORK);
  assert.equal((await resolve('%1', a.finder)).session?.path, rolloutA,
    'closing /side must leave the HUD on the still-running main conversation');
  assert.equal((await resolve('%1')).session?.path, rolloutA,
    'a new finder must recover the main thread from the connection history');

  const coldScript = `
    const { SessionFinder } = await import(${JSON.stringify(new URL('../../dist/collectors/session-finder.js', import.meta.url).href)});
    const finder = new SessionFinder(${JSON.stringify(cwd)}, undefined, new Date(${T0}));
    console.log((await finder.check(true))?.path ?? 'unbound');`;
  assert.equal(execFileSync(process.execPath, ['--input-type=module', '-e', coldScript], {
    encoding: 'utf8', env: { ...process.env, CODEX_HUD_MAIN_PANE: '%1' },
  }).trim(), rolloutA, 'a cold process must also reject the transient fork');

  const inProcessUuid = `pid:${fixturePid(502)}:uuid-${fixturePid(502)}`;
  executeSql(dbPath, `DELETE FROM logs WHERE process_uuid = '${inProcessUuid}' AND thread_id IS NULL;`);
  assert.equal(execFileSync(process.execPath, ['--input-type=module', '-e', coldScript], {
    encoding: 'utf8', env: { ...process.env, CODEX_HUD_MAIN_PANE: '%5' },
  }).trim(), rolloutD, 'a cold HUD recovers an in-process TUI after thread-less mode evidence is pruned');

  // Both request-span copies can be pruned during a long turn. The server's
  // own modules still log under this TUI's PID; client-side messages and
  // another process's server activity cannot establish the same ownership.
  executeSql(dbPath, `DELETE FROM logs WHERE process_uuid = '${inProcessUuid}'
    AND feedback_log_body LIKE '%app_server.connection_id=%';`);
  log(Date.now() - 2000, 502, 'active turn', THREAD_D, 'codex_core::session::turn');
  log(Date.now() - 1000, 502, 'codex_app_server::message_processor replied', null,
    'codex_app_server_client::message_processor');
  log(Date.now() - 1000, 103, 'handled request', null, 'codex_app_server::message_processor');
  const coldInProcess = () => execFileSync(process.execPath, ['--input-type=module', '-e', coldScript], {
    encoding: 'utf8', env: { ...process.env, CODEX_HUD_MAIN_PANE: '%5' },
  }).trim();
  assert.equal(coldInProcess(), 'unbound', 'client messages and another PID cannot prove server ownership');
  for (const target of ['codex_app_server::message_processor', 'codex_app_server::outgoing_message']) {
    executeSql(dbPath, `DELETE FROM logs WHERE process_uuid = '${inProcessUuid}'
      AND target LIKE 'codex_app_server::%';`);
    log(Date.now() - 500, 502, 'handled message', null, target);
    assert.equal(coldInProcess(), rolloutD, `a cold HUD recovers from its own ${target} without request spans`);
  }

  // A normal /fork persists its inherited conversation. Watcher arrival
  // must immediately promote it, even after a previous negative lookup.
  const forkRollout = writeRollout(FORK, new Date());
  await a.finder.noteRolloutAppeared(forkRollout);
  assert.equal(a.finder.getCurrentSession()?.path, forkRollout,
    'a persisted fork must still become the current session');

  const CHILD = '01a1537d-1111-7222-8333-944455556666';
  writeRollout(CHILD, new Date());
  executeSql(path.join(home, 'state_5.sqlite'), `
    CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, thread_source TEXT, archived INTEGER);
    CREATE TABLE thread_spawn_edges (child_thread_id TEXT);
    INSERT INTO thread_spawn_edges VALUES ('${CHILD}');`);
  log(Date.now() - 10_000, 103, span('thread/fork', 2), CHILD);
  assert.equal((await resolve('%1', a.finder)).session?.path, forkRollout,
    'a known helper thread must not steal the binding even with its own rollout');

  // /new in pane %1: the connection moves on and only new rows are read.
  const THREAD_A2 = '01a0cdd0-2222-7333-8444-a55566667777';
  log(Date.now() - 5_000, 103, span('thread/start', 2), THREAD_A2);
  const again = await resolve('%1', a.finder);
  assert.equal(again.session?.path, `codex-log://${THREAD_A2}`, 'the pane follows its /new session');
  assert.equal(a.finder.getDiagnostics().awaitingFirstTurn, true);
  log(Date.now() - 4_000, 103, span('thread/resume', 2), THREAD_A);
  assert.equal((await resolve('%1', a.finder)).session?.path, rolloutA,
    'an explicit /resume still selects the requested persisted conversation');
  assert.equal(a.finder.getDiagnostics().awaitingFirstTurn, false);

  const clearRequest = span('thread/start', 2, 'codex-tui', 41);
  log(Date.now(), 103, clearRequest.replace(/: handled$/, ': app-server event: thread/started targeted_connections=0'),
    null, 'codex_app_server::outgoing_message');
  assert.equal((await resolve('%1', a.finder)).session, null, 'a successful daemon start can be Ready before its ID');
  assert.equal(a.finder.isAwaitingSessionId(), true);
  assert.equal(a.finder.getDiagnostics().awaitingFirstTurn, false, 'still waiting for a thread ID');
  assert.equal((await resolve('%2', b.finder)).session?.path, rolloutB, 'another connection on the same daemon is unaffected');
  log(Date.now(), 103, clearRequest, THREAD_A2);
  assert.equal((await resolve('%1', a.finder)).session?.sessionId, THREAD_A2);
  assert.equal(a.finder.isAwaitingSessionId(), false);
  assert.equal(a.finder.getDiagnostics().awaitingFirstTurn, true);

  // A HUD reloaded hours later. B and C grew into long sessions, and Codex
  // keeps 1000 rows per thread and 1000 thread-less rows per process: the
  // thread/start rows of B and C are gone, and so are the daemon's early
  // requests. What survives says %2 is still on X and %3 on nothing.
  const sharedFile = resolveHudStateFile(`shared-daemon-ledger-${getCodexDataNamespace()}.json`);
  assert.ok(sharedFile && fs.existsSync(sharedFile), 'the HUDs shared their ledger');
  const record = fs.readFileSync(sharedFile);
  const rolloutC = writeRollout(THREAD_C, new Date());
  process.env.CODEX_HUD_MAIN_PANE = '%3';
  assert.equal(await c.finder.noteRolloutAppeared(rolloutC), true);
  assert.equal(c.finder.getCurrentSession()?.path, rolloutC);
  assert.equal(c.finder.getDiagnostics().awaitingFirstTurn, false, 'the first file can arrive before turn/start');
  executeSql(
    dbPath,
    `DELETE FROM logs WHERE thread_id IN ('${THREAD_B}', '${THREAD_C}')
       OR (process_uuid = 'pid:${fixturePid(103)}:uuid-${fixturePid(103)}' AND thread_id IS NULL
           AND ts < ${Math.floor((Date.now() - 600_000) / 1000)});`
  );
  // Each reload is a new process: nothing of this one's ledger carries over.
  const sessionFinderUrl = new URL('../../dist/collectors/session-finder.js', import.meta.url).href;
  const reload = () => {
    const script = `
      const { SessionFinder } = await import(${JSON.stringify(sessionFinderUrl)});
      const paths = {};
      for (const pane of ['%2', '%3']) {
        process.env.CODEX_HUD_MAIN_PANE = pane;
        const finder = new SessionFinder(${JSON.stringify(cwd)}, undefined, new Date(${T0}));
        paths[pane] = (await finder.check(true))?.path ?? null;
      }
      console.log(JSON.stringify(paths));`;
    const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      env: process.env,
    });
    return JSON.parse(stdout.trim().split('\n').pop());
  };

  fs.rmSync(sharedFile);
  const blind = reload();
  assert.notEqual(blind['%2'], rolloutB, 'without the shared ledger the pruned logs mislead');
  assert.notEqual(blind['%3'], rolloutC, 'without the shared ledger the pruned logs mislead');

  fs.writeFileSync(sharedFile, record);
  assert.deepEqual(
    reload(),
    { '%2': rolloutB, '%3': rolloutC },
    'a reloaded HUD picks up the ledger its predecessors recorded'
  );

  const modern = JSON.parse(record);
  const legacy = structuredClone(modern);
  delete legacy.value.dbIdentity;
  const { processUuid, lastRowId } = legacy.value.ledger;
  const reloadFrom = (envelope) => {
    fs.writeFileSync(sharedFile, JSON.stringify(envelope));
    return reload();
  };
  // Remove even X so connection 5 needs both its saved firstMs for pairing
  // and its saved selection for B. Its exact old heartbeat still exists
  // although a newer request has advanced the live connection's lastMs.
  // Connection 8's exact request now exists only above the snapshot cursor.
  executeSql(dbPath, `DELETE FROM logs WHERE thread_id = '${THREAD_X}';
    UPDATE logs SET id = (SELECT MAX(id) + 1 FROM logs)
    WHERE process_uuid = '${processUuid}' AND feedback_log_body = '${q(span('account/rateLimits/read', 8))}';`);
  log(Date.now() - 2000, 103, span('account/read', 5));
  const recovered = { '%2': rolloutB, '%3': null };
  const unbound = { '%2': null, '%3': null };
  assert.deepEqual(reloadFrom(legacy), recovered,
    'only a real request for this process, connection and lastMs within the old cursor recovers a pruned selection');
  const upgraded = JSON.parse(fs.readFileSync(sharedFile));
  assert.equal(upgraded.value.dbIdentity, modern.value.dbIdentity, 'the next HUD receives a current-format snapshot');
  assert.deepEqual(reload(), recovered, 'an unverified sibling stays unbound after the migration has been written');

  const previousDaemon = structuredClone(legacy);
  previousDaemon.value.ledger.processUuid = `pid:${fixturePid(103)}:previous-incarnation`;
  assert.deepEqual(reloadFrom(previousDaemon), unbound, 'the same daemon PID cannot admit another process UUID');

  // Byte-for-byte identical requests and a matching path/watermark cannot
  // override an explicit identity from the original database.
  fs.copyFileSync(dbPath, `${dbPath}.replacement`);
  fs.renameSync(`${dbPath}.replacement`, dbPath);
  assert.deepEqual(reloadFrom(modern), unbound, 'a known mismatched database inode cannot enter legacy recovery');

  // Ensure the maximum ID is exactly the snapshot cursor even when the
  // original final (unrelated) row was pruned along with B's thread.
  executeSql(dbPath, `DELETE FROM logs WHERE id > ${lastRowId};
    INSERT OR IGNORE INTO logs (id, ts, ts_nanos, level, target)
    VALUES (${lastRowId}, ${Math.floor(heartbeatMs / 1000)}, 0, 'INFO', 'fixture');`);
  assert.deepEqual(reloadFrom(legacy), recovered, 'a legacy cursor equal to the database watermark is admissible');
  executeSql(dbPath, `DELETE FROM logs WHERE id = ${lastRowId};`);
  assert.deepEqual(reloadFrom(legacy), unbound, 'a database behind the legacy cursor rejects even a real older heartbeat');

  // Make the cursor admissible again, then prune the client's connect line.
  // These synthetic PIDs have no OS birth time from either /proc or ps.
  log(Date.now(), 777, 'unrelated activity');
  executeSql(dbPath, `DELETE FROM logs WHERE process_uuid = 'pid:${fixturePid(202)}:uuid-${fixturePid(202)}'
    AND feedback_log_body LIKE 'connected app-server%';`);
  assert.deepEqual(reloadFrom(legacy), unbound,
    'an uncorroborated old client PID cannot claim a verified daemon connection after the connect line is pruned');

  // Supply the same OS birth observations on every test platform, including
  // Linux where these synthetic PIDs deliberately have no real /proc entries.
  const { verifyLegacyDaemonLedger } = await import('../../dist/collectors/legacy-daemon-ledger.js');
  const client = { pid: String(fixturePid(202)), startMs: T0 + 5_000 };
  const peer = { pid: String(fixturePid(302)), startMs: T0 + 9_000 };
  const confirmed = await verifyLegacyDaemonLedger(dbPath, legacy.value.ledger, [client, peer]);
  assert.deepEqual(confirmed?.connectedAtMs, [[client.pid, T0 + 6_630]],
    'a unique old connect can be recovered for the same live TUI after its SQLite line is pruned');
  const reused = await verifyLegacyDaemonLedger(dbPath, legacy.value.ledger, [{ ...client, startMs: T0 + 15_000 }, peer]);
  assert.deepEqual(reused?.connectedAtMs, [], 'the same TUI PID with a later OS birth cannot claim the old connect');
  const ambiguous = structuredClone(legacy.value.ledger);
  const original = new Map(ambiguous.connections).get(5);
  ambiguous.connections.push([99, { ...original, firstMs: original.firstMs + 50 }]);
  const competing = await verifyLegacyDaemonLedger(dbPath, ambiguous, [client, peer]);
  assert.deepEqual(competing?.connectedAtMs, [],
    'a sibling without surviving requests still makes the historical client-to-connection pairing ambiguous');

  // Two session connections opened 80 ms apart when this TUI started.
  // Startup pairing needs both births. Use this runner and its parent so
  // Linux /proc sees a live TUI born after its daemon; the fake ps mirrors it.
  const born = Math.floor((Date.now() - process.uptime() * 1000) / 1000) * 1000;
  const liveDaemonUuid = `pid:${process.ppid}:runner-parent`;
  fs.writeFileSync(tablePath, [
    `${fixturePid(200)} 1 -zsh`,
    `${process.pid} ${fixturePid(200)} ${NATIVE} --sandbox read-only`,
    `${process.ppid} 1 ${DAEMON} app-server --listen unix:// --managed-daemon`,
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'starts'), [
    `${process.pid} ${new Date(born).toISOString()}`,
    `${process.ppid} ${new Date(born - 5000).toISOString()}`,
  ].join('\n'));
  executeSql(dbPath, `DELETE FROM logs;
    DELETE FROM sqlite_sequence WHERE name = 'logs';
    INSERT INTO logs (ts, ts_nanos, level, target, feedback_log_body, process_uuid)
    VALUES (${born / 1000 + 1}, 0, 'INFO', 't', 'connected app-server platform', 'pid:${process.pid}:runner');`);
  function addCandidate(id, firstMs, threadId) {
    const lastMs = firstMs + 300;
    log(firstMs, 103, span('thread/start', id), threadId);
    log(lastMs, 103, span('account/read', id));
    return [id, { firstMs, lastMs, client: 'codex-tui',
      events: [{ atMs: firstMs, method: 'thread/start', threadId, requestId: '7' }] }];
  }
  const overlapLedger = {
    processUuid: liveDaemonUuid, lastRowId: 5, connectedAtMs: [[String(process.pid), born + 1000]],
    connections: [addCandidate(7, born + 1100, THREAD_B), addCandidate(8, born + 1180, THREAD_C)],
  };
  const overlap = { writtenAt: Date.now(), value: { dbPath: modern.value.dbPath, ledger: overlapLedger } };
  executeSql(dbPath, `UPDATE logs SET process_uuid = '${liveDaemonUuid}' WHERE process_uuid = '${processUuid}';`);
  log(Date.now(), 777, 'unrelated activity beyond the snapshot cursor');
  assert.equal(reloadFrom(overlap)['%2'], null, 'complete startup and connect evidence cannot choose between the two connections');
  // Keep only 7's heartbeat and the unrelated watermark. Startup fallback
  // must still account for 8 when deciding whether 7 has a unique owner.
  executeSql(dbPath, `DELETE FROM logs WHERE id <= ${overlapLedger.lastRowId}
    AND feedback_log_body != '${q(span('account/read', 7))}';`);
  const unique = structuredClone(overlap);
  unique.value.ledger.connections = unique.value.ledger.connections.filter(([id]) => id === 7);
  unique.value.ledger.connectedAtMs = [];
  assert.equal(reloadFrom(unique)['%2'], rolloutB, 'one verified historical candidate can still pair by the TUI startup time alone');
  assert.equal(reloadFrom(overlap)['%2'], null,
    'a cold HUD cannot turn an ambiguous startup into a unique pairing by dropping the unverified sibling');

  // The first ps can see only a live TUI, before it launches the daemon.
  // The daemon then writes another pane's snapshot under its launch pane.
  const tuiOnly = `${fixturePid(200)} 1 -zsh\n${process.pid} ${fixturePid(200)} ${NATIVE}\n`;
  fs.writeFileSync(tablePath, tuiOnly);
  executeSql(dbPath, 'DELETE FROM logs');
  const launching = started();
  assert.equal((await resolve('%2', launching)).session, null);
  fs.writeFileSync(path.join(home, 'shell_snapshots', `${THREAD_B}.${BigInt(Date.now()) * 1_000_000n}.sh`),
    "export TMUX_PANE='%2'\n");
  const connected = Math.floor(Date.now() / 1000);
  executeSql(dbPath, `INSERT INTO logs (ts, ts_nanos, level, target, feedback_log_body, thread_id, process_uuid) VALUES
    (${connected}, 0, 'INFO', 't', 'connected app-server platform', NULL, 'pid:${process.pid}:runner'),
    (${connected}, 100000000, 'INFO', 't', '${q(span('thread/start', 41))}', '${THREAD_A}', '${liveDaemonUuid}'),
    (${connected + 3}, 0, 'INFO', 't', '${q(span('thread/start', 42))}', '${THREAD_B}', '${liveDaemonUuid}')`);
  assert.equal((await resolve('%2', launching)).session, null,
    'a connect line racing the process table must not expose a sibling snapshot');
  assert.match(launching.getDiagnostics().waitingReason, /connection ownership/);
  assert.equal(launching.getDiagnostics().error, null, 'unproven ownership is not a failed query');
  fs.appendFileSync(tablePath, `${process.ppid} 1 ${DAEMON} app-server --listen unix:// --managed-daemon\n`);
  assert.equal((await resolve('%2', launching)).session?.path, rolloutA,
    'a live launcher alone cannot certify the absence of a daemon for five minutes');
  assert.equal(launching.getDiagnostics().daemonConnectionId, 41);
  assert.equal(launching.getDiagnostics().waitingReason, undefined);

  // A prior in-process TUI used the same numeric PID. Neither kind of old
  // server evidence can exclude today's client from the managed daemon.
  for (const thread of ['NULL', `'${THREAD_D}'`]) {
    executeSql(dbPath, `INSERT INTO logs (ts, ts_nanos, level, target, feedback_log_body, thread_id, process_uuid)
      VALUES (${born / 1000 - 3600}, 0, 'INFO', 't', '${q(span('thread/start', 7))}', ${thread}, 'pid:${process.pid}:retired')`);
    const current = await resolve('%2', started());
    assert.equal(current.session?.path, rolloutA, 'a reused PID cannot inherit a retired in-process server');
    assert.equal(current.finder.getDiagnostics().daemonConnectionId, 41);
    executeSql(dbPath, `DELETE FROM logs WHERE process_uuid = 'pid:${process.pid}:retired'`);
  }

  console.log('test-session-finder-daemon: PASS');
} finally {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(root, { recursive: true, force: true });
}
