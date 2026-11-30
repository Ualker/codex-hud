import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RolloutParser } from '../../dist/collectors/rollout.js';
import { needsAttention } from '../../dist/ui/state.js';
import { renderTurnActivityLine } from '../../dist/render/lines/activity-line.js';
import { renderOverviewLayout } from '../../dist/render/overview.js';
import { stripAnsi } from '../../dist/render/colors.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-questions-'));
const file = path.join(root, 'rollout.jsonl');
const stamp = new Date().toISOString();
const line = (type, payload) => JSON.stringify({ type, timestamp: stamp, payload }) + '\n';
const event = (type, turn_id) => line('event_msg', { type, turn_id });
const request = (call_id, n) => line('response_item', {
  type: 'function_call', name: 'functions.request_user_input_async', call_id,
  arguments: JSON.stringify({ questions: Array.from({ length: n }, () => ({ title: 'Private question' })) }),
});
const receipt = (call_id, accepted) => line('response_item', {
  type: 'function_call_output', call_id, output: JSON.stringify({ accepted }),
});
const message = (role, text) => line('response_item', { type: 'message', role, content: [{ type: 'input_text', text }] });
const reply = (call, index, role = 'user') => message(role, '<send_user_message_question_reply>' +
  JSON.stringify([{ answer: 'Private answer', questionItemId: JSON.stringify(['request_user_input_async', call, index]) }]) +
  '</send_user_message_question_reply>');
const parser = () => { const result = new RolloutParser(); result.setRolloutPath(file); return result; };
const meta = line('session_meta', { id: 'root', cwd: root, timestamp: stamp });

try {
  fs.writeFileSync(file, meta + message('user', '你好！') + event('task_started', 'one') + request('a', 2));
  const live = parser();
  assert.equal((await live.parse()).pendingQuestionCount, 0, 'wait for delivery');
  fs.appendFileSync(file, receipt('a', true) + event('task_complete', 'one') +
    message('user', 'Review the HUD') + event('task_started', 'two') + request('b', 1) + receipt('b', true));
  let result = await live.parse();
  assert.equal(result.session.title, 'Review the HUD');
  assert.equal(result.pendingQuestionCount, 3);
  assert.equal(needsAttention({ id: 'root', turnActivity: result.turnActivity, pendingQuestionCount: 3 }), true);
  assert.match(stripAnsi(renderTurnActivityLine(result.turnActivity, 100, Date.now(), 3)), /Thinking.*3 to answer/);
  const row = { id: 'root', tmuxSession: 'main', tmuxPane: '%1', cwd: root, projectName: 'shared-proj',
    title: 'Review the HUD', turnActivity: result.turnActivity, pendingQuestionCount: 3 };
  const other = { ...row, id: 'other', tmuxSession: 'other', tmuxPane: '%3', title: 'Build docs', pendingQuestionCount: 0 };
  const overview = { namespace: 'test', updatedAt: new Date(), sessions: [row, other] };
  const view = (width, filter) => renderOverviewLayout({ overview, overviewFilter: filter,
    overviewSelfSessionId: 'root', overviewSelectionId: 'root' }, { barWidth: 7 }, width, 6).map(stripAnsi).join('\n');
  const narrow = view(60, 'all');
  assert.equal(narrow.split('shared-proj').length - 1, 1, 'the shared project appears once');
  assert.match(narrow, /> .*\[me\].*Review the HUD.*Thinking Q3/);
  assert.match(narrow, /Build docs/);
  const attention = view(120, 'attention');
  assert.match(attention, /Review the HUD.*Thinking · 3 to answer/);
  assert.doesNotMatch(attention, /Build docs/);
  fs.appendFileSync(file, reply('a', 1, 'assistant') + reply('unknown', 0) + message('user', 'okay'));
  assert.equal((await live.parse()).pendingQuestionCount, 3, 'only a correlated reply settles');
  fs.appendFileSync(file, reply('a', 1) + reply('a', 1) + event('turn_aborted', 'two'));
  assert.equal((await live.parse()).pendingQuestionCount, 1, 'duplicate reply and scoped cancellation');
  fs.appendFileSync(file, event('turn_aborted') + request('c', 1) + receipt('c', false));
  assert.equal((await live.parse()).pendingQuestionCount, 1, 'an unscoped abort cannot cancel another turn’s question');
  fs.appendFileSync(file, message('user', '<send_user_message_question_reply>' +
    JSON.stringify([{ state: 'cancelled', questionItemId: JSON.stringify(['request_user_input_async', 'a', 0]) }]) +
    '</send_user_message_question_reply>'));
  assert.equal((await live.parse()).pendingQuestionCount, 0);

  // Put the request, delivery and first answer between the bounded head and tail.
  const filler = line('response_item', { type: 'reasoning', content: 'x'.repeat(4096) });
  fs.writeFileSync(file, meta + filler.repeat(40) + event('task_started', 'old') +
    request('middle', 2) + receipt('middle', true) + reply('middle', 0) + filler.repeat(600) +
    line('event_msg', { type: 'token_count', info: { model_context_window: 128000 } }));
  const cold = parser();
  result = await cold.parse();
  assert.equal(result.partialHistory, true);
  assert.equal(result.pendingQuestionCount, 1);
  assert.equal(result.toolActivity.runningCalls.length, 0, 'skipped calls do not become active tools');
  fs.appendFileSync(file, event('turn_aborted', 'old'));
  assert.equal((await cold.parse()).pendingQuestionCount, 0);
  fs.writeFileSync(file, meta + message('user', 'New session'));
  assert.equal((await cold.parse()).pendingQuestionCount, 0);
  console.log('test-async-questions: PASS');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
