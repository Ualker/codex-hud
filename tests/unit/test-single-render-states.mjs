import assert from 'node:assert/strict';

import { headerControlAt, invalidateRenderedFrame, renderToStdout } from '../../dist/render/index.js';
import { stripAnsi, visualLength } from '../../dist/render/colors.js';
import { setHudDetails } from '../../dist/render/detail-level.js';
import { setToolDetailsMode } from '../../dist/render/lines/activity-line.js';

const now = Date.now();
const ago = seconds => new Date(now - seconds * 1000);
const phase = phase => ({ phase, since: ago(40), turnStartedAtMs: ago(60).getTime(), lastActivityAt: ago(1) });
const running = { name: 'exec', status: 'running', timestamp: ago(10), id: 'live', target: 'npm test' };
const base = {
  config: { model: 'gpt-6-astra' }, git: { isGitRepo: false },
  session: { id: 'thread-A', title: '多会话终端更新和交互测试', approvalPolicy: 'on-request',
    sandboxMode: 'workspace-write', cwd: '/work/task', serviceTier: 'fast' },
  project: { projectName: 'task', cwd: '/work/task', mcpCount: 6, skillsCount: 17, hooksCount: 2 },
  turnActivity: phase('running-tool'), contextUsage: { percent: 28, total: 10000, used: 2800, compactCount: 3 },
  toolActivity: { totalCalls: 13, turn: { calls: 13 }, runningCalls: [running], recentCalls: [running] },
  planProgress: { totalSteps: 2, completedSteps: 1, steps: [{ step: 'Accepted plan', status: 'in_progress' }],
    lastUpdate: ago(20) },
};
const exhausted = { used_percent: 100, window_minutes: 300, resets_at: now / 1000 + 3600 };
const approval = { ...base, turnActivity: phase('awaiting-approval'), pendingQuestionCount: 2 };
const failed = { ...base, turnActivity: phase('failed'), collectorHealth: { rollout: { status: 'error' } },
  toolActivity: { totalCalls: 13, turn: { calls: 13, lastFailure: {
    ...running, status: 'error', endedAtMs: now - 1500, duration: 16000,
    result: { kind: 'exited', exitCode: 127 },
    summary: 'npm test -- --runInBand tests/unit/test-single-layout-priority.mjs',
  } }, recentCalls: [], runningCalls: [] } };

function paint(data, columns, rows) {
  const write = process.stdout.write;
  process.stdout.columns = columns;
  process.stdout.rows = rows;
  invalidateRenderedFrame();
  let text = '';
  process.stdout.write = value => { text += value; return true; };
  try {
    renderToStdout(data);
  } finally {
    process.stdout.write = write;
  }
  const lines = stripAnsi(text).split('\n');
  assert.equal(lines.length, rows);
  assert.ok(lines.every(line => visualLength(line) <= columns));
  if (data.labelDraft === undefined && columns >= 25) {
    assert.match(lines[0], /\[view\] \[\?\]/);
    const view = visualLength(lines[0].split('[view]')[0]) + 1;
    assert.equal(headerControlAt(view, 1), 'view');
    assert.equal(headerControlAt(view + 9, 1), 'help');
  }
  return lines;
}

for (const layoutPreset of ['standard', 'coexist']) {
  setHudDetails(false);
  setToolDetailsMode('targets');
  for (const height of [1, 2, 3, 4]) {
    const labelDraft = '用户反馈处理进度'.repeat(4) + '-v25.1';
    const rows = paint({ ...base, layoutPreset, labelDraft }, 40, height);
    assert.match(rows[height === 1 ? 0 : 1], /-v25\.1\|$/);
    assert.doesNotMatch(rows.join('\n'), /hidden/);
    if (height > 1) assert.match(rows.join('\n'), /Enter: save.*Esc: cancel/);
  }

  for (let width = 25; width <= 48; width++) {
    const both = { primary: exhausted, secondary: { ...exhausted, window_minutes: 10080 } };
    const alerts = paint({ ...approval, layoutPreset, rateLimits: both }, width, 1)[0];
    assert.match(alerts, /(?:Approval|Ask|▲).*Q2.*5h.*7d 0%/);
    assert.doesNotMatch(alerts.slice(0, alerts.indexOf('7d 0%')), /…/, 'the alert cells fit before the optional title');
    const action = paint({ ...approval, layoutPreset }, width, 2)[1];
    assert.match(action, /Approval.*(?:Q2|2 to answer)/, 'hidden rows cannot truncate a question count');
    const error = paint({ ...failed, layoutPreset }, width, 3)[2];
    assert.match(error, /exit 127.*\+\d+/);
  }
  setToolDetailsMode('full');
  for (const width of [60, 80]) {
    const error = paint({ ...failed, layoutPreset }, width, 3)[2];
    assert.match(error, /npm test.*exit 127.*\+\d+ hidden/);
  }

  const toolActivity = { ...failed.toolActivity, turn: { calls: 2, lastFailure: {
    name: 'update_plan', status: 'error', id: 'bad-plan', timestamp: ago(3),
    endedAtMs: now - 1500, result: { kind: 'completed', wallTimeMs: 500 },
  } } };
  const rejected = paint({ ...base, layoutPreset, toolActivity, turnActivity: phase('thinking') }, 100, 7);
  assert.match(rejected.join('\n'), /✗ update_plan/);
  assert.match(rejected.join('\n'), /Accepted plan/);

  const complete = { totalSteps: 1, completedSteps: 1, steps: [{ step: 'Previous task', status: 'completed' }],
    lastUpdate: ago(80) };
  const next = { ...base, layoutPreset, planProgress: complete, turnActivity: phase('thinking'), toolActivity: undefined };
  assert.doesNotMatch(paint(next, 80, 5).join('\n'), /Previous task/);
  const current = { ...next, planProgress: { ...complete, lastUpdate: ago(10) } };
  assert.match(paint(current, 80, 5).join('\n'), /Previous task/);

  assert.match(paint({ ...base, layoutPreset }, 60, 4)[0], /\[workspace-write\]/);
  setHudDetails(true);
  const narrowDetails = paint(next, 25, 12).join('\n');
  assert.match(narrowDetails, /Approval: ask/);
  assert.match(narrowDetails, /Sandbox: workspace-write/);
  assert.match(narrowDetails, /Hooks: 2/);
  for (const height of [3, 4, 5, 6, 8]) {
    const unrestricted = { ...next, session: { ...next.session, sandboxMode: 'danger-full-access', approvalPolicy: 'never' } };
    assert.equal(paint(unrestricted, 60, height).join('\n').match(/FULL ACCESS/g)?.length, 1);
  }
  for (const width of [40, 60, 140]) {
    const details = paint(next, width, 12).join('\n');
    for (const value of ['Approval: ask for approval', 'Sandbox: workspace-write', 'Fast: on',
      'MCP configured: 6', 'Skills enabled: 17', 'Hooks: 2', 'Previous task']) {
      assert.ok(details.includes(value), layoutPreset + ' ' + width + ' misses ' + value + '\n' + details);
    }
    assert.doesNotMatch(details, /\[workspace-write\]/, 'the detailed permission row replaces the badge');
  }
}

setHudDetails(false);
setToolDetailsMode('targets');
const notice = paint({ ...base, uiNotice: 'Tool text: targets · t cycle', uiNoticeShort: 't targets' }, 32, 4);
assert.match(notice.join('\n'), /(?:Tool text:|t) targets/);
for (const width of [25, 26, 32, 40]) assert.match(paint(base, width, 1)[0], /72% left/);
for (const width of [80, 100, 120, 140]) {
  for (const percent of [28, 85]) {
    const rows = paint({ ...base, contextUsage: { ...base.contextUsage, percent } }, width, 4);
    assert.match(rows[1], /Running tool.*exec: npm test/);
    assert.match(rows[2], /Ctx:.*% left/);
    assert.match(rows[3], /Accepted plan/);
  }
}

console.log('test-single-render-states: PASS');
