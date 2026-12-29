import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { AgentActivityCollector } from '../../dist/collectors/agent-activity.js';
import { deriveAgentActivity } from '../../dist/collectors/agent-lifecycle.js';
import { makeAgentTestRoot, cleanupAgentTestRoot, canonicalSessionMeta, taskStarted, taskComplete,
  legacyAgentStart, rolloutSessionFile } from '../helpers/agent-rollout-fixture.mjs';
import path from 'node:path';
import { freezeFileRevision } from '../helpers/frozen-file-revision.mjs';

const root = makeAgentTestRoot();
const rootId = '10000000-0000-7000-8000-000000000001';
const childId = '10000000-0000-7000-8000-000000000002';
const now = Math.floor(Date.now() / 1000) * 1000;
const timestamp = new Date(now).toISOString();
const encode = records => records.map(JSON.stringify).join('\n') + '\n';
const main = path.join(root, 'root.jsonl'), child = path.join(root, 'child.jsonl');
const agentPath = '/root/review';
const rootRecords = [canonicalSessionMeta({ id: rootId, timestamp }), taskStarted({ turnId: 'root-turn', timestamp, startedAt: now / 1000 }),
  legacyAgentStart({ childThreadId: childId, agentPath, timestamp, occurredAtMs: now })];
const meta = canonicalSessionMeta({ id: childId, timestamp, parentThreadId: rootId, agentPath,
  source: { subagent: { thread_spawn: { parent_thread_id: rootId, depth: 1, agent_path: agentPath } } } });
const started = taskStarted({ turnId: 'child-turn', timestamp, startedAt: now / 1000 });
const done = encode([meta, started, taskComplete({ turnId: 'child-turn', timestamp, completedAt: now / 1000 + 1 })]);
const running = encode([meta, started, { timestamp, type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'padding'.repeat(100) }] } }]);
const create = options => {
  const collector = new AgentActivityCollector({ inactivityTimeoutMs: 900000,
    resolveRollout: id => id === childId ? rolloutSessionFile(child, childId) : null, logError: () => {}, ...options });
  collector.setRootSession(rolloutSessionFile(main, rootId));
  return collector;
};
function countReads(file) {
  const original = fsp.open;
  let bytes = 0;
  fsp.open = async (...args) => {
    const handle = await original(...args);
    if (args[0] === file) {
      const read = handle.read.bind(handle);
      handle.read = async (...parameters) => {
        const result = await read(...parameters);
        bytes += result.bytesRead;
        return result;
      };
    }
    return handle;
  };
  syncBuiltinESMExports();
  return {
    bytes: () => bytes,
    restore() { fsp.open = original; syncBuiltinESMExports(); },
  };
}
try {
  fs.writeFileSync(main, encode(rootRecords));
  fs.writeFileSync(child, running);
  const collector = create();
  assert.equal((await collector.collect(now + 1000)).rows[0].status, 'running');
  fs.writeFileSync(`${child}.next`, done + ' '.repeat(Buffer.byteLength(running) - Buffer.byteLength(done)));
  fs.renameSync(`${child}.next`, child);
  assert.deepEqual(await collector.collect(now + 2000), await create().collect(now + 2000), 'same-size replacement matches a cold reader');
  fs.writeFileSync(child, done);
  assert.equal((await collector.collect(now + 3000)).visibleAgentCount, 0, 'truncation rebuilds the lifecycle');
  fs.writeFileSync(child, running.replace(childId, '20000000-0000-7000-8000-000000000002'));
  assert.equal((await collector.collect(now + 4000)).rows[0].status, 'tracking-error', 'a replacement must validate its identity');
  fs.writeFileSync(child, running);
  assert.equal((await collector.collect(now + 20000)).rows[0].status, 'running', 'valid replacement recovers after backoff');

  fs.writeFileSync(child, done + ' '.repeat(running.length + 500));
  assert.deepEqual(await collector.collect(now + 21000), await create().collect(now + 21000), 'growing same-inode rewrite matches a cold tree');

  fs.writeFileSync(child, done);
  const idle = create({ idleCheckIntervalMs: 5000 });
  assert.equal((await idle.collect(now + 30000)).visibleAgentCount, 0);
  fs.appendFileSync(child, encode([taskStarted({ turnId: 'resumed', timestamp, startedAt: now / 1000 + 31 })]));
  assert.equal((await idle.collect(now + 31000)).visibleAgentCount, 0, 'idle fallback is throttled');
  assert.equal(idle.noteRolloutChanged(child), true);
  assert.equal((await idle.collect(now + 31001)).rows[0].status, 'running', 'a watcher event wakes an idle child immediately');
  fs.appendFileSync(child, encode([taskComplete({ turnId: 'resumed', timestamp, completedAt: now / 1000 + 32 })]));
  await idle.collect(now + 32000);
  fs.appendFileSync(child, encode([taskStarted({ turnId: 'fallback', timestamp, startedAt: now / 1000 + 33 })]));
  assert.equal((await idle.collect(now + 38000)).rows[0].status, 'running', 'a missed event still has a bounded fallback');

  // A watcher can coalesce a rapid restart with the preceding completion.
  fs.writeFileSync(child, encode([meta, started]));
  const burst = create({ idleCheckIntervalMs: 5000, inactivityTimeoutMs: 3000 });
  assert.equal((await burst.collect(now)).visibleAgentCount, 1);
  fs.appendFileSync(child, encode([taskComplete({ turnId: 'child-turn',
    timestamp: new Date(now + 100).toISOString(), completedAt: now / 1000 })]));
  burst.noteRolloutChanged(child);
  assert.equal((await burst.collect(now + 100)).visibleAgentCount, 0);
  fs.appendFileSync(child, encode([taskStarted({ turnId: 'quick-followup',
    timestamp: new Date(now + 140).toISOString(), startedAt: now / 1000 })]));
  assert.equal((await burst.collect(now + 1100)).visibleAgentCount, 1,
    'a coalesced follow-up must be visible before its running inactivity timeout');

  fs.writeFileSync(main, encode(rootRecords.slice(0, 2)));
  assert.equal((await collector.collect(now + 40000)).visibleAgentCount, 0, 'root replacement discards the previous tree');

  fs.writeFileSync(main, encode(rootRecords));
  fs.writeFileSync(child, running);
  const frozenChild = create();
  assert.equal((await frozenChild.collect(now + 41000)).visibleAgentCount, 1);
  const restoreChild = freezeFileRevision(child);
  try {
    fs.writeFileSync(child, done + ' '.repeat(running.length - done.length));
    assert.deepEqual(await frozenChild.collect(now + 42000), await create().collect(now + 42000),
      'unchanged child stat metadata cannot hide rewritten lifecycle events');
  } finally { restoreChild(); }

  fs.writeFileSync(child, running);
  const frozenRoot = create();
  assert.equal((await frozenRoot.collect(now + 43000)).visibleAgentCount, 1);
  const restoreRoot = freezeFileRevision(main);
  try {
    const reduced = encode(rootRecords.slice(0, 2));
    fs.writeFileSync(main, reduced + ' '.repeat(encode(rootRecords).length - reduced.length));
    assert.equal((await frozenRoot.collect(now + 44000)).visibleAgentCount, 0,
      'unchanged root stat metadata cannot retain removed agents');
  } finally { restoreRoot(); }

  // A rejected append must not turn every poll into a replay of the valid
  // 8 MiB prefix. Place the broken line outside both file-version samples.
  const filler = encode([{ type: 'padding', payload: 'x'.repeat(8192) }]);
  const validSpawn = encode([rootRecords[2]]);
  for (const [invalid, repair, message] of [
    ['{bad}\n', '{   }\n', /Invalid JSONL record at byte/],
    [validSpawn.replace('/root/review', '/root/revie/'), validSpawn, /agentPath leaf.*at byte/],
  ]) {
    fs.writeFileSync(main, encode(rootRecords.slice(0, 2)) + filler.repeat(1024));
    const healthyBytes = fs.statSync(main).size;
    const afterError = create();
    await afterError.collect();
    fs.appendFileSync(main, invalid + encode([rootRecords[2]]) + filler);
    const restoreFailure = freezeFileRevision(main);
    const reads = countReads(main);
    try {
      await assert.rejects(afterError.collect(), { code: 'JSONL_INVALID', message });
      const initialBytes = reads.bytes();
      for (let retry = 0; retry < 3; retry++) {
        await assert.rejects(afterError.collect(), { code: 'JSONL_INVALID', message });
      }
      assert.equal(reads.bytes() - initialBytes, 3 * (1 + Buffer.byteLength(invalid)),
        'three retries only read the broken record and its delimiters');
      assert.equal(Buffer.byteLength(invalid), Buffer.byteLength(repair));
      const handle = fs.openSync(main, 'r+');
      try { fs.writeSync(handle, Buffer.from(repair), 0, Buffer.byteLength(repair), healthyBytes); }
      finally { fs.closeSync(handle); }
      assert.equal((await afterError.collect(now + 45000)).visibleAgentCount, 1,
        'an equal-length repair in the middle of a frozen revision commits the previously rejected batch');
    } finally {
      reads.restore();
      restoreFailure();
    }
  }
  fs.writeFileSync(main, encode(rootRecords));
  const childPrefix = encode([meta, started]) + encode([{ timestamp, type: 'padding', text: 'x'.repeat(8192) }]).repeat(1024);
  const childTurn = encode([taskStarted({ timestamp, turnId: 'q', startedAt: now / 1000 })]);
  const badTurn = childTurn.replace('"turn_id":"q"', '"turn_id":" "');
  fs.writeFileSync(child, childPrefix + badTurn + encode([{ timestamp, type: 'padding', text: 'y'.repeat(8192) }]));
  const tree = create();
  const restoreChildFailure = freezeFileRevision(child);
  const childReads = countReads(child);
  try {
    const status = async ms => (await tree.collect(ms)).rows.find(row => row.threadId === childId)?.status;
    assert.equal(await status(now), 'tracking-error');
    const initialBytes = childReads.bytes();
    assert.equal(await status(now + 30_000), 'tracking-error');
    assert.equal(childReads.bytes() - initialBytes, Buffer.byteLength(badTurn) + 1);
    const fd = fs.openSync(child, 'r+');
    try { fs.writeSync(fd, Buffer.from(childTurn), 0, Buffer.byteLength(childTurn), Buffer.byteLength(childPrefix)); }
    finally { fs.closeSync(fd); }
    assert.equal(await status(now + 60_000), 'running');
  } finally {
    childReads.restore();
    restoreChildFailure();
  }
  // The copied prefix can begin more than 1024 turns before the fork. Its
  // first spawn belongs to the source, even before the fork starts work.
  const source = path.join(root, 'source.jsonl');
  const sourceId = '10000000-0000-7000-8000-000000000003';
  const inherited = Array.from({ length: 1025 }, (_, index) =>
    taskStarted({ turnId: 'source-' + index, timestamp, startedAt: now / 1000 }));
  inherited.splice(1, 0, legacyAgentStart({ childThreadId: 'copied', timestamp }));
  fs.writeFileSync(source, encode([canonicalSessionMeta({ id: sourceId, timestamp }), ...inherited]));
  fs.writeFileSync(main, encode([canonicalSessionMeta({ id: rootId, timestamp, forkedFromId: sourceId }), ...inherited]));
  const resolved = [];
  const fork = create({ resolveRollout(id) {
    resolved.push(id);
    return id === sourceId ? rolloutSessionFile(source, id) : id === childId ? rolloutSessionFile(child, id) : null;
  } });
  const reads = countReads(main);
  try {
    const pending = await fork.collect(now);
    assert.equal(pending.rootTrackingError, false, 'a fork can have valid ancestry before receiving work');
    assert.deepEqual(pending.rows, []);
    assert.deepEqual(resolved, [sourceId]);
    const firstRead = reads.bytes();
    await fork.collect(now + 1000);
    assert.equal(reads.bytes(), firstRead, 'a pending fork does not replay its inherited prefix');

    const turnStarted = turnId => ({ timestamp, type: 'event_msg',
      payload: { type: 'turn_started', turn_id: turnId, started_at: new Date(now - 3000).toISOString() } });
    fs.writeFileSync(child, encode([meta, ...inherited, turnStarted('child-local')]));
    const appended = encode([turnStarted('local'), rootRecords[2]]);
    fs.appendFileSync(main, appended);
    const active = await fork.collect(now + 2000);
    assert.deepEqual(resolved, [sourceId, childId], 'the copied child is never registered at either depth');
    assert.equal(reads.bytes() - firstRead, Buffer.byteLength(appended));
    assert.equal(active.rows[0].status, 'running');
    assert.equal(active.rows[0].elapsedStartedAt.getTime(), now - 3000, 'turn_started respects an RFC3339 start time');
    fs.appendFileSync(child, encode([taskComplete({ turnId: 'child-local', timestamp, completedAt: now / 1000 })]));
    assert.deepEqual((await fork.collect(now + 3000)).rows, []);
  } finally {
    reads.restore();
  }
  // A source replaced while we wait must be revalidated before the local
  // boundary is allowed to expose any of the fork's children.
  fs.writeFileSync(main, encode([canonicalSessionMeta({ id: rootId, timestamp, forkedFromId: sourceId }), ...inherited]));
  assert.equal((await fork.collect(now + 4000)).rootTrackingError, false);
  fs.writeFileSync(source, encode([canonicalSessionMeta({ id: childId, timestamp })]));
  fs.appendFileSync(main, encode(rootRecords.slice(1)));
  assert.equal((await fork.collect(now + 5000)).rootTrackingError, true);
  fs.writeFileSync(source, encode([canonicalSessionMeta({ id: sourceId, timestamp }), ...inherited]));
  assert.equal((await fork.collect(now + 6000)).rootTrackingError, false);
  const healthy = fs.readFileSync(source);
  fs.appendFileSync(source, 'x'.repeat(8 * 1024 * 1024) + '\n');
  const damaged = create({ resolveRollout: id => id === sourceId ? rolloutSessionFile(source, id) : null });
  const sourceReads = countReads(source);
  try {
    assert.equal((await damaged.collect(now)).rootTrackingError, true);
    const first = sourceReads.bytes();
    assert.ok(first > 8 * 1024 * 1024);
    for (let i = 1; i <= 5; i++) assert.equal((await damaged.collect(now + i * 100)).rootTrackingError, true);
    assert.equal(sourceReads.bytes(), first, 'no repeated scan of a damaged fork between retries');
    assert.equal((await damaged.collect(now + 1000)).rootTrackingError, true);
    const retry = sourceReads.bytes();
    assert.equal((await damaged.collect(now + 2100)).rootTrackingError, true);
    assert.equal(sourceReads.bytes(), retry, 'second backoff doubles');
    fs.writeFileSync(source, healthy);
    assert.equal((await damaged.collect(now + 2101)).rootTrackingError, false, 'a repaired source bypasses backoff');
  } finally { sourceReads.restore(); }

  const birth = now - 10 * 86400_000;
  fs.writeFileSync(main, encode([...rootRecords.slice(0,2),
    legacyAgentStart({ childThreadId: childId, agentPath, timestamp: new Date(birth).toISOString(), occurredAtMs: birth })]));
  fs.writeFileSync(child, running);
  let location = child;
  const locate = { resolveRollout: (id, since) => id === childId && since <= birth ? rolloutSessionFile(location, id) : null };
  const restored = create(locate);
  assert.equal((await restored.collect(now)).rows[0].status, 'running');
  location = path.join(root, 'restored.jsonl');
  fs.renameSync(child, location);
  const afterMove = await restored.collect(now + 10);
  assert.equal(afterMove.rows[0].status, 'running', 'archive lookup uses birth, not the most recent turn');
  assert.deepEqual(afterMove, await create(locate).collect(now + 10));

  const cycle = { threadId: rootId, parentThreadId: rootId, lifecycle: 'starting', startedAtMs: now };
  assert.deepEqual(deriveAgentActivity({ nodes: [cycle], rootThreadId: rootId, nowMs: now, inactivityTimeoutMs: 1000 }).rows, []);
  fs.writeFileSync(main, encode([...rootRecords.slice(0,2), legacyAgentStart({ childThreadId: rootId, timestamp })]));
  assert.deepEqual((await create().collect(now)).rows, [], 'a malformed self reference is never tracked');
  console.log('test-agent-file-generations: PASS');
} finally { cleanupAgentTestRoot(root); }
