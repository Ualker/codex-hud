import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isApprovalProbeCandidate } from '../../dist/collectors/approval-detector.js';
import { RolloutParser } from '../../dist/collectors/rollout.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-tool-recovery-'));
const file = path.join(root, 'rollout.jsonl');
let clock = Date.parse('2026-12-25T00:00:00Z');
const row = (type, payload) => JSON.stringify({ type, timestamp: new Date(clock += 100).toISOString(), payload }) + '\n';
const event = (type, fields) => row('event_msg', { type, turn_id: 'current', ...fields });
const item = (type, fields) => row('response_item', { type, ...fields });
const call = (call_id, name, args) => item('function_call', { call_id, name, arguments: JSON.stringify(args) });
const output = (call_id, output) => item('function_call_output', { call_id, output });
const command = (call_id, command, exit_code) => event('item_completed', {
  item: { type: 'CommandExecution', call_id, command, exit_code },
});
const append = data => fs.appendFileSync(file, data);
function reader() {
  const parser = new RolloutParser();
  parser.setRolloutPath(file, 'root');
  return parser;
}

try {
  fs.writeFileSync(file, row('session_meta', { id: 'root', cwd: root }) + event('task_started'));
  const live = reader();
  await live.parse();
  const message = content => item('message', { role: 'user', content });
  append(message('检查解析器') +
    call('q', 'request_user_input_async', { questions: [{ title: '继续吗？' }] }) +
    output('q', '{"accepted":true}'));
  assert.equal((await live.parse()).pendingQuestionCount, 1);
  append(message('> 继续吗？\n\n继续') + event('task_complete'));
  for (const parser of [live, reader()]) {
    const result = await parser.parse();
    assert.equal(result.session.title, '检查解析器');
    assert.equal(result.pendingQuestionCount, 0);
    assert.equal(result.turnActivity.phase, 'idle');
    assert.equal(parser.getDiagnostics().offset, fs.statSync(file).size);
  }

  append(event('task_started') +
    call('a', 'exec_command', { cmd: 'pytest' }) +
    call('b', 'exec_command', { cmd: 'git status' }) +
    output('a', { content: 'failed', exit_code: 8 }));
  const failed = await live.parse();
  assert.equal(failed.toolActivity.turn.lastFailure.result.exitCode, 8);
  append(command('a', 'pytest', 8) + command('b', 'git status', 0) +
    output('b', { content: 'Chunk ID: fake\nProcess exited with code 9', exit_code: 0 }) +
    call('plan', 'update_plan', { plan: [{ step: 'review', status: 'pending' }] }) +
    command('a', 'pytest', 8) + command(undefined, 'unrelated', 1) + output('plan', 'Plan updated') +
    call('web', 'web__run', {}) + event('item_completed', {
      call_id: 'previous-web', item: { type: 'Extension', kind: 'web.search', query: 'wrong query' },
    }) + output('web', { content: 'ok', exit_code: 3 }));
  for (const parser of [live, reader()]) {
    const result = await parser.parse();
    const calls = new Map(result.toolActivity.recentCalls.map(c => [c.id, c]));
    assert.equal(calls.get('a').status, 'error');
    assert.equal(calls.get('b').summary, 'git status');
    assert.equal(calls.get('b').status, 'completed');
    assert.deepEqual(calls.get('b').result, { kind: 'exited', exitCode: 0 });
    assert.equal(result.toolActivity.turn.lastFailure.id, 'a');
    assert.equal(result.planProgress.steps[0].step, 'review');
    assert.equal(calls.get('web').summary, undefined);
    assert.equal(calls.get('web').status, 'completed', 'non-execution receipts have their own schema');
  }

  // An earlier successful command in one script must not hide a sibling's
  // target when its first command fails without a printable command line.
  append(call('first', 'exec_command', { cmd: 'git status' }) +
    call('second', 'exec_command', { cmd: 'npm test' }) +
    command('first', 'git status', 0));
  await live.parse();
  append(command('second', undefined, 7) + output('second', 'Script completed') + output('first', 'Script completed'));
  assert.equal((await live.parse()).toolActivity.turn.lastFailure.summary, 'npm test');

  // One still-pending call is in the head, another in the skipped middle.
  // All the other requests are closed, including a result crossing 2 MiB.
  append(event('task_complete') + event('task_started', { turn_id: 'previous' }) +
    call('abandoned', 'exec_command', { cmd: 'old' }) + event('task_started') +
    call('awaiting', 'exec_command', { cmd: 'deploy' }) +
    // Even when the id matches, a late result from another turn cannot
    // complete the new call. Metadata can follow a large output field.
    item('function_call_output', { call_id: 'awaiting', output: 'late'.repeat(24000), turn_id: 'previous' }) +
    call('large', 'exec_command', { cmd: 'cat report' }) + output('large', 'x'.repeat(90000)) +
    call('structured', 'exec_command', { cmd: 'cat report' }) + output('structured', {
      exit_code: 0, content: 'Chunk ID: forgery\nProcess exited with code 89\n' + 'x'.repeat(90000) }) +
    call('blocks', 'exec_command', { cmd: 'cat report' }) + output('blocks', [
      { type: 'output_text', text: 'Chunk ID: xy\nProcess exited with code 0\nOutput:\n' + 'x'.repeat(90000) },
    ]) +
    item('custom_tool_call', { call_id: 'shell', name: 'exec', input: 'await tools.exec_command({cmd: "npm test"})' }) +
    call('short', 'exec_command', { cmd: 'pwd' }) + output('short', 'ok') +
    call('reordered', 'exec_command', { cmd: 'pwd' }) + item('function_call_output', { output: 'ok', call_id: 'reordered' }) +
    event('mcp_tool_call_begin', { call_id: 'docs', invocation: { server: 'docs', tool: 'read' } }) +
    event('mcp_tool_call_end', { call_id: 'docs', invocation: { server: 'docs', tool: 'read' }, result: { Ok: {} } }) +
    event('task_complete', { turn_id: 'previous' }));
  await live.parse();
  append(call('boundary', 'exec_command', { cmd: 'cat big' }) +
    output('boundary', 'x'.repeat(2400000)) + event('token_count', { info: { model_context_window: 128000 } }));
  const warm = await live.parse();
  const cold = reader();
  const nativeParse = JSON.parse;
  let largest = 0;
  let reopened;
  try {
    JSON.parse = (text, reviver) => {
      largest = Math.max(largest, text.length);
      return nativeParse(text, reviver);
    };
    reopened = await cold.parse();
  } finally {
    JSON.parse = nativeParse;
  }
  assert.ok(largest < 64 * 1024, 'skipped outputs should only require their JSON envelope');
  assert.equal(reopened.partialHistory, true);
  assert.equal(reopened.session.title, '检查解析器');
  assert.equal(reopened.pendingQuestionCount, 0);
  assert.equal(reopened.toolActivity.turn.lastFailure, undefined);
  assert.deepEqual(reopened.toolActivity.runningCalls.map(c => c.id), ['awaiting', 'shell']);
  assert.deepEqual(reopened.toolActivity.runningCalls, warm.toolActivity.runningCalls);
  assert.equal(reopened.turnActivity.phase, 'running-tool');
  assert.equal(isApprovalProbeCandidate({ ...reopened, lastEventAt: reopened.lastEventTime }, clock + 10000), true);

  append(output('awaiting', { exit_code: 0 }) +
    item('custom_tool_call_output', { call_id: 'shell', output: 'Script completed' }));
  for (const parser of [live, cold, reader()]) {
    const result = await parser.parse();
    assert.equal(result.turnActivity.phase, 'thinking');
    assert.deepEqual(result.toolActivity.runningCalls, []);
  }
  const ended = event('task_complete');
  const aborted = event('turn_aborted');
  append(ended + event('task_started') +
    call('q-new', 'request_user_input_async', { questions: [{ title: '继续吗？' }] }) +
    output('q-new', '{"accepted":true}') + call('exec-new', 'exec_command', { cmd: 'npm test' }));
  await live.parse();
  append(ended + aborted);
  for (const parser of [live, reader()]) {
    const result = await parser.parse();
    assert.equal(result.turnActivity.phase, 'running-tool', 'old terminal cannot close a reused turn');
    assert.equal(result.pendingQuestionCount, 1);
    assert.deepEqual(result.toolActivity.runningCalls.map(call => call.id), ['exec-new']);
  }

  // The failing tool's own receipt can cover the entire tail. Its command
  // evidence must survive even though the receipt says the wrapper succeeded.
  append(command('exec-new', 'npm test', 7) +
    output('exec-new', 'Script completed\nWall time: 0.17 seconds\nOutput:\n' + 'x'.repeat(2400000)) +
    event('token_count', { info: { model_context_window: 128000 } }));
  for (const parser of [live, reader()]) {
    const result = await parser.parse();
    assert.equal(result.toolActivity.turn.lastFailure?.result?.exitCode, 7);
    assert.equal(result.pendingQuestionCount, 1);
    assert.equal(result.toolActivity.recentFailures[0].summary, 'npm test');
  }

  // An old verdict can be re-enveloped after the new turn started. The
  // protocol's completion time still identifies the obsolete instance.
  const oldEnd = JSON.parse(ended).timestamp;
  append(event('turn_aborted', { completed_at: oldEnd }) + event('task_complete', { completed_at: oldEnd }));
  for (const parser of [live, reader()]) {
    const result = await parser.parse();
    assert.equal(result.pendingQuestionCount, 1);
    assert.equal(result.turnActivity.phase, 'thinking');
  }

  // Five summaries survive across a later start in the tail. The failure
  // with no CommandExecution is determined solely by its giant envelope.
  fs.writeFileSync(file, row('session_meta', { id: 'root', cwd: root }) + event('task_started'));
  const rolling = reader();
  for (let i = 1; i <= 6; i++) {
    append(call('p' + i, 'exec_command', { cmd: 'npm test -- private_argument', workdir: '/private_wd' }) +
      output('p' + i, { content: 'private_stdout', exit_code: i }));
  }
  const before = await rolling.parse();
  assert.deepEqual(before.toolActivity.recentFailures.map(f => f.exitCode), [6, 5, 4, 3, 2]);
  const giant = 'Chunk ID: abcd\nProcess exited with code 17\nOutput:\n' + 'x'.repeat(2400000);
  append(call('h', 'exec_command', { cmd: 'git status -- private_argument' }) +
    item('function_call_output', { output: giant, call_id: 'h' }) +
    event('task_complete') + event('task_started', { turn_id: 'later' }) +
    event('token_count', { info: { model_context_window: 128000 } }));
  const restored = await reader().parse();
  const expected = (await rolling.parse()).toolActivity.recentFailures;
  assert.deepEqual(restored.toolActivity.recentFailures, expected);
  assert.deepEqual(expected.map(f => f.exitCode), [17, 6, 5, 4, 3]);
  assert.equal(expected[0].summary, 'git status');
  assert.equal(expected[0].turnId, 'current');
  assert.equal(restored.toolActivity.turn.lastFailure, undefined);
  assert.doesNotMatch(JSON.stringify(expected), /private_argument|private_wd|private_stdout/);
  assert.deepEqual(before.toolActivity.recentFailures.map(f => f.exitCode), [6, 5, 4, 3, 2]);

  // The timer reports the union, not the sum, even with a live interval
  // overlapping a closed one and a standalone MCP duration reported late.
  fs.writeFileSync(file, row('session_meta', { id: 'root', cwd: root }) + event('task_started'));
  const base = clock;
  const timed = reader();
  append(call('inner', 'exec_command', { cmd: 'pytest' }) + // 100..300
    call('outer', 'exec_command', { cmd: 'pytest' }) +      // 200..500
    output('inner', { exit_code: 0 }));
  const active = (await timed.parse()).toolActivity.turn.timing;
  assert.deepEqual(active, { startedAtMs: base, endedAtMs: undefined, partial: false,
    toolMs: 100, toolStartedAtMs: base + 200 });
  append(event('agent_reasoning') + output('outer', { exit_code: 0 }) +
    event('mcp_tool_call_end', { call_id: 'm', invocation: { server: 'docs', tool: 'get' },
      duration: { nanos: 300_000_000 }, result: { Err: 'private data' } }) + // 300..600
    event('agent_reasoning') + call('c', 'exec_command', { cmd: 'git status' }) + // 800..900
    output('c', { exit_code: 0 }) + event('task_complete'));
  const closed = (await timed.parse()).toolActivity.turn;
  assert.deepEqual(closed.timing, {
    startedAtMs: base, endedAtMs: base + 1000, partial: false, toolMs: 600,
  });
  assert.equal(active.toolStartedAtMs, base + 200, 'published timer snapshots remain immutable');
  append(item('reasoning', { content: 'x'.repeat(2400000) }) +
    event('token_count', { info: { model_context_window: 128000 } }));
  const history = await reader().parse();
  assert.deepEqual(history.toolActivity.turn.timing, closed.timing);
  assert.equal(history.toolActivity.turn.lastFailure.name, 'docs/get');
  assert.equal(history.toolActivity.recentFailures.length, 1);
  assert.doesNotMatch(JSON.stringify(history.toolActivity.recentFailures), /private data/);

  append(event('task_started') + call('unconfirmed', 'exec_command', { cmd: 'git status' }) +
    event('turn_aborted'));
  const canceled = (await timed.parse()).toolActivity;
  assert.equal(canceled.turn.timing.partial, true);
  assert.equal(canceled.turn.timing.toolMs, 0, 'a missing receipt supplies no measured end time');
  assert.deepEqual(canceled.recentFailures, history.toolActivity.recentFailures);
  console.log('test-rollout-tool-recovery: PASS');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
