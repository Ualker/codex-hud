import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { AgentActivityCollector } from '../../dist/collectors/agent-activity.js';
import { syncInputStats } from '../../dist/utils/regular-file.js';
import { makeAgentTestRoot, cleanupAgentTestRoot, canonicalSessionMeta, taskStarted,
  legacyAgentStart, paginatedAgentStart, rolloutSessionFile } from '../helpers/agent-rollout-fixture.mjs';

const dir = makeAgentTestRoot();
const root = path.join(dir, 'parent.jsonl');
const child = id => path.join(dir, id + '.jsonl');
const start = Date.parse('2026-11-06T12:00:00Z');
const timestamp = offset => new Date(start + offset).toISOString();
const encode = records => records.map(r => JSON.stringify(r) + '\n').join('');
const meta = id => canonicalSessionMeta({ id, timestamp: timestamp(0), parentThreadId: 'parent',
  source: { subagent: { thread_spawn: { parent_thread_id: 'parent', depth: 1, agent_path: '/root/' + id } } } });
const event = (id, kind = 'started', offset = 0, factory = legacyAgentStart) =>
  factory({ childThreadId: id, agentPath: '/root/' + id, kind, eventId: id + '-' + kind,
    occurredAtMs: start + offset, timestamp: timestamp(offset) });
const turn = (turnId, offset) => taskStarted({ turnId, startedAt: (start + offset) / 1000, timestamp: timestamp(offset) });
const create = () => {
  const collector = new AgentActivityCollector({ inactivityTimeoutMs: 3000, idleCheckIntervalMs: 5000,
    resolveRollout: id => rolloutSessionFile(child(id), id), logError: message => assert.fail(message) });
  collector.setRootSession(rolloutSessionFile(root, 'parent'));
  return collector;
};

try {
  const parent = canonicalSessionMeta({ id: 'parent', timestamp: timestamp(0) });
  fs.writeFileSync(root, encode([parent, event('one'), event('two'), event('three')]));
  for (const id of ['one', 'two', 'three']) fs.writeFileSync(child(id), encode([meta(id)]));
  const collector = create();
  assert.equal((await collector.collect(start + 10_000)).activeAgentCount, 3, 'running timeout does not hide new agents');
  fs.appendFileSync(child('two'), encode([turn('actual', 10_000)]));
  fs.appendFileSync(root, encode([event('one', 'completed', 10_001, paginatedAgentStart),
    event('two', 'completed', 10_002), event('three', 'interrupted', -1000)]));
  const poll = await collector.collect(start + 10_003);
  assert.deepEqual(poll.rows.map(r => [r.threadId, r.status]), [['two', 'running'], ['three', 'starting']],
    'a parent can end a pending start, never a real local turn or a later spawn');
  assert.deepEqual(await create().collect(start + 10_003), poll);
  assert.equal((await collector.collect(start + 119_999)).activeAgentCount, 1);
  assert.equal((await collector.collect(start + 120_000)).visibleAgentCount, 0);
  fs.appendFileSync(child('one'), encode([turn('later', 121_000)]));
  assert.equal(collector.noteRolloutChanged(child('one')), true);
  assert.equal((await collector.collect(start + 121_000)).rows[0].status, 'running');
  // A replacement with no committed header is pending, not evidence that
  // the previous tree is still active or that the new file is corrupt.
  for (const prefix of ['', '{"type"', JSON.stringify(parent)]) {
    fs.writeFileSync(root, prefix);
    const pending = await collector.collect(start + 121_001);
    assert.equal(pending.rootTrackingError, false);
    assert.equal(pending.visibleAgentCount, 0);
    assert.deepEqual(collector.getTrackedRolloutPaths(), []);
  }
  fs.appendFileSync(root, '\n' + encode([event('one')]));
  assert.equal((await collector.collect(start + 121_002)).rows[0].status, 'running');

  fs.writeFileSync(root, encode([parent, event('pending')]));
  fs.writeFileSync(child('pending'), '');
  const fresh = create();
  assert.equal((await fresh.collect(start)).rows[0].status, 'starting');
  assert.deepEqual(fresh.getTrackedRolloutPaths(), [child('pending')]);
  fs.appendFileSync(child('pending'), JSON.stringify(meta('pending')));
  assert.equal((await fresh.collect(start + 1)).rows[0].status, 'starting');
  fs.appendFileSync(child('pending'), '\n' + encode([turn('first', 1000)]));
  assert.equal((await fresh.collect(start + 1000)).rows[0].status, 'running');

  const ids = Array.from({ length: 25 }, (_, i) => 'task-' + i);
  fs.writeFileSync(root, encode([parent, ...ids.map(id => event(id))]));
  const old = start + 2 * 86400_000;
  for (const running of [false, true]) {
    for (const id of ids) fs.writeFileSync(child(id), encode([meta(id), ...(running ? [turn('past', 1000)] : [])]));
    const stale = create();
    assert.equal((await stale.collect(old)).activeAgentCount, 0);
    const before = syncInputStats().syncOpens;
    for (let i = 1; i <= 10; i++) await stale.collect(old + 50 * i);
    const opens = syncInputStats().syncOpens - before;
    assert.equal(opens, 10, 'only the parent is opened between fallback checks');
    fs.appendFileSync(child(ids[0]), encode([turn('resumed', old - start + 5000)]));
    assert.equal((await stale.collect(old + 5000)).activeAgentCount, 1, 'a missed watch is recovered on the next check');
  }
  console.log('test-agent-startup-expiry: PASS (terminal hints, wake, idle opens, missed events)');
} finally { cleanupAgentTestRoot(dir); }
