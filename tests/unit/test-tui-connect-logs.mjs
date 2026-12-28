import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { SessionFinder } from '../../dist/collectors/session-finder.js';
import { mapConnectionsToClients } from '../../dist/collectors/codex-daemon.js';
import { readCodexInvocation } from '../../dist/collectors/runtime-hooks.js';
import { readTuiConnectTimes } from '../../dist/collectors/tui-connect-logs.js';
import { releaseIdleSqliteWorker } from '../../dist/collectors/sqlite.js';
import { executeSql } from '../helpers/sqlite.mjs';

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hud-tui-')));
const dir = path.join(home, 'log', 'tui');
const file = () => path.join(dir, randomUUID() + '.1.log');
const saved = { ...process.env };
const handles = [];
const hold = (name, mode = 'a') => {
  const fd = fs.openSync(name, mode);
  handles.push(fd);
  return fd;
};
const start = Date.now() - 60_000;
const connect = ms => new Date(start + ms).toISOString().replace('Z', '137Z') +
  ' DEBUG connected app-server platform has_platform_family=true has_platform_os=true\n';
const frame = (ms, duration, bootstrap) => new Date(start + ms).toISOString().replace('Z', '137Z') +
  `  INFO tui startup initial frame scheduled duration_ms=${duration} bootstrap_ms=${bootstrap}` +
  ' thread_and_widget_ms=79 initial_session_ms=1 event_stream_ms=0\n';
const pid = String(process.pid);
const daemon = '710000';
const successor = '710001';
const a = randomUUID(), b = randomUUID();
const db = path.join(home, 'logs_2.sqlite');
let child;
try {
  process.env.HOME = process.env.CODEX_HOME = home;
  process.env.XDG_STATE_HOME = path.join(home, 'state');
  fs.mkdirSync(dir, { recursive: true });
  assert.equal(readCodexInvocation(`codex --cd /tmp --sandbox danger-full-access resume ${a}`).resumeId, a);
  for (const prefix of ['codex ask about resume', 'codex -- resume', 'codex resume --last', 'codex -m resume']) {
    assert.equal(readCodexInvocation(prefix + ' ' + a).resumeId, undefined);
  }
  for (const args of ['', ' --last', ' --all', ' --all --last', ' --include-non-interactive']) {
    assert.equal(readCodexInvocation('codex --remote unix:// resume' + args).resumeId, null);
  }
  for (const args of ['resume --last prompt', 'resume named', 'resume --invalid', 'ask about resume', '-- resume']) {
    assert.equal(readCodexInvocation('codex ' + args).resumeId, undefined);
  }
  const slow = new Map([[5, { firstMs: start + 100, client: 'codex-tui', events: [{}],
    initial: { method: 'thread/resume', atMs: start + 2820, threadId: a } }]]);
  const exact = (id, lines) => mapConnectionsToClients([{ pid, startMs: start, resumeId: id }],
    slow, new Map(lines), Date.now(), undefined, { daemonStartedAtMs: undefined });
  assert.equal(exact(a, []).size, 0, 'argv alone is never ownership evidence');
  assert.equal(exact(b, [[pid, start + 2800]]).size, 0, 'a different resume is not a startup clock');
  assert.equal(exact(a, [[pid, start + 2800], ['9', start + 100]]).size, 0, 'a competing line vetoes a match');
  assert.equal(exact(a, [[pid, start + 2800]]).get(pid), 5);
  // Real process-owned writers on both Darwin and Linux. A stale file, a
  // reader, and a same-name file in another home must not vote in pairing.
  const stray = file();
  fs.writeFileSync(stray, connect(6000));
  hold(stray, 'r');
  const first = file();
  hold(path.join(home, path.basename(first)));
  const fd = hold(first);
  fs.writeSync(fd, '2026-12-23T01:02:00.000000Z INFO quoted ' + connect(6000) + connect(2800));
  const second = file();
  fs.writeFileSync(second, connect(6000));
  child = spawn(process.execPath, ['-e', `
    require('node:fs').openSync(process.argv[1], 'a');
    process.stdout.write('ready');
    process.stdin.resume();
  `, second], { stdio: ['pipe', 'pipe', 'inherit'] });
  await once(child.stdout, 'data');
  const other = String(child.pid);
  const clients = [pid, other];
  const births = new Map([[pid, start], [other, start + 3500],
    [daemon, start - 1000], [successor, start + 20_000]]);
  const tree = { tuiPids: clients, daemonPids: [daemon], resumeIds: new Map([[pid, a]]) };
  const resolve = (p, processes = tree) => new SessionFinder().findDaemonConnection(
    processes, p, new Set(), db, Date.now(), births);
  executeSql(db, `CREATE TABLE logs(id INTEGER PRIMARY KEY, ts INTEGER, ts_nanos INTEGER,
    level TEXT, target TEXT, feedback_log_body TEXT, thread_id TEXT, process_uuid TEXT);`);
  function request(server, cid, offset, method, thread) {
    const time = start + offset;
    const body = `app_server.request{rpc.method="${method}" rpc.request_id=11 app_server.connection_id=${cid} app_server.client_name="codex-tui"}`;
    executeSql(db, `INSERT INTO logs VALUES (NULL, ${Math.floor(time / 1000)}, ${(time % 1000) * 1e6},
      'INFO', 'codex_app_server::outgoing_message', '${body}', ${thread ? "'" + thread + "'" : 'NULL'}, 'pid:${server}:fixture');`);
  }
  request(daemon, 31, 100, 'account/read');
  request(daemon, 31, 2820, 'thread/resume', a);
  request(daemon, 37, 5980, 'thread/start', b);
  // Both clients are older than the new daemon. A cold lookup must recover
  // from the old logs even when no renderer published a predecessor snapshot.
  request(successor, 2, 21_000, 'thread/resume', a);
  request(successor, 1, 21_000, 'thread/resume', b);
  const cold = { ...tree, daemonPids: [successor] };
  const reconnected = await resolve(pid, cold);
  assert.equal(reconnected.connectionId, 2, 'recover the slow explicit resume after a daemon replacement');
  assert.equal((await resolve(other, cold)).connectionId, 1, 'simultaneous resumes have reordered connection IDs');
  const one = await resolve(pid);
  assert.equal(one.connectionId, 31);
  assert.equal(one.inferred, false, 'matching first resume proves the owner without increasing tolerance');
  assert.equal((await resolve(other)).connectionId, 37);
  assert.equal(one.ledger.connectedAtMs.get(pid), start + 2800.137);
  assert.equal(one.ledger.connectedAtMs.get(other), start + 6000.137);
  request(daemon, 31, 12_000, 'thread/start', b);
  const changed = await resolve(pid);
  assert.equal(changed.connectionId, 31);
  assert.equal(changed.ledger.connections.get(31).events.at(-1).threadId, b, 'resume argv cannot pin a later /new');

  // A new birth must invalidate the positive cache even if the old log
  // is still open. A new home has its own positive and negative entries.
  const read = (startMs = start) => readTuiConnectTimes([{ pid, startMs }]);
  assert.equal((await read(start + 4000)).size, 0, 'recycled PID cannot use a prior connection');
  const another = path.join(home, 'another');
  const rotated = path.join(another, 'log', 'tui', randomUUID());
  fs.mkdirSync(path.dirname(rotated), { recursive: true });
  process.env.CODEX_HOME = another;
  fs.writeFileSync(rotated + '.1.log', connect(5600) + frame(5700, 3600, 3500));
  hold(rotated + '.2.log');
  assert.equal((await read()).get(pid), start + 5600.137, 'cold recovery from an earlier segment of this writer');
  fs.unlinkSync(rotated + '.1.log');
  assert.equal((await read()).get(pid), start + 5600.137, 'confirmed timestamp survives rotation');
  const frames = new Map();
  const inspect = () => readTuiConnectTimes([{ pid, startMs: start, resumeId: null }], frames);
  await inspect();
  assert.deepEqual(frames.get(pid), { startedAt: start + 2100.137, connectedAt: start + 5600.137,
    frameAt: start + 5700.137 }, 'a verified frame survives rotation');
  frames.clear();
  for (const [i, text] of [
    connect(6000) + frame(6100, 2100, 100),
    frame(6100, 2100, 2000) + connect(6000),
    connect(6000) + frame(6100, 2100, 2000).trimEnd(),
    connect(6000) + 'quoted ' + frame(6100, 2100, 2000),
  ].entries()) {
    const bad = path.join(home, 'bad-' + i);
    fs.mkdirSync(path.join(bad, 'log', 'tui'), { recursive: true });
    process.env.CODEX_HOME = bad;
    const fd = hold(path.join(bad, 'log', 'tui', path.basename(first)));
    fs.writeSync(fd, text);
    assert.equal((await inspect()).get(pid), start + 6000.137);
    assert.equal(frames.size, 0, 'incomplete, inconsistent or quoted frame is not startup evidence');
  }
  const partial = path.join(home, 'partial');
  fs.mkdirSync(path.join(partial, 'log', 'tui'), { recursive: true });
  process.env.CODEX_HOME = partial;
  const pending = hold(path.join(partial, 'log', 'tui', path.basename(first)));
  fs.writeSync(pending, connect(6000).trimEnd());
  assert.equal((await read()).size, 0, 'wait for a complete line');
  fs.writeSync(pending, '\n');
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 4000;
    assert.equal((await read()).get(pid), start + 6000.137, 'a missing header is retried');
    fs.writeSync(pending, frame(6100, 2100, 2000));
    await inspect();
    assert.equal(frames.size, 0, 'bounded retries wait for the next probe');
    Date.now = () => realNow() + 8000;
    await inspect();
    assert.deepEqual(frames.get(pid), { startedAt: start + 4000.137, connectedAt: start + 6000.137,
      frameAt: start + 6100.137 }, 'the first frame may arrive after the connect line');
  } finally {
    Date.now = realNow;
  }
  hold(path.join(partial, 'log', 'tui', randomUUID() + '.1.log'));
  assert.equal((await read(start + 1)).size, 0, 'two writable logs cannot supply an unambiguous identity');
} finally {
  if (child) child.stdin.end();
  for (const fd of handles) fs.closeSync(fd);
  await releaseIdleSqliteWorker();
  for (const k in process.env) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
  fs.rmSync(home, { recursive: true, force: true });
}
console.log('test-tui-connect-logs: PASS');
