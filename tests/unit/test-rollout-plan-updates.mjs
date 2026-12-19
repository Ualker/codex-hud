import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RolloutParser } from '../../dist/collectors/rollout.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-plan-updates-'));
const file = path.join(root, 'rollout.jsonl');
const parser = () => {
  const reader = new RolloutParser();
  reader.setRolloutPath(file);
  return reader;
};
let clock = Date.parse('2026-09-24T04:00:00Z');
const record = (type, payload) => ({ timestamp: new Date(clock += 1000).toISOString(), type, payload });
const item = (type, fields) => record('response_item', { type, ...fields });
const event = (type, fields) => record('event_msg', { type, ...fields });
const plan = step => [{ step, status: 'in_progress' }];
const propose = (call_id, step) => item('custom_tool_call', {
  call_id, name: 'exec', input: 'await tools.update_plan(' + JSON.stringify({ plan: plan(step) }) + ')',
});
const output = (call_id, text) => item('custom_tool_call_output', { call_id, output: [{ type: 'input_text', text }] });
const poll = (call_id, cell_id) => item('function_call', { name: 'wait', call_id, arguments: JSON.stringify({ cell_id }) });
const receipt = (call_id, output) => item('function_call_output', { call_id, output });
const reader = parser();
const append = (...rows) => fs.appendFileSync(file, rows.map(row => JSON.stringify(row) + '\n').join(''));
async function expectPlan(step, ...rows) {
  append(...rows);
  const current = await reader.parse();
  const cold = await parser().parse();
  assert.deepEqual(current.planProgress, cold.planProgress, 'reopening must show the same confirmed plan');
  assert.equal(current.planProgress?.steps[0]?.step, step);
  return current;
}

try {
  await expectPlan(undefined, record('session_meta', { id: 'plan', cwd: root }),
    event('task_started', { turn_id: 'one' }), propose('a', 'A'));
  const accepted = output('a', 'Script completed');
  const initial = await expectPlan('A', accepted);
  assert.deepEqual(initial.planProgress.lastUpdate, new Date(accepted.timestamp));
  await expectPlan('A', propose('b', 'B'));
  const failed = await expectPlan('A', output('b', 'Script failed'));
  assert.deepEqual(failed.planProgress, initial.planProgress);
  assert.equal(failed.toolActivity.turn.lastFailure.name, 'update_plan');
  assert.equal(failed.toolActivity.turn.lastFailure.status, 'error');

  for (const [index, value] of [{ success: false }, '{"success":false}', null, '', [], 'Error: bad plan'].entries()) {
    const call_id = 'direct-' + index;
    const result = await expectPlan('A', item('function_call', {
      name: 'update_plan', call_id, arguments: { plan: plan('rejected') },
    }), receipt(call_id, value));
    assert.equal(result.toolActivity.turn.lastFailure.id, call_id);
  }
  await expectPlan('A', propose('c', 'C'), output('c', 'Script running with cell ID 12'));
  await expectPlan('A', poll('wrong', 13), receipt('wrong', 'Script completed'));
  await expectPlan('A', poll('check', 12), receipt('check', 'Script running with cell ID 12'));
  await expectPlan('C', poll('finish', 12), receipt('finish', 'Script completed'));

  await expectPlan('D', propose('older', 'stale'), propose('d', 'D'), output('d', 'Script completed'));
  await expectPlan('D', output('older', 'Script completed'));
  await expectPlan('server', propose('echo', 'ignored'), event('plan_update', { plan: plan('server') }));
  await expectPlan('server', output('echo', 'Script completed'));
  await expectPlan('server', propose('aborted', 'aborted'), event('turn_aborted', { turn_id: 'one' }),
    event('turn_started', { turn_id: 'two' }), output('aborted', 'Script completed'));
  await expectPlan('server', propose('missing', 'unconfirmed'), event('task_complete', { turn_id: 'two' }));

  // A request can be in skipped history and its matching output in the
  // replayed tail or even a later append. Skipped calls never become live.
  const padding = bytes => item('function_call_output', { call_id: 'other', output: 'x'.repeat(bytes) });
  const token = () => event('token_count', { info: { model_context_window: 128000 } });
  append(event('task_started', { turn_id: 'three' }), padding(80000),
    propose('mid', 'middle'), output('mid', 'Script running with cell ID 73'),
    poll('mid-poll', 73), receipt('mid-poll', 'Script completed'),
    propose('bad', 'failed'), output('bad', 'Script failed'),
    propose('edge', 'edge'), padding(2300000), token());
  const reopened = parser();
  const historical = await reopened.parse();
  assert.equal(historical.partialHistory, true);
  assert.equal(historical.planProgress.steps[0].step, 'middle');
  assert.deepEqual(historical.toolActivity.runningCalls, []);
  append(output('edge', 'Script completed'));
  const resolved = await reopened.parse();
  assert.equal(resolved.planProgress.steps[0].step, 'edge');
  assert.deepEqual(resolved.planProgress, (await parser().parse()).planProgress);
  assert.deepEqual(resolved.planProgress, (await reader.parse()).planProgress);
  console.log('test-rollout-plan-updates: PASS');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
