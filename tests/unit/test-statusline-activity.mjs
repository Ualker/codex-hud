import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createActivityReader, permissionDisplayName, summarizeActivity } from '../../dist/statusline/activity.js';
import { FooterFeed } from '../../dist/observer/footer.js';
import { RolloutParser } from '../../dist/collectors/rollout.js';
import { dateDirectory } from '../../dist/collectors/rollout-discovery.js';
import { releaseIdleSqliteWorker } from '../../dist/collectors/sqlite.js';
import { executeSql } from '../helpers/sqlite.mjs';
import {
  canonicalSessionMeta, cleanupAgentTestRoot, makeAgentTestRoot, paginatedAgentStart,
  taskComplete, taskStarted,
} from '../helpers/agent-rollout-fixture.mjs';

const home = makeAgentTestRoot();
process.env.HOME = process.env.CODEX_HOME = home;
process.env.XDG_STATE_HOME = process.env.XDG_CACHE_HOME = home;
delete process.env.CODEX_SESSIONS_PATH;
const sessions = path.join(home, 'sessions');
const dir = dateDirectory(sessions, new Date());
const file = (id, folder = dir) => path.join(folder, 'rollout-2026-01-01T00-00-00-' + id + '.jsonl');
const root = randomUUID(), kid = randomUUID(), other = randomUUID();
const base = Math.floor(Date.now() / 1000) - 30;
const at = sec => new Date((base + sec) * 1000).toISOString();
const item = payload => ({ type: 'response_item', timestamp: at(2), payload });
const event = payload => ({ type: 'event_msg', timestamp: at(2), payload });
const start = (turnId, sec) => taskStarted({ turnId, timestamp: at(sec), startedAt: base + sec });
const end = (turnId, sec) => taskComplete({ turnId, timestamp: at(sec), completedAt: base + sec });
const append = (id, ...rows) => fs.appendFileSync(file(id), rows.map(r => JSON.stringify(r) + '\n').join(''));
const readRoot = createActivityReader(root);
try {
  fs.mkdirSync(dir, { recursive: true });
  assert.deepEqual(await readRoot(), {}, 'no data before the exact rollout exists');
  const spawn = { parent_thread_id: root, agent_path: '/root/review' };
  append(kid, canonicalSessionMeta({ id: kid, timestamp: at(1), source: { subagent: { thread_spawn: spawn } } }),
    start('child', 2));
  append(root, canonicalSessionMeta({ id: root, timestamp: at(0) }), start('first', 1),
    paginatedAgentStart({ parentThreadId: root, childThreadId: kid, agentPath: spawn.agent_path,
      turnId: 'first', timestamp: at(1), occurredAtMs: (base + 1) * 1000 }),
    event({ type: 'plan_update', turn_id: 'first', plan: [
      { step: 'one', status: 'completed' }, { step: 'two', status: 'in_progress' },
    ] }),
    item({ type: 'message', role: 'user', content: '<skill>\n<name>review</name>\n</skill>' }),
    item({ type: 'message', role: 'assistant', content: '<skill><name>ignored</name></skill>' }),
    item({ type: 'function_call', call_id: 'c1', name: 'mcp__docs__lookup' }),
    event({ type: 'mcp_tool_call_end', turn_id: 'first', call_id: 'c1', invocation: { server: 'docs', tool: 'lookup' } }),
    item({ type: 'custom_tool_call', call_id: 'c2', name: 'exec', input: 'await tools.mcp__git__status({})' }),
    item({ type: 'custom_tool_call_output', call_id: 'c2', output: 'Script completed' }));
  const expected = { agents: ['review'], plan: { done: 1, total: 2 }, mcps: 2, skills: 1, startedAt: (base + 1) * 1000 };
  assert.deepEqual(await readRoot(), expected);
  const standard = new RolloutParser();
  standard.setRolloutPath(file(root), root);
  assert.equal((await standard.parse()).observed, undefined, 'pane collectors do not retain footer counters');
  for (const [id, name, code] of [['r', 'review', 0], ['a', 'lint', 0], ['bad', 'missing', 1]]) {
    append(root,
      item({ type: 'function_call', call_id: id, name: 'exec_command', arguments: { cmd: 'cat /skills/' + name + '/SKILL.md' } }),
      item({ type: 'function_call_output', call_id: id, output: { exit_code: code } }));
  }
  append(root, item({ type: 'custom_tool_call', call_id: 'script', name: 'exec', input: 'await run()' }),
    event({ type: 'item_completed', turn_id: 'first', item: {
      type: 'CommandExecution', call_id: 'script', exit_code: 0,
      command: ['/bin/zsh', '-lc', 'cat "/skills/format/SKILL.md"'],
    } }),
    item({ type: 'custom_tool_call_output', call_id: 'script', output: 'Script completed' }),
    event({ type: 'mcp_tool_call_begin', turn_id: 'first', call_id: 'c3', invocation: { server: 'docs', tool: 'read' } }));
  assert.deepEqual(await readRoot(), { ...expected, skills: 3 }, 'counts survive eviction from recent calls');

  append(kid, end('child', 5));
  const complete = end('first', 6);
  complete.payload.time_to_first_token_ms = 1220;
  append(root, { ...event({ type: 'plan_update', turn_id: 'first',
    plan: [{ step: 'last', status: 'completed' }] }), timestamp: at(6) },
    complete);
  assert.deepEqual(await readRoot(), { ttftMs: 1220 }, 'finished work clears counters and the timer');
  append(root, start('second', 6),
    event({ type: 'mcp_tool_call_end', turn_id: 'first', call_id: 'late', invocation: { server: 'late', tool: 'test' } }));
  assert.deepEqual(await readRoot(), { ttftMs: 1220, startedAt: (base + 6) * 1000 }, 'the new turn gets its own timer');
  const noTime = end('second', 10);
  noTime.payload.time_to_first_token_ms = -1;
  append(root, noTime);
  assert.deepEqual(await readRoot(), {}, 'no synthetic latency or throughput');

  // A cold resume can sit far outside the directory lookup horizon.
  const old = path.join(sessions, '2020', '01', '01');
  fs.mkdirSync(old, { recursive: true });
  fs.writeFileSync(file(other, old), [canonicalSessionMeta({ id: other }), start('first', 1), complete]
    .map(r => JSON.stringify(r) + '\n').join(''));
  const db = path.join(home, 'state_5.sqlite');
  executeSql(db, "CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT); INSERT INTO threads VALUES ('" +
    other + "', '" + file(other, old).replaceAll("'", "''") + "');");
  const pair = await Promise.all([createActivityReader(other)(), readRoot()]);
  assert.deepEqual(pair, [{ ttftMs: 1220 }, {}], 'overlapping lookups never share state');
  // A resumed thread can keep its first JSONL and continue in another
  // file. The original cursor must follow the index in either direction.
  const warm = createActivityReader(other);
  assert.deepEqual(await warm(), { ttftMs: 1220 });
  const continued = file(other);
  fs.writeFileSync(continued, [canonicalSessionMeta({ id: other }), start('second', 8)]
    .map(r => JSON.stringify(r) + '\n').join(''));
  const move = target => executeSql(db, "UPDATE threads SET rollout_path='" +
    target.replaceAll("'", "''") + "' WHERE id='" + other + "';");
  move(continued);
  assert.deepEqual(await warm(), { startedAt: (base + 8) * 1000 }, 'a new path drops the old TTFT');
  assert.ok(fs.existsSync(file(other, old)));
  move(file(other, old));
  assert.deepEqual(await warm(), { ttftMs: 1220 }, 'an older indexed file wins over the recent filename');
  assert.deepEqual(await createActivityReader('invalid')(), {});
  const isolated = path.join(home, 'isolated');
  fs.mkdirSync(isolated);
  process.env.CODEX_SESSIONS_PATH = isolated;
  assert.deepEqual(await createActivityReader(other)(), {}, 'foreign index path is outside the selected namespace');
  delete process.env.CODEX_SESSIONS_PATH;
  assert.deepEqual(await readRoot(), {});
  fs.writeFileSync(file(root), JSON.stringify(canonicalSessionMeta({ id: other })) + '\n');
  append(root, start('first', 1), complete);
  assert.deepEqual(await readRoot(), {}, 'same path but foreign session_meta');
  fs.writeFileSync(file(root), '');
  append(root, canonicalSessionMeta({ id: root }), start('first', 1), complete);
  assert.deepEqual(await readRoot(), { ttftMs: 1220 }, 'rebind after repair');
  fs.unlinkSync(file(root));
  assert.deepEqual(await readRoot(), {}, 'a disappeared file cannot leave stale metrics');
  const outside = file(root, home);
  fs.writeFileSync(outside, [canonicalSessionMeta({ id: root }), start('first', 1), complete]
    .map(r => JSON.stringify(r) + '\n').join(''));
  fs.symlinkSync(outside, file(root));
  assert.deepEqual(await readRoot(), {}, 'the default root also rejects a symlink to an outside rollout');

  // Observed runtime permissions fall back when Codex omits thread.permissions.
  assert.equal(permissionDisplayName('danger-full-access'), 'Full Access');
  assert.equal(permissionDisplayName('disabled'), 'Full Access');
  assert.equal(permissionDisplayName('read-only'), 'Read Only');
  assert.equal(permissionDisplayName('workspace-write'), 'Workspace');
  assert.equal(permissionDisplayName(undefined), undefined);

  const permId = randomUUID();
  const permReader = createActivityReader(permId);
  append(permId,
    canonicalSessionMeta({ id: permId, timestamp: at(0) }),
    { type: 'turn_context', timestamp: at(1), payload: { approval_policy: 'never', sandbox_policy: { type: 'danger-full-access' }, permission_profile: { type: 'disabled' } } });
  assert.deepEqual(await permReader(), { permission: 'Full Access' }, 'rollout turn_context supplies runtime permission');
  append(permId,
    event({ type: 'thread_settings_applied', thread_settings: { sandbox_mode: 'read-only' } }));
  assert.deepEqual(await permReader(), { permission: 'Read Only' }, 'later runtime settings supersede earlier sandbox');

  const feed = new FooterFeed();
  const binding = {
    sessionId: permId, tuiPid: 1234, tuiStartedAt: 999999,
    reliability: 'verified', awaitingSessionId: false, awaitingFirstTurn: true,
    lastCheckAt: Date.now(),
  };
  const req = { thread: permId, tui: 1234, birth: 999999, build: null };
  assert.deepEqual(feed.read(req, binding, null, undefined, false, 'danger-full-access'), { permission: 'Full Access' },
    'pre-first-turn verified thread uses observed CLI permission');
  assert.deepEqual(feed.read(req, binding, null, undefined, false, undefined), {},
    'pre-first-turn verified thread without CLI permission emits empty activity');
  const parsed = { session: { id: permId, sandboxMode: 'read-only' } };
  assert.deepEqual(summarizeActivity(parsed, undefined, 'danger-full-access'), { permission: 'Read Only' },
    'rollout runtime sandbox overrides initial CLI fallback');
  assert.deepEqual(summarizeActivity({ session: { id: permId } }, undefined, 'danger-full-access'), { permission: 'Full Access' },
    'CLI fallback fills in before rollout records a sandbox');
} finally {
  await releaseIdleSqliteWorker();
  cleanupAgentTestRoot(home);
}
