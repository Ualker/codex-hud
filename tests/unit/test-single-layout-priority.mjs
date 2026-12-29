import assert from 'node:assert/strict';
import { renderHud } from '../../dist/render/header.js';
import { fitLinesToViewport } from '../../dist/render/index.js';
import { stripAnsi, visualLength } from '../../dist/render/colors.js';
import { rateLimitAlertKind } from '../../dist/collectors/rate-limit-windows.js';
import { renderToolsLine, renderTurnActivityLine, visibleToolActivity } from '../../dist/render/lines/activity-line.js';
import { setToolDetailsMode } from '../../dist/render/lines/tool-display.js';

const now = Date.now();
const ago = seconds => new Date(now - seconds * 1000);
const phase = phase => ({ phase, since: ago(42), lastActivityAt: ago(1) });
const project = { cwd: '/work/demo', projectName: 'demo' };
const task = {
  config: { model: 'gpt-6' }, git: { isGitRepo: false }, project,
  session: { id: 'live', cwd: project.cwd, title: '修复多会话里重复显示以及刷新终端保持原有会话身份的测试 A100',
    sandboxMode: 'danger-full-access', approvalPolicy: 'never', serviceTier: 'fast' },
  contextUsage: { used: 12000, total: 60000, percent: 20 },
  turnActivity: phase('running-tool'),
  toolActivity: { totalCalls: 13, recentCalls: [], turn: { calls: 13, partial: false },
    runningCalls: [{ id: 'live', name: 'exec', status: 'running', timestamp: ago(10), target: 'npm test' }] },
};
const frame = (data, width, maxLines) => {
  const raw = renderHud(data, { width, maxLines, reservedRow1Width: 11 });
  const rows = fitLinesToViewport(raw, maxLines, width).map(stripAnsi);
  assert.ok(rows.every(row => visualLength(row) <= width), rows.join('\n'));
  return rows;
};

// Work should not reflow the title or displace permissions. At 120 columns
// one known live command can share the phase row, leaving both clocks visible.
setToolDetailsMode('targets');
for (const width of [32, 60, 72, 100, 119, 120, 139]) {
  const active = frame(task, width, 5);
  const idle = frame({ ...task, turnActivity: phase('idle'), toolActivity: undefined }, width, 5);
  assert.equal(active[0], idle[0]);
  assert.match(active[0], /修复.*\[FULL ACCESS\]/);
  assert.equal(active.join('\n').match(/FULL ACCESS/g).length, 1);
  if (width >= 60) assert.match(active[0], /A100/);
  assert.match(active[1], /Running tool \d+s/);
  assert.match(active[width >= 120 ? 1 : 2], /exec: npm test +\d+s/);
  assert.match(active[width >= 120 ? 2 : 3], /Ctx:.*20% used/);
}

const primary = { used_percent: 100, window_minutes: 300, resets_at: now / 1000 + 3600 };
const urgent = {
  ...task, pendingQuestionCount: 2, turnActivity: phase('awaiting-approval'),
  rateLimits: { primary }, collectorHealth: { rollout: { status: 'error' } },
};
assert.equal(rateLimitAlertKind(urgent.rateLimits, now), null, 'the visual gauge alone does not send a notification');
const lastFailure = { id: 'old', name: 'exec', status: 'error', target: 'npm test', timestamp: ago(180),
  endedAtMs: now - 179000, result: { kind: 'exited', exitCode: 7 } };
const failed = {
  ...task, turnActivity: phase('failed'), collectorHealth: urgent.collectorHealth,
  toolActivity: { ...task.toolActivity, runningCalls: [], turn: { ...task.toolActivity.turn, lastFailure } },
};
for (const layoutPreset of ['standard', 'coexist']) {
  for (const height of [2, 3, 4]) {
    const lines = frame({ ...urgent, layoutPreset }, 60, height);
    assert.match(lines[1], /Approval needed.*2 to answer/);
    assert.match(lines[Math.min(2, height - 1)], /5h 0% left/);
    assert.equal(lines.join('\n').match(/5h 0%/g).length, 1);
  }
  const secondary = { ...primary, window_minutes: 10080 };
  const both = frame({ ...urgent, layoutPreset, rateLimits: { primary, secondary } }, 32, 3);
  assert.match(both[2], /^5h 0% 7d 0% \+\d+ hidden$/);
  const expired = frame({ ...urgent, layoutPreset,
    rateLimits: { primary: { ...primary, resets_at: now / 1000 - 1 } } }, 60, 3);
  assert.doesNotMatch(expired.join('\n'), /5h 0%/);

  const error = frame({ ...failed, layoutPreset }, 60, 3);
  assert.match(error[1], /Turn failed/);
  assert.match(error[2], /exec: npm test exit 7/);
  setToolDetailsMode('off');
  const privateError = frame({ ...failed, layoutPreset }, 60, 3);
  assert.match(privateError[2], /exit 7/);
  assert.doesNotMatch(privateError.join('\n'), /npm test/);
  assert.doesNotMatch(frame({ ...task, layoutPreset }, 139, 5).join('\n'), /npm test/);
  setToolDetailsMode('targets');
}
assert.deepEqual(visibleToolActivity({ ...failed, turnActivity: phase('thinking') }, now).recentCalls, []);

const receipt = (seconds, pending = 0) => stripAnsi(renderTurnActivityLine({
  ...phase('idle'), since: ago(seconds), lastTurnDurationMs: 12000,
}, 120, now, pending, task.toolActivity.turn, 2));
assert.match(receipt(1), /Completed in 12s.*13 tool calls.*2 active agents/);
assert.doesNotMatch(receipt(8), /Completed|active agents/);
assert.doesNotMatch(receipt(1, 1), /Completed|active agents/);

const cells = ['g17:23', 'g17:24'].map(cellId => ({ name: 'exec', status: 'completed',
  timestamp: ago(2), target: 'npm test', result: { kind: 'yielded', cellId } }));
const yielded = stripAnsi(renderToolsLine({ runningCalls: [], recentCalls: cells, totalCalls: 2 }, 100, now));
assert.match(yielded, /↻.*cell g17:24.*↻.*cell g17:23/);
assert.doesNotMatch(yielded, /✓|×|session/);

const waiting = {
  config: task.config, git: task.git, project,
  bindingInfo: { source: 'unbound', waitingReason: 'Waiting for confirmed connection ownership',
    lastCheckAt: now - 2000, paneId: '%2', tuiPid: 135, daemonConnectionId: 0 },
};
assert.match(frame(waiting, 60, 3)[1], /Verifying session ownership.*retrying.*i info/);
const info = frame({ ...waiting, inspectionVisible: true }, 80, 12).join('\n');
assert.match(info, /Reason: Waiting for confirmed connection ownership/);
assert.match(info, /Checked \d+s ago.*Retrying automatically/);
assert.match(info, /Main pane: %2.*Codex PID: 135/);
assert.match(info, /Connection: 0/);
assert.match(info, /codex-hud --doctor/);
const sync = frame({ ...task, collectorHealth: { publication: { status: 'error' } } }, 80, 5);
assert.match(sync.join('\n'), /Overview sync pending.*retrying/);

console.log('test-single-layout-priority: PASS');
