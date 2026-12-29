import assert from 'node:assert/strict';
import { AgentActivityCollector } from '../../dist/collectors/agent-activity.js';
import { makeAgentTestRoot, cleanupAgentTestRoot, canonicalSessionMeta, legacyAgentStart,
  taskStarted, writeRolloutFile, rolloutSessionFile } from '../helpers/agent-rollout-fixture.mjs';

const dir = makeAgentTestRoot();
const at = Date.parse('2026-07-12T00:00:00Z');
try {
  const sessions = new Map();
  for (const suffix of ['a', 'b']) {
    const id = `root-${suffix}`, child = `child-${suffix}`, agentPath = `/root/${child}`;
    const rootPath = writeRolloutFile(dir, { sessionId: id, records: [
      canonicalSessionMeta({ id }),
      taskStarted({ turnId: id, startedAt: at / 1000 }),
      legacyAgentStart({ childThreadId: child, agentPath, occurredAtMs: at + 100 }),
    ] });
    sessions.set(id, rolloutSessionFile(rootPath, id));
    // The child must have a real turn of its own. Reusing its parent's turn
    // ID only exercises the provisional spawn, which expires after two minutes.
    const childPath = writeRolloutFile(dir, { sessionId: child, records: [
      canonicalSessionMeta({ id: child, source: { subagent: { thread_spawn: {
        parent_thread_id: id, agent_path: agentPath,
      } } } }),
      taskStarted({ turnId: child, startedAt: at / 1000 + 1, timestamp: new Date(at + 1000).toISOString() }),
    ] });
    sessions.set(child, rolloutSessionFile(childPath, child));
  }
  const collector = new AgentActivityCollector({
    inactivityTimeoutMs: 900_000, resolveRollout: id => sessions.get(id) ?? null,
    logError: message => assert.fail(message),
  });
  const now = at + 180_000;
  collector.setRootSession(sessions.get('root-a'));
  const pending = collector.collect(now);
  collector.setRootSession(sessions.get('root-b'));
  await pending;
  const result = await collector.collect(now);
  assert.deepEqual(result.rows.map(r => [r.threadId, r.status]), [['child-b', 'running']]);

  collector.setRootSession(sessions.get('root-a'));
  const clearing = collector.collect(now);
  collector.setRootSession(null);
  await clearing;
  assert.equal((await collector.collect(now)).visibleAgentCount, 0);
  console.log('test-agent-rebind-race: PASS');
} finally { cleanupAgentTestRoot(dir); }
