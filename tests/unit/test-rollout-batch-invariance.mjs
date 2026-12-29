import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RolloutParser } from '../../dist/collectors/rollout.js';
import { canonicalSessionMeta } from '../helpers/agent-rollout-fixture.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-batch-invariance-'));
const file = path.join(root, 'rollout.jsonl');
const record = (type, payload, second) => ({ timestamp: new Date(Date.UTC(2026, 9, 29, 0, 0, second)).toISOString(), type, payload });
const records = [
  canonicalSessionMeta(),
  record('response_item', { type: 'custom_tool_call', call_id: 'exec-1', name: 'exec', input: 'const r = await tools.exec_command({cmd:"false"}); text(r.output);' }, 1),
  record('event_msg', { type: 'item_completed', item: { type: 'CommandExecution', exit_code: 7, command: 'false' } }, 2),
  record('response_item', { type: 'custom_tool_call_output', call_id: 'exec-1', output: 'Script completed\nWall time: 0.2 seconds\nOutput:\n' }, 3),
  record('response_item', { type: 'custom_tool_call', call_id: 'web-1', name: 'exec', input: 'const r = await tools.web__run(request); text(r);' }, 4),
  record('event_msg', { type: 'item_completed', item: { type: 'Extension', kind: 'web.search', query: 'batch boundary query' } }, 5),
  record('response_item', { type: 'custom_tool_call_output', call_id: 'web-1', output: 'done' }, 6),
];
const encode = rows => rows.map(JSON.stringify).join('\n') + '\n';
try {
  fs.writeFileSync(file, encode(records));
  const full = new RolloutParser(); full.setRolloutPath(file);
  const expected = (await full.parse()).toolActivity;
  assert.equal(expected.recentCalls[0].status, 'error');
  assert.equal(expected.recentCalls[0].result.exitCode, 7);
  assert.equal(expected.recentCalls[1].summary, 'batch boundary query');
  // Every partition, including one record per append, must render identically.
  for (let mask = 0; mask < 1 << (records.length - 1); mask++) {
    fs.writeFileSync(file, '');
    const parser = new RolloutParser(); parser.setRolloutPath(file);
    let batch = [];
    let latest;
    for (let i = 0; i < records.length; i++) {
      batch.push(records[i]);
      if ((mask & (1 << i)) || i === records.length - 1) {
        fs.appendFileSync(file, encode(batch)); batch = [];
        latest = await parser.parse();
      }
    }
    assert.deepEqual(latest.toolActivity, expected, `partition ${mask}`);
  }
  for (const terminal of ['task_complete', 'turn_aborted']) {
    fs.writeFileSync(file, encode(records.slice(0, 3)));
    const parser = new RolloutParser(); parser.setRolloutPath(file); await parser.parse();
    fs.appendFileSync(file, encode([record('event_msg', { type: terminal }, 4)]));
    const result = await parser.parse();
    assert.equal(result.toolActivity.runningCalls.length, 0);
    assert.equal(result.toolActivity.recentCalls[0].result.exitCode, 7);
    // Full parse / file replacement / rebind must not inherit the old failure.
    const clean = [records[0], records[1], records[3]];
    fs.writeFileSync(file, encode(clean));
    assert.equal((await parser.fullParse()).toolActivity.recentCalls[0].status, 'completed');
    const replacement = path.join(root, 'replacement');
    fs.writeFileSync(replacement, encode(clean)); fs.renameSync(replacement, file);
    assert.equal((await parser.parse()).toolActivity.recentCalls[0].status, 'completed');
    parser.setRolloutPath(null); parser.setRolloutPath(file);
    assert.equal((await parser.parse()).toolActivity.recentCalls[0].status, 'completed');
  }
  let second = 0;
  const start = turn_id => record('event_msg', { type: 'task_started', turn_id }, ++second);
  const command = (turn_id, exit_code) => record('event_msg', {
    type: 'item_completed', turn_id, item: { type: 'CommandExecution', exit_code },
  }, ++second);
  const call = (call_id, cmd) => record('response_item', {
    type: 'custom_tool_call', name: 'exec', call_id, input: `text(await tools.exec_command({cmd:"${cmd}"}));`,
  }, ++second);
  const output = call_id => record('response_item', {
    type: 'custom_tool_call_output', call_id, output: 'Script completed',
  }, ++second);

  // A missing terminal record must not keep old calls live in a new turn.
  // Repeated start records for the same turn must preserve its parallel calls.
  const batches = [
    [canonicalSessionMeta(), start('old'), call('abandoned', 'git fetch')],
    [start('new'), call('npm', 'npm test'), start('new'), call('git', 'git status')],
    [
      command('old', 7),
      record('event_msg', {
        type: 'mcp_tool_call_end', turn_id: 'old', call_id: 'git',
        invocation: { server: 'old', tool: 'stale' }, result: { Err: {} },
      }, ++second),
      command('new', 0), output('npm'), output('git'),
    ],
  ];
  fs.writeFileSync(file, '');
  const live = new RolloutParser();
  live.setRolloutPath(file);
  for (const [index, batch] of batches.entries()) {
    fs.appendFileSync(file, encode(batch));
    const result = await live.parse();
    const cold = new RolloutParser();
    cold.setRolloutPath(file);
    assert.deepEqual((await cold.parse()).toolActivity, result.toolActivity);
    assert.deepEqual(result.toolActivity.runningCalls.map(c => c.id),
      [['abandoned'], ['npm', 'git'], []][index]);
    if (index === 2) {
      assert.equal(result.turnActivity.phase, 'thinking');
      assert.equal(result.toolActivity.totalCalls, 3);
      assert.deepEqual(result.toolActivity.recentCalls.map(c => [c.id, c.status]),
        [['npm', 'completed'], ['git', 'completed']]);
    }
  }
  // Renaming A after starting a second generic call B must not decrement
  // B's counter. The intermediate prefix matters as much as the final turn.
  const generic = call_id => record('response_item', {
    type: 'function_call', name: 'search', call_id, arguments: '{}',
  }, ++second);
  const mcpEnd = call_id => record('event_msg', {
    type: 'mcp_tool_call_end', turn_id: 'parallel', call_id,
    invocation: { server: 'docs', tool: 'search' }, result: { Ok: {} },
  }, ++second);
  for (const maxRecent of [1, 10]) {
    fs.writeFileSync(file, encode([canonicalSessionMeta(), start('parallel'), generic('a')]));
    const incremental = new RolloutParser(maxRecent);
    incremental.setRolloutPath(file);
    const prior = await incremental.parse();
    for (const [index, records] of [[generic('b'), mcpEnd('a')], [output('b')], [mcpEnd('b')]].entries()) {
      fs.appendFileSync(file, encode(records));
      const updated = await incremental.parse();
      const cold = new RolloutParser(maxRecent);
      cold.setRolloutPath(file);
      const activity = updated.toolActivity;
      assert.deepEqual(activity, (await cold.parse()).toolActivity);
      assert.equal(activity.totalCalls, 2);
      assert.equal(activity.turn.calls, 2);
      assert.deepEqual(activity.callsByType, index < 2 ? { search: 1, 'docs/search': 1 } : { 'docs/search': 2 });
      if (maxRecent === 10) assert.deepEqual(activity.recentCalls.map(call => call.id), ['a', 'b']);
      assert.deepEqual(prior.toolActivity.callsByType, { search: 1 }, 'published snapshots are immutable');
      assert.equal(prior.toolActivity.recentCalls[0].status, 'running');
    }
  }
  // Every generic receipt can precede its MCP verdict. The presentation
  // window must not determine how many calls or intervals actually ran.
  const ids = Array.from({ length: 11 }, (_, i) => 'lookup-' + i);
  const prefix = [canonicalSessionMeta(), start('parallel'), ...ids.map(generic), ...ids.map(output)];
  const receipts = ids.map(mcpEnd);
  receipts[0].payload.result = { Err: 'failed' };
  for (const maxRecent of [1, 10, 20]) {
    fs.writeFileSync(file, encode(prefix));
    const live = new RolloutParser(maxRecent); live.setRolloutPath(file);
    const before = (await live.parse()).toolActivity;
    fs.appendFileSync(file, encode(receipts));
    const cold = new RolloutParser(maxRecent); cold.setRolloutPath(file);
    for (const parser of [live, cold]) {
      const current = (await parser.parse()).toolActivity;
      assert.equal(current.totalCalls, ids.length);
      assert.equal(current.turn.calls, ids.length);
      assert.deepEqual(current.callsByType, { 'docs/search': ids.length });
      assert.deepEqual(current.turn.timing, before.turn.timing);
      assert.equal(current.turn.lastFailure.id, ids[0]);
      assert.equal(current.recentCalls.length, Math.min(maxRecent, ids.length));
    }
    assert.deepEqual(before.callsByType, { search: ids.length });
    fs.appendFileSync(file, encode([start('next'), { ...mcpEnd(ids[0]), payload: {
      ...receipts[0].payload, turn_id: 'next', result: { Ok: {} },
    } }]));
    const next = (await live.parse()).toolActivity;
    assert.equal(next.turn.calls, 1, 'an ID can be reused in a new turn');
    assert.equal(next.totalCalls, ids.length + 1);
  }
  // When the request and the generic receipt are both in skipped history,
  // a later MCP result must not count the same interval a second time.
  const padding = record('response_item', { type: 'reasoning', content: 'x'.repeat(2400000) }, ++second);
  const token = record('event_msg', { type: 'token_count', info: { model_context_window: 128000 } }, ++second);
  fs.writeFileSync(file, encode([...prefix, padding, ...receipts, token]));
  const restored = new RolloutParser(1); restored.setRolloutPath(file);
  const recovered = await restored.parse();
  assert.equal(recovered.partialHistory, true);
  assert.equal(recovered.toolActivity.turn.timing.partial, false);
  assert.equal(recovered.toolActivity.turn.timing.toolMs, (2 * ids.length - 1) * 1000);
  assert.equal(recovered.toolActivity.turn.lastFailure.id, ids[0]);
  console.log('test-rollout-batch-invariance: PASS (64 partitions, terminal/reset paths, turn isolation, parallel MCP)');
} finally { fs.rmSync(root, { recursive: true, force: true }); }
