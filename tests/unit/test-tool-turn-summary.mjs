import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RolloutParser } from '../../dist/collectors/rollout.js';
import { renderHud } from '../../dist/render/header.js';
import { renderToolsLine, renderTurnActivityLine, visibleToolActivity } from '../../dist/render/lines/activity-line.js';
import { stripAnsi, visualLength } from '../../dist/render/colors.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-tool-turn-'));
const file = path.join(root, 'rollout.jsonl');
let now = Date.now() - 10_000;
const entry = (type, payload) => JSON.stringify({ type, timestamp: new Date(now += 100).toISOString(), payload }) + '\n';
const meta = id => entry('session_meta', { id, cwd: root, timestamp: new Date(now).toISOString() });
const event = (type, data) => entry('event_msg', { type, ...data });
const start = turn_id => event('task_started', { turn_id });
const item = (type, call_id, data) => entry('response_item', { type, call_id, ...data });
const command = (cmd, exit_code) => event('item_completed', {
  turn_id: 'first', item: { type: 'CommandExecution', command: ['/bin/bash', '-lc', cmd], exit_code },
});
const success = (id, cmd) =>
  item('function_call', id, { name: 'exec_command', arguments: { cmd } }) +
  item('function_call_output', id, { output: { success: true } });
const read = async () => {
  const parser = new RolloutParser();
  parser.setRolloutPath(file);
  return parser.parse();
};

try {
  const parser = new RolloutParser();
  parser.setRolloutPath(file);
  fs.writeFileSync(file, meta('one') + start('first') +
    item('custom_tool_call', 'script', { name: 'exec',
      input: 'await tools.exec_command(first); await tools.exec_command(second);' }) +
    command('git status', 0));
  const initial = await parser.parse();
  fs.appendFileSync(file, command('npm test --token PRIVATE_VALUE', 7) +
    item('custom_tool_call_output', 'script', { output: 'Script completed' }));
  const failedAt = now;
  const failed = await parser.parse();
  assert.equal(failed.toolActivity.turn.lastFailure.target, 'npm test');
  assert.equal(failed.toolActivity.turn.lastFailure.result.exitCode, 7);
  assert.doesNotMatch(JSON.stringify(failed.toolActivity), /PRIVATE_VALUE/);
  assert.equal(initial.toolActivity.turn.lastFailure, undefined, 'committed snapshots stay immutable');
  fs.appendFileSync(file, start('first') + Array.from({ length: 12 }, (_, i) =>
    success('ok-' + i, i < 8 ? 'git status -sb' : 'npm run build')).join(''));
  const busy = await parser.parse();
  assert.equal(busy.toolActivity.turn.calls, 13, 'a wrapper counts once, a repeated start does not reset it');
  assert.equal(busy.toolActivity.recentCalls.length, 10);
  assert.ok(!busy.toolActivity.recentCalls.some(call => call.status === 'error'));
  assert.deepEqual((await read()).toolActivity, busy.toolActivity);
  assert.equal(visibleToolActivity(busy, failedAt + 60_000).recentCalls.length, 0);
  assert.equal(visibleToolActivity(busy, failedAt + 59_999).recentCalls[0].id, 'script');
  const concurrent = { ...visibleToolActivity(busy, now), totalCalls: 14,
    runningCalls: [{ id: 'open', name: 'exec_command', target: 'git status', status: 'running', timestamp: new Date(now) }] };
  for (const width of [24, 40, 60, 80, 120]) {
    const row = renderToolsLine(concurrent, width, now + 200);
    assert.match(stripAnsi(row), /exit 7/);
    assert.ok(visualLength(row) <= width);
  }

  const frame = (data, layoutPreset) => renderHud({
    ...data, layoutPreset, config: {}, git: { isGitRepo: false }, project: { cwd: root, projectName: 'demo' },
  }, { width: 160, maxLines: 8 }).map(stripAnsi).join('\n');
  for (const layout of ['standard', 'coexist']) {
    const compact = frame(busy, layout);
    assert.match(compact, /13 tool calls this turn/);
    assert.match(compact, /npm test .*exit 7/);
    assert.doesNotMatch(compact, /PRIVATE_VALUE|git status|npm run build/);
    process.env.CODEX_HUD_TOOL_DETAILS = 'off';
    assert.match(frame(busy, layout), /exit 7/);
    assert.doesNotMatch(frame(busy, layout), /npm test|PRIVATE_VALUE/);
    delete process.env.CODEX_HUD_TOOL_DETAILS;
    process.env.CODEX_HUD_DETAILS = 'full';
    const expanded = frame(busy, layout);
    assert.match(expanded, /×6 \(git status\) 600ms total/);
    assert.match(expanded, /×4 \(npm run build\) 400ms total/);
    assert.equal(expanded.match(/exit 7/g).length, 1);
    delete process.env.CODEX_HUD_DETAILS;
  }

  fs.appendFileSync(file, event('task_complete', { turn_id: 'first' }));
  const idle = await parser.parse();
  assert.doesNotMatch(frame(idle, 'standard'), /exit 7/);
  fs.appendFileSync(file, start('next'));
  const next = await parser.parse();
  assert.deepEqual(next.toolActivity.turn, { calls: 0, partial: false,
    timing: { startedAtMs: now, endedAtMs: undefined, toolMs: 0, partial: false } });
  assert.deepEqual(next.toolActivity.recentFailures, [{
    name: 'exec', summary: 'npm test', endedAtMs: failedAt, exitCode: 7, turnId: 'first',
  }]);
  assert.doesNotMatch(frame(next, 'coexist'), /exit 7|13 tool calls/);
  fs.appendFileSync(file, success('new', 'pytest -q') + success('new2', 'pytest -v'));
  const recent = await parser.parse();
  assert.equal(renderToolsLine(visibleToolActivity(recent, now), 120, now), null,
    'no stale failure or completed history in compact mode');
  process.env.CODEX_HUD_DETAILS = 'full';
  const history = visibleToolActivity(recent, now);
  const line = stripAnsi(renderToolsLine(history, 100, now));
  assert.match(line, /×2: pytest 200ms total/);
  assert.doesNotMatch(line, /npm test|exit 7/);
  for (let width = 24; width <= 120; width++) {
    assert.ok(visualLength(renderToolsLine(history, width, now)) <= width);
  }
  process.env.CODEX_HUD_TOOL_DETAILS = 'full';
  const detailed = stripAnsi(renderToolsLine(history, 120, now));
  assert.match(detailed, /pytest -v/);
  assert.doesNotMatch(detailed, /×2/, 'full mode keeps different arguments distinct');
  delete process.env.CODEX_HUD_TOOL_DETAILS;
  delete process.env.CODEX_HUD_DETAILS;

  fs.appendFileSync(file, event('mcp_tool_call_end', {
    call_id: 'mcp', invocation: { server: 'local', tool: 'check' }, duration: { secs: 90, nanos: 0 },
    result: { Err: 'failed' },
  }));
  const mcp = await parser.parse();
  assert.equal(visibleToolActivity(mcp, now + 59_999).recentCalls[0].id, 'mcp');
  assert.equal(visibleToolActivity(mcp, now + 60_000).recentCalls.length, 0,
    'a standalone MCP end already marks completion even when runtime is known');

  // Opaque argv is neither an authorization to show the last argument nor
  // evidence that the command immediately before or after this one failed.
  fs.writeFileSync(file, meta('opaque') + start('first') +
    item('custom_tool_call', 'opaque', { name: 'exec', input: 'await tools.exec_command(cmd);' }) +
    command('git status', 0) + event('item_completed', { turn_id: 'first', item: {
      type: 'CommandExecution', command: ['helper', 'PRIVATE_ARGV'], exit_code: 8,
    } }) + command('npm test', 0) + item('custom_tool_call_output', 'opaque', { output: 'Script completed' }));
  const opaque = (await read()).toolActivity.turn.lastFailure;
  assert.equal(opaque.result.exitCode, 8);
  assert.doesNotMatch(JSON.stringify(opaque), /git status|npm test|PRIVATE_ARGV/);

  const other = path.join(root, 'other.jsonl');
  fs.writeFileSync(other, meta('two'));
  parser.setRolloutPath(other);
  assert.equal((await parser.parse()).toolActivity.turn, undefined);

  // A bounded cold read cannot count omitted calls. Later turns fully in the tail can be exact.
  fs.writeFileSync(file, meta('three') + start('long') + success('old', 'git status') +
    item('function_call_output', 'large', { output: 'x'.repeat(2_400_000) }) +
    event('token_count', {}) + success('latest', 'pytest'));
  const partial = await read();
  assert.deepEqual(partial.toolActivity.turn, { calls: 1, partial: true,
    timing: { startedAtMs: now - 600, endedAtMs: undefined, toolMs: 200, partial: false } });
  assert.match(stripAnsi(renderTurnActivityLine(partial.turnActivity, 120, now, 0, partial.toolActivity.turn)), /≥1 tool call this turn/);
  fs.appendFileSync(file, start('tail') + success('after', 'git log'));
  assert.deepEqual((await read()).toolActivity.turn, { calls: 1, partial: false,
    timing: { startedAtMs: now - 200, endedAtMs: undefined, toolMs: 100, partial: false } });
  console.log('test-tool-turn-summary: PASS');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
