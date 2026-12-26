import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { AgentActivityCollector } from '../../dist/collectors/agent-activity.js';
import {
  makeAgentTestRoot, cleanupAgentTestRoot, canonicalSessionMeta, taskStarted,
  taskComplete, paginatedAgentStart, rolloutSessionFile,
} from '../helpers/agent-rollout-fixture.mjs';

const root = makeAgentTestRoot();
const main = path.join(root, 'main.jsonl');
const child = path.join(root, 'child.jsonl');
const base = Date.parse('2026-12-25T00:00:00Z');
const at = seconds => new Date(base + seconds * 1000).toISOString();
const start = (turnId, seconds) => taskStarted({ turnId, timestamp: at(seconds), startedAt: base / 1000 + seconds });
const end = (turnId, seconds) => taskComplete({ turnId, timestamp: at(seconds), completedAt: base / 1000 + seconds });
const line = record => JSON.stringify(record) + '\n';
const agentPath = '/root/review';
const collector = new AgentActivityCollector({
  inactivityTimeoutMs: 900000,
  resolveRollout: id => id === 'kid' ? rolloutSessionFile(child, id) : null,
});
const collect = seconds => collector.collect(base + seconds * 1000);

try {
  const rootMeta = canonicalSessionMeta({ id: 'root', timestamp: at(0) });
  const kidMeta = canonicalSessionMeta({ id: 'kid', parentThreadId: 'root', agentPath, timestamp: at(1),
    source: { subagent: { thread_spawn: { parent_thread_id: 'root', agent_path: agentPath } } } });
  const spawn = paginatedAgentStart({ childThreadId: 'kid', agentPath, timestamp: at(1), occurredAtMs: base + 1000 });
  const padding = line({ type: 'response_item', timestamp: at(3),
    payload: { type: 'function_call_output', output: 'x'.repeat(512 * 1024) } }).repeat(16);
  const rootData = line(rootMeta) + line(start('parent', 0)) + padding + line(spawn);
  fs.writeFileSync(main, rootData);
  collector.setRootSession(rolloutSessionFile(main, 'root'));
  const first = start('K', 2);
  fs.writeFileSync(child, line(kidMeta) + line(first) + padding);
  const parse = JSON.parse;
  let largest = 0;
  let activity;
  try {
    JSON.parse = (text, ...args) => {
      largest = Math.max(largest, text.length);
      return parse(text, ...args);
    };
    activity = await collect(4);
  } finally {
    JSON.parse = parse;
  }
  assert.ok(largest < 64 * 1024, 'large root and child payloads are decoded off the main thread');
  assert.equal(activity.rows[0].lastActivityAt.getTime(), base + 3000);
  assert.equal(activity.rows[0].elapsedStartedAt.getTime(), base + 2000);
  fs.appendFileSync(child, line(first));
  assert.equal((await collect(4)).rows[0].lastActivityAt.getTime(), base + 3000,
    'a replayed start cannot roll back the current activity clock');
  fs.appendFileSync(child, line(end('K', 5)) + line(first));
  assert.deepEqual((await collect(6)).rows, [], 'a replayed start cannot undo completion');
  fs.appendFileSync(child, line(start('B', 7)) + line(first) + line(end('K', 8)) + line({
    type: 'response_item', timestamp: at(8), payload: {
      type: 'message', internal_chat_message_metadata_passthrough: { turn_id: 'K' },
    },
  }));
  const active = await collect(9);
  assert.equal(active.rows[0].elapsedStartedAt.getTime(), base + 7000);
  assert.equal(active.rows[0].lastActivityAt.getTime(), base + 7000, 'late activity from K is ignored');
  fs.appendFileSync(child, line(end('B', 10)) + line(start('B', 11)));
  assert.equal((await collect(12)).rows[0].elapsedStartedAt.getTime(), base + 11000,
    'the same turn ID may restart later');
  fs.appendFileSync(child, line(end('B', 10)));
  assert.equal((await collect(12)).rows[0]?.status, 'running',
    'the replayed end of the previous instance must stay there');
  fs.appendFileSync(child, line({ ...end('B', 10), timestamp: at(12) }));
  assert.equal((await collect(12)).rows[0]?.status, 'running',
    'completed_at identifies a replay even in a new outer envelope');

  // A syntax error in an unrelated payload still rejects the exact batch.
  // The worker must keep byte offsets across multibyte text and blank lines.
  const prefix = rootData + '\n' + line({ type: 'other', text: '中文' });
  fs.writeFileSync(main, prefix + '{"type":"response_item","payload":"broken"\n' + padding);
  const error = { code: 'JSONL_INVALID', message: new RegExp('byte ' + Buffer.byteLength(prefix) + ':') };
  await assert.rejects(collect(13), error);
  fs.appendFileSync(child, line(end('B', 14)));
  await assert.rejects(collect(1814), error);
  fs.writeFileSync(main, rootData);
  assert.deepEqual((await collect(1815)).rows, []);

  // A worker cannot discard a bad first record or let a later JSON error
  // take precedence over an earlier semantic error in a started identity.
  fs.writeFileSync(main, '{}\n' + rootData);
  await assert.rejects(collect(1816), /first complete record must be canonical/);
  const invalidSpawn = structuredClone(spawn);
  invalidSpawn.payload.item.agent_path = '/root/';
  const beforeInvalid = line(rootMeta) + padding;
  fs.writeFileSync(main, beforeInvalid + line(invalidSpawn) + '{bad}\n');
  await assert.rejects(collect(1817), { code: 'JSONL_INVALID',
    message: new RegExp('agentPath leaf.*byte ' + Buffer.byteLength(beforeInvalid) + ':') });

  // Both root and fork source exceed the worker threshold. A terminal-only
  // physical turn in the source still identifies copied records in the fork.
  const source = path.join(root, 'source.jsonl');
  fs.writeFileSync(source, line(canonicalSessionMeta({ id: 'parent' })) + padding + line(end('copied', 1)));
  const forkMeta = canonicalSessionMeta({ id: 'root', timestamp: at(0), forkedFromId: 'parent' });
  fs.writeFileSync(main, line(forkMeta) + line(start('copied', 0)) + line(invalidSpawn) + padding);
  fs.writeFileSync(child, line(kidMeta) + line(start('copied', 0)) + padding);
  const fork = new AgentActivityCollector({
    inactivityTimeoutMs: 900000,
    resolveRollout: id => rolloutSessionFile(id === 'parent' ? source : child, id),
  });
  fork.setRootSession(rolloutSessionFile(main, 'root'));
  const pending = await fork.collect(base + 5000);
  assert.equal(pending.rootTrackingError, false);
  assert.deepEqual(pending.rows, []);
  fs.appendFileSync(main, line(start('local', 6)) + line(spawn));
  assert.equal((await fork.collect(base + 7000)).rows[0].status, 'starting');
  const next = line(start('fresh', 8));
  fs.appendFileSync(child, next.trimEnd());
  assert.equal((await fork.collect(base + 9000)).rows[0].status, 'starting');
  fs.appendFileSync(child, '\n');
  assert.equal((await fork.collect(base + 10000)).rows[0].lastActivityAt.getTime(), base + 8000);

  // Force a temporary append between the version probe and worker open.
  // By commit the file contains only the original prefix and a shorter append.
  fs.writeFileSync(main, rootData);
  fs.writeFileSync(child, line(kidMeta) + line(first) + padding);
  const concurrent = new AgentActivityCollector({
    inactivityTimeoutMs: 900000, resolveRollout: id => rolloutSessionFile(child, id),
  });
  concurrent.setRootSession(rolloutSessionFile(main, 'root'));
  const snapshotSize = fs.statSync(child).size;
  const post = Worker.prototype.postMessage;
  let committedOffset;
  try {
    Worker.prototype.postMessage = function(request, ...args) {
      if (request?.file === child) {
        const transient = end('K', 5);
        transient.payload.last_agent_message = 'x'.repeat(5000);
        fs.appendFileSync(child, line(transient));
        this.prependOnceListener('message', data => {
          committedOffset = data.nextOffset;
          fs.truncateSync(child, snapshotSize);
          fs.appendFileSync(child, line({ timestamp: at(6), type: 'event_msg', payload: { type: 'token_count' } }));
        });
      }
      return post.call(this, request, ...args);
    };
    const result = await concurrent.collect(base + 8000);
    assert.equal(committedOffset, snapshotSize, 'worker must stop at the requested snapshot');
    assert.equal(result.rows[0]?.status, 'running');
  } finally {
    Worker.prototype.postMessage = post;
  }
  const refreshed = await concurrent.collect(base + 9000);
  assert.equal(refreshed.rows[0]?.status, 'running');
  assert.equal(refreshed.rows[0]?.lastActivityAt.getTime(), base + 6000);

  // Both scan paths preserve action and tool identity without projecting
  // scripts, arguments, credentials or receipt text into the tree.
  const tool = (id, name) => ({ timestamp: at(3), type: 'response_item',
    payload: { type: 'function_call', call_id: id, name, arguments: '{"cmd":"private data"}' } });
  const action = line(tool('1', 'exec_command')) + line(tool('2', 'read_file')) +
    line({ timestamp: at(3), type: 'response_item', payload: {
      type: 'function_call_output', call_id: '1', output: 'private data' } }) +
    line({ timestamp: at(4), type: 'event_msg', payload: { type: 'token_count' } });
  for (const prefix of ['', padding]) {
    fs.writeFileSync(child, line(kidMeta) + line(first) + prefix + action);
    const replay = new AgentActivityCollector({
      inactivityTimeoutMs: 900000, resolveRollout: id => rolloutSessionFile(child, id),
    });
    replay.setRootSession(rolloutSessionFile(main, 'root'));
    const result = await replay.collect(base + 5000);
    assert.equal(result.tree[0].lastAction, 'tool-result');
    assert.equal(result.tree[0].toolName, 'exec_command');
    assert.equal(result.tree[0].lastActivityAt.getTime(), base + 4000);
    assert.ok(!JSON.stringify(result.tree).includes('private data'));
    fs.appendFileSync(child, line({ ...tool('3', 'bad\x1b[2Jprivate data'), timestamp: at(6) }));
    const event = (await replay.collect(base + 7000)).tree[0];
    assert.equal(event.lastAction, 'tool-call');
    assert.equal(event.toolName, undefined);
  }
  console.log('test-agent-replay: PASS');
} finally {
  cleanupAgentTestRoot(root);
}
