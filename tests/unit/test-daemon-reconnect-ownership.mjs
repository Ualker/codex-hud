import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DaemonLedger, mapConnectionsToClients, mapReconnectedClients, reviveLedgerSnapshot } from '../../dist/collectors/codex-daemon.js';
import { SessionFinder } from '../../dist/collectors/session-finder.js';

const start = 1_800_000_000_000;
const next = start + 43 * 3_600_000;
const clients = Array.from({ length: 7 }, (_, index) => ({
  pid: String(100 + index), startMs: start + index * 5_000,
}));
const roots = clients.map((_, i) => `root-${i}`);
const order = [3, 7, 6, 4, 5, 2, 1];
const first = new DaemonLedger('200');
function selection(book, id, at, method, thread, request) {
  book.ingest([{ id: book.lastRowId + 1, tsMs: at, threadId: thread, processUuid: `pid:${book.daemonPid}:native`,
    body: `app_server.request{rpc.method="${method}" rpc.request_id=${request} app_server.connection_id=${id} app_server.client_name="codex-tui"}: handled` }]);
}
function cold(book) {
  const other = new DaemonLedger(book.daemonPid);
  other.processUuid = book.processUuid;
  other.merge(reviveLedgerSnapshot(JSON.parse(JSON.stringify(book.snapshot()))));
  return other;
}
for (const [i, client] of clients.entries()) {
  if (i > 0) first.connectedAtMs.set(client.pid, client.startMs + 200);
  selection(first, 80 + i, client.startMs + 300, 'thread/start', roots[i], 1);
}
const current = new DaemonLedger('201');
for (const [i, cid] of order.entries()) {
  selection(current, cid, next + 1000, 'thread/resume', roots[i], 5);
  selection(current, cid, next + 40_000, 'turn/start', roots[i], 7);
}
selection(current, order[2], next + 50_000, 'thread/start', 'new-root', 8);

const witness = new Map([[clients[0].pid, new Set([roots[0]])]]);
const selector = new SessionFinder();
selector.threadFactsCache.annotate = async (_, candidates) => candidates.map(({ threadId }) => ({
  auxiliary: threadId === 'child' ? 'subagent' : threadId === 'attached' ? 'tui_side_chat' : undefined,
  rank: threadId === 'side' ? 0 : 2,
}));
const pair = (previous, book = current, items = clients, at = next, evidence = witness) =>
  mapReconnectedClients(items, book.connections, previous, at, events => selector.selectConnectionEvent(events), evidence);
const expected = new Map(clients.map((client, i) => [client.pid, order[i]]));
assert.equal((await pair([cold(first)], current, clients, next, new Map())).size, 6,
  'a missing connect line cannot claim the last remaining connection');
assert.deepEqual(await pair([cold(first)]), expected, 'seven reordered, simultaneous resumes with one legacy TUI transcript');
const withSide = cold(first);
selection(withSide, 80, start + 10_000, 'thread/fork', 'side', 2);
selection(withSide, 80, start + 11_000, 'turn/start', 'side', 3);
selection(withSide, 81, start + 15_000, 'thread/fork', 'child', 2);
selection(withSide, 82, start + 15_000, 'thread/fork', 'attached', 2);
selection(withSide, 82, start + 16_000, 'turn/start', 'attached', 3);
assert.deepEqual(await pair([cold(withSide)]), expected,
  'both transcript and exact reconnects follow the same root after a transient side turn or child');
selection(withSide, 80, start + 12_000, 'thread/fork', 'saved-fork', 4);
assert.equal((await pair([cold(withSide)])).has(clients[0].pid), false,
  'a persisted fork supersedes the old root even when an old transcript mentions it');
assert.equal(cold(current).connections.get(order[2]).initial.threadId, roots[2],
  'the reconnect anchor survives a turn that compacts its resume and a later /new');
assert.equal(current.connections.get(order[2]).events.at(-1).threadId, 'new-root');
const reused = [{ ...clients[0], startMs: clients[0].startMs + 1000 }, ...clients.slice(1)];
assert.equal((await pair([first], current, reused)).has(clients[0].pid), false, 'old selection predates reused PID');

current.pairOwners(clients, expected, new Set());
const restored = cold(current);
assert.deepEqual(mapConnectionsToClients(clients, restored.connections, new Map(), next + 60_000,
  undefined, { daemonStartedAtMs: next }), expected, 'a later HUD can use the current generation after log rotation');
const third = new DaemonLedger('202');
const again = next + 120_000;
for (const [i, cid] of order.entries()) selection(third, 10 + i, again + 2000, 'thread/resume',
  current.connections.get(cid).events.at(-1).threadId, 5);
const latest = await pair([first, restored], third, clients, again);
assert.deepEqual(latest, new Map(clients.map((client, i) => [client.pid, 10 + i])),
  'a later generation carries its proved /new through a second daemon restart');
selection(third, 99, again + 2000, 'thread/resume', roots[0], 5);
assert.equal((await pair([restored], third, clients, again)).has(clients[0].pid), false, 'duplicate resume is ambiguous');
const manual = new DaemonLedger('203');
selection(manual, 3, again + 600_000, 'thread/resume', roots[0], 9);
assert.equal((await pair([restored], manual, clients, again)).size, 0, 'late first request is a manual resume');

// Ingestion can advance during an async metadata lookup. Only the cursor
// paired with the events that actually selected the visible root may escape.
const finder = new SessionFinder();
const link = { ledger: current, processUuid: current.processUuid, connectionId: order[2] };
let resume;
finder.threadFactsCache.annotate = async () => {
  await new Promise(resolve => { resume = resolve; });
  return [{ rank: 2 }];
};
const rowId = current.lastRowId;
const pending = finder.connectionBinding(link);
selection(current, order[2], next + 70_000, 'thread/start', 'newer', 10);
resume();
assert.equal((await pending).threadId, 'new-root');
finder.daemonLink = link;
finder.currentSession = { sessionId: 'new-root' };
assert.equal(finder.getDiagnostics().daemonLogRowId, rowId);
finder.currentSession = { sessionId: 'newer' };
assert.equal(finder.getDiagnostics().daemonLogRowId, undefined, 'a new display cannot borrow the previous cursor');

{
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-unloaded-resume-'));
  const saved = process.env.CODEX_HOME;
  try {
    process.env.CODEX_HOME = temp;
    const locks = path.join(temp, 'thread-writer-locks');
    fs.mkdirSync(locks);
    fs.writeFileSync(path.join(locks, '.coordination.lock'), '');
    const thread = '018f0000-0000-7000-8000-000000000001';
    const book = new DaemonLedger('56');
    book.scope = 'daemon';
    selection(book, 4, next, 'thread/resume', thread, 5);
    const owner = { ledger: book, processUuid: book.processUuid, connectionId: 4 };
    finder.threadFactsCache.annotate = async () => [{ rank: 2 }];
    assert.equal((await finder.connectionBinding(owner)).threadId, null,
      'a pruned /new cannot restore an unloaded old resume, even without a daemon restart');
    fs.writeFileSync(path.join(locks, thread + '.lock'), '');
    assert.equal((await finder.connectionBinding(owner)).threadId, thread, 'a sibling with its own loaded root still resolves');
    fs.unlinkSync(path.join(locks, thread + '.lock'));
    assert.equal((await finder.connectionBinding(owner)).threadId, null, 'the last loaded thread can be retired');
    fs.unlinkSync(path.join(locks, '.coordination.lock'));
    assert.equal((await finder.connectionBinding(owner)).threadId, thread, 'older installations have no native lock evidence');
  } finally {
    if (saved === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = saved;
    fs.rmSync(temp, {recursive: true, force: true});
  }
}
console.log('test-daemon-reconnect-ownership: PASS');
