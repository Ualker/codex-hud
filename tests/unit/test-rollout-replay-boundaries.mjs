import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RolloutParser } from '../../dist/collectors/rollout.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-replay-'));
const file = path.join(root, 'rollout.jsonl');
let clock = Date.parse('2026-12-25T00:00:00Z');
const row = (type, payload) => ({ timestamp: new Date(clock += 1000).toISOString(), type, payload });
const event = (type, turn_id, fields) => row('event_msg', { type, turn_id, ...fields });
const item = (type, call_id, fields) => row('response_item', { type, call_id, ...fields });
const ask = (call, turn_id) => item('function_call', call, {
  name: 'request_user_input_async', turn_id, arguments: JSON.stringify({ questions: [{ title: call }] }),
});
const accepted = (call, turn_id) => item('function_call_output', call, {
  internal_chat_message_metadata_passthrough: { turn_id }, output: '{"accepted":true}',
});
const command = (call_id, cmd, exit_code) => event('item_completed', 'B', {
  item: { type: 'CommandExecution', id: 'exec-' + clock, call_id,
    command: ['/bin/sh', '-c', cmd], cwd: 'file:///tmp/new%20dir', exit_code },
});
const shell = call => item('custom_tool_call', call, {
  name: 'exec', input: 'await tools.exec_command({cmd: "pwd"}); await tools.exec_command({cmd: "npm test"})',
});
const meta = row('session_meta', { id: 'root', cwd: root });
const append = (...records) => fs.appendFileSync(file, records.map(record => JSON.stringify(record) + '\n').join(''));
function reader() {
  const parser = new RolloutParser();
  parser.setRolloutPath(file, 'root');
  return parser;
}
const create = (...records) => {
  fs.writeFileSync(file, '');
  append(meta, ...records);
  return reader();
};

try {
  for (const early of [true, false]) {
    // A terminal receipt, a request and a replayed start from A are all
    // stale. Test both sides of the 2 MiB boundary with an open script in B.
    const old = event('task_started', 'A', { model_context_window: 64000 });
    const live = create(old, ask('old', 'A'), event('task_complete', 'A'),
      event('task_started', 'B', { model_context_window: 128000 }),
      item('reasoning', undefined, { content: 'x'.repeat(80000) }),
      accepted('old', 'A'), ask('stale', 'A'), accepted('stale'),
      ask('live', 'B'), accepted('live', 'B'), shell('f'),
      command(undefined, 'pwd', 0), shell('sibling'),
      command('f', 'npm test', 7), command('f', 'not the first failure', 3),
      command('stale', 'unknown', 5), command(undefined, 'ambiguous', 1));
    if (early) append(old);
    await live.parse();
    append(item('function_call_output', 'padding', { output: 'x'.repeat(2400000) }));
    if (!early) append(old);
    append(event('token_count', 'B', { info: { last_token_usage: { total_tokens: 42000 } } }));
    const reopened = reader();
    for (const parser of [live, reopened]) {
      const result = await parser.parse();
      assert.equal(result.partialHistory, parser === reopened);
      assert.equal(result.pendingQuestionCount, 1);
      assert.equal(result.tokenUsage.model_context_window, 128000);
      assert.equal(result.turnActivity.turnId, 'B');
      assert.deepEqual(result.toolActivity.runningCalls.map(call => call.id), ['f', 'sibling']);
    }
    append(item('custom_tool_call_output', 'f', { output: 'Script completed' }),
      item('custom_tool_call_output', 'sibling', { output: 'Script completed' }), event('task_complete', 'B'));
    for (const parser of [live, reopened, reader()]) {
      const result = await parser.parse();
      const { lastFailure } = result.toolActivity.turn;
      assert.equal(lastFailure.id, 'f');
      assert.equal(lastFailure.result.exitCode, 7);
      assert.equal(lastFailure.summary, 'npm test');
      assert.equal(lastFailure.workdir, '/tmp/new dir');
      assert.equal(result.toolActivity.recentCalls.find(c => c.id === 'sibling').status, 'completed');
      assert.equal(result.turnActivity.phase, 'idle');
      assert.equal(result.turnActivity.turnId, 'B');
    }
  }

  const script = create(event('task_started', 'B'), shell('unified'),
    command(undefined, 'npm test', 8), command(undefined, 'pwd', 0));
  await script.parse();
  append(item('function_call_output', 'padding', { output: 'x'.repeat(2400000) }),
    event('token_count', 'B'), event('task_complete', 'B'));
  for (const parser of [script, reader()]) {
    const failed = (await parser.parse()).toolActivity.turn.lastFailure;
    assert.equal(failed.id, 'unified');
    assert.equal(failed.result.exitCode, 8, 'a unique untagged command keeps its failure on turn-end');
  }

  const questions = create(event('task_started', 'A'), ask('a'), accepted('a'),
    event('task_started', 'B'), ask('b'), accepted('b'));
  assert.equal((await questions.parse()).pendingQuestionCount, 2);
  append(event('turn_aborted', 'A'));
  const current = await questions.parse();
  assert.equal(current.turnActivity.phase, 'thinking');
  assert.equal(current.pendingQuestionCount, 1);
  append(event('turn_aborted'));
  assert.equal((await questions.parse()).pendingQuestionCount, 0);
  const finished = create(event('task_started', 'A'), ask('a'), accepted('a'),
    event('task_complete', 'A'), event('turn_aborted'));
  assert.equal((await finished.parse()).pendingQuestionCount, 1, 'an unscoped abort cannot cancel a finished turn');
  assert.equal((await finished.parse()).turnActivity.phase, 'idle');
  const failed = create(event('task_started', 'A'), event('task_complete', 'A', { error: { message: 'failed' } }));
  const failure = await failed.parse();
  append(event('turn_aborted'));
  for (const parser of [failed, reader()]) {
    const after = await parser.parse();
    assert.deepEqual(after.turnActivity, failure.turnActivity);
    assert.deepEqual(after.lastEventTime, failure.lastEventTime);
  }

  const quota = used_percent => ({ limit_id: 'codex',
    primary: { used_percent, window_minutes: 300 }, secondary: { used_percent: 25, window_minutes: 10080 } });
  const usage = (turn, total_tokens, fields = {}) => event('token_count', turn, {
    info: { last_token_usage: { total_tokens }, total_token_usage: { total_tokens }, model_context_window: 128000 },
    ...fields,
  });
  for (const inHistory of [false, true]) {
    const active = create(event('task_started', 'A'), usage('A', 500), event('task_complete', 'A'),
      event('task_started', 'B'), usage('B', 42000, { rate_limits: { ...quota(13), spend_control_reached: true } }));
    await active.parse();
    const late = usage('A', 500, { rate_limits: { ...quota(17), spend_control_reached: null } });
    if (inHistory) append(late);
    append(item('reasoning', undefined, { content: 'x'.repeat(2400000) }));
    append(inHistory ? event('token_count', 'B', { info: null }) : late);
    const reopened = reader();
    for (const parser of [active, reopened]) {
      const result = await parser.parse();
      assert.equal(result.partialHistory, parser === reopened);
      assert.equal(result.tokenUsage.last_token_usage.total_tokens, 42000, 'an older turn cannot reset context');
      assert.equal(result.rateLimits.primary.used_percent, 17, 'the same event can still update account quota');
      assert.equal(result.rateLimits.spend_control_reached, true, 'a full pair of windows cannot release a control');
      assert.equal(result.protocolHealth.malformedLines, 0);
    }
    append(event('task_complete', 'B'), usage('B', 43000, { rate_limits: { ...quota(18), spend_control_reached: false } }));
    for (const parser of [active, reopened, reader()]) {
      const final = await parser.parse();
      assert.equal(final.tokenUsage.last_token_usage.total_tokens, 43000, 'same-turn final receipts remain valid');
      assert.equal(final.rateLimits.spend_control_reached, false);
    }
    append(usage(undefined, 44000));
    assert.equal((await active.parse()).tokenUsage.last_token_usage.total_tokens, 44000);
  }

  const concurrent = create(event('task_started', 'A'),
    item('function_call_output', 'large', { output: 'x'.repeat(4567890) }), row('compacted', {}));
  const results = await Promise.all(Array.from({ length: 4 }, () => concurrent.parse()));
  assert.deepEqual(results.map(result => result.compactCount), [0, 1, 1, 1]);
  assert.equal(concurrent.getDiagnostics().offset, fs.statSync(file).size);

  const poolChange = create(event('task_started', 'active'),
    usage('active', 5000, { rate_limits: { ...quota(19), spend_control_reached: true } }),
    event('rate_limit', undefined, { rate_limits: { limit_id: 'other', spend_control_reached: false } }));
  await poolChange.parse();
  append(item('reasoning', undefined, { content: 'x'.repeat(2400000) }),
    usage('active', 5500, { rate_limits: { ...quota(15), limit_id: 'other', spend_control_reached: null } }));
  for (const parser of [poolChange, reader()]) {
    const result = await parser.parse();
    assert.equal(result.rateLimits.limit_id, 'other');
    assert.equal(result.rateLimits.spend_control_reached, false, 'the preceding pool cannot reassert its block');
    assert.equal(result.rateLimits.primary.used_percent, 15);
  }
  console.log('test-rollout-replay-boundaries: PASS');
} finally {
  fs.rmSync(root, { recursive: true });
}
