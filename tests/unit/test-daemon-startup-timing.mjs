import assert from 'node:assert/strict';
import { DaemonLedger, mapConnectionsToClients, reviveLedgerSnapshot } from '../../dist/collectors/codex-daemon.js';

// Three closely spaced launches. Initialisation preceded the TUI lines by
// 1326, 1477 and 43 ms. The explicit startup selections followed by 120/49/54 ms.
const epoch = Date.UTC(2026, 11, 19);
const clients = [0, 3000, 7000].map((offset, i) => ({ pid: String(41 + i), startMs: epoch + offset }));
const ledger = new DaemonLedger('500');
let rowId = 0;
for (const [i, [first, connect, selection]] of [[1368, 2694, 2814], [4717, 6194, 6243], [8000, 8043, 8097]].entries()) {
  const request = (method, id, offset, threadId = '') => ({
    id: ++rowId, tsMs: epoch + offset, processUuid: 'pid:500:daemon', threadId,
    body: `app_server.request{rpc.method="${method}" rpc.request_id=${id} app_server.connection_id=${i} app_server.client_name="codex-tui"}`,
  });
  ledger.ingest([
    request('initialize', 0, first),
    { id: ++rowId, tsMs: epoch + connect, processUuid: `pid:${clients[i].pid}:client`, threadId: '', body: 'connected app-server' },
    request('thread/start', `startup-thread-start-${i}`, selection, 'task-' + i),
    request('turn/start', 30, selection + 12, 'task-' + i),
  ]);
}
const expected = new Map([['41', 0], ['42', 1], ['43', 2]]);
const pair = book => mapConnectionsToClients(clients, book.connections, book.connectedAtMs, epoch + 10_000);
assert.deepEqual(pair(ledger), expected);
const restored = new DaemonLedger('500');
restored.processUuid = ledger.processUuid;
assert.equal(restored.merge(reviveLedgerSnapshot(JSON.parse(JSON.stringify(ledger.snapshot())))), true);
assert.deepEqual(pair(restored), expected, 'compaction and shared snapshots preserve initial timing');
restored.prune(epoch + 2 * 86400000, new Set([0, 1, 2]));
assert.deepEqual(restored.connectedAtMs, ledger.connectedAtMs, 'quiet live clients retain startup evidence');
const first = restored.connections.get(0);
first.initial.requestId = '22';
restored.connections.get(1).initial.requestId = '22';
assert.equal(pair(restored).has('41'), false, 'a regular /new cannot act as a startup clock');
first.initial.requestId = 'startup-thread-start-0';
restored.connections.get(1).initial.requestId = 'startup-thread-start-1';
restored.connectedAtMs.set('99', first.firstMs);
assert.equal(pair(restored).has('41'), false, 'even a departed competing client prevents claiming this connection');
restored.connectedAtMs.delete('99');
for (const owner of [null, { pid: '41', startMs: epoch - 5000 }, { pid: '80', startMs: epoch }]) {
  first.owner = owner;
  assert.equal(pair(restored).has('41'), false, 'startup evidence cannot override a different process generation');
}
const late = new DaemonLedger('500');
const threadId = '019fffff-0000-7000-8000-000000000001';
const response = request => ({
  id: ++rowId, tsMs: epoch + rowId, processUuid: 'pid:500:daemon', threadId,
  target: 'codex_app_server::outgoing_message',
  body: `composing running thread resume response thread_id=${threadId} request_id=ConnectionRequestId { connection_id: ConnectionId(5), request_id: Number(${request}) }`,
});
late.ingest([{
  id: ++rowId, tsMs: epoch + rowId, processUuid: 'pid:500:daemon', threadId: '',
  target: 'codex_app_server::outgoing_message',
  body: 'app_server.request{rpc.method="thread/start" rpc.request_id=32 app_server.connection_id=5 app_server.client_name="codex-tui"}: app-server event: thread/started',
}, response(31)]);
assert.equal(late.connections.get(5).events.at(-1).threadId, null, 'a late response cannot undo /clear');
late.ingest([response(33)]);
assert.equal(late.connections.get(5).events.at(-1).threadId, threadId, 'a later explicit resume still wins');
console.log('test-daemon-startup-timing: PASS');
