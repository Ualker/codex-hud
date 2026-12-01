import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { questionEvent } from '../../dist/collectors/async-questions.js';
import { RolloutParser } from '../../dist/collectors/rollout.js';
import { needsAttention } from '../../dist/ui/state.js';
import { renderTurnActivityLine } from '../../dist/render/lines/activity-line.js';
import { renderOverviewLayout } from '../../dist/render/overview.js';
import { stripAnsi } from '../../dist/render/colors.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-questions-'));
const file = path.join(root, 'rollout.jsonl');
const stamp = new Date().toISOString().replace('Z', '500Z');
const line = (type, payload, timestamp = stamp) => JSON.stringify({ type, timestamp, payload }) + '\n';
const event = (type, turn_id) => line('event_msg', { type, turn_id });
const request = (call_id, ...titles) => line('response_item', {
  type: 'function_call', name: 'functions.request_user_input_async', call_id,
  arguments: JSON.stringify({ questions: titles.map(title => ({ title })) }),
});
const receipt = (call_id, accepted) => line('response_item', {
  type: 'function_call_output', call_id, output: JSON.stringify({ accepted }),
});
const message = (role, text, at) => line('response_item', { type: 'message', role, content: [{ type: 'input_text', text }] }, at);
const reply = (call, index, role = 'user') => message(role, '<send_user_message_question_reply>' +
  JSON.stringify([{ answer: 'Private answer', questionItemId: JSON.stringify(['request_user_input_async', call, index]) }]) +
  '</send_user_message_question_reply>');
const parser = () => { const result = new RolloutParser(); result.setRolloutPath(file); return result; };
const meta = line('session_meta', { id: 'root', cwd: root, timestamp: stamp });

try {
  fs.writeFileSync(file, meta + message('user', '你好！') + event('task_started', 'one') + request('a', 'A1', 'A2'));
  const live = parser();
  assert.equal((await live.parse()).pendingQuestionCount, 0, 'wait for delivery');
  fs.appendFileSync(file, receipt('a', true) + event('task_complete', 'one') +
    message('user', 'Review the HUD') + event('task_started', 'two') + request('b', 'B') + receipt('b', true));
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
  fs.appendFileSync(file, event('turn_aborted') + request('c', 'C') + receipt('c', false));
  assert.equal((await live.parse()).pendingQuestionCount, 1, 'an unscoped abort cannot cancel another turn’s question');
  fs.appendFileSync(file, message('user', '<send_user_message_question_reply>' +
    JSON.stringify([{ state: 'cancelled', questionItemId: JSON.stringify(['request_user_input_async', 'a', 0]) }]) +
    '</send_user_message_question_reply>'));
  assert.equal((await live.parse()).pendingQuestionCount, 0);

  // Put the request, delivery and first answer between the bounded head and tail.
  const filler = line('response_item', { type: 'reasoning', content: 'x'.repeat(4096) });
  fs.writeFileSync(file, meta + filler.repeat(40) + event('task_started', 'old') +
    request('middle', 'M1', 'M2') + receipt('middle', true) + reply('middle', 0) + filler.repeat(600) +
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

  const questionTitle = '在哪个平台上线？\n请提供页面名称。';
  const quotedAnswer = '> 在哪个平台上线？\r\n> 请提供页面名称。\r\n\r\n内部发布平台';
  const sameTitle = '采用哪个方案？';
  const earlier = stamp.replace('500Z', '100Z');
  const replayEvents = [request('deploy', questionTitle), message('user', quotedAnswer)]
    .map(record => questionEvent(JSON.parse(record)));
  assert.doesNotMatch(JSON.stringify(replayEvents), /在哪个平台上线|内部发布平台/, 'history retains only quote identities');
  fs.writeFileSync(file, meta + request('deploy', questionTitle, sameTitle) + receipt('deploy', true) +
    request('other', sameTitle) + receipt('other', true) + request('draft', '尚未送达'));
  const quoted = parser();
  assert.equal((await quoted.parse()).pendingQuestionCount, 3);
  fs.appendFileSync(file, message('assistant', quotedAnswer) + message('developer', quotedAnswer) +
    message('user', quotedAnswer, earlier) + message('user', '> 在哪个平台上线？\n\n部分引用') +
    message('user', '> 采用哪个方案？\n\n不确定指哪一个') + message('user', '内部发布平台') +
    message('user', '> 尚未送达\n\n提前回复') + receipt('draft', true));
  assert.equal((await quoted.parse()).pendingQuestionCount, 4, 'only delivered, unique and timely exact titles qualify');
  fs.appendFileSync(file, message('user', quotedAnswer) + message('user', quotedAnswer));
  assert.equal((await quoted.parse()).pendingQuestionCount, 3, 'a quoted reply settles one question and keeps its sibling');
  fs.appendFileSync(file, reply('other', 0) + message('user', '> 采用哪个方案？') +
    message('user', '> 采用哪个方案？\n没有空行') + message('user', '> 采用哪个方案？\n\n> 另一段引用') +
    message('user', '转述\n> 采用哪个方案？\n\n原回答'));
  assert.equal((await quoted.parse()).pendingQuestionCount, 2, 'a complete leading quote and a separate answer are required');
  fs.appendFileSync(file, line('event_msg', { type: 'user_message', message: '> 采用哪个方案？\n\n方案一' }));
  assert.equal((await quoted.parse()).pendingQuestionCount, 1, 'the user_message envelope can also carry the answer');

  fs.writeFileSync(file, meta + filler.repeat(40) + request('archive', questionTitle, sameTitle) + receipt('archive', true) +
    message('user', quotedAnswer) + filler.repeat(80) +
    line('event_msg', { type: 'user_message', message: '> 采用哪个方案？\n\n方案二' }) + filler.repeat(600) +
    line('event_msg', { type: 'token_count', info: { model_context_window: 128000 } }));
  const historical = await parser().parse();
  assert.equal(historical.partialHistory, true);
  assert.match(historical.session.title, /在哪个平台上线/, 'the first quoted user prompt still supplies the title');
  assert.equal(historical.pendingQuestionCount, 0, 'quotes in both user message envelopes survive a bounded cold read');
  console.log('test-async-questions: PASS');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
