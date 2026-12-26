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
  console.log('test-rollout-tool-recovery: PASS');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
