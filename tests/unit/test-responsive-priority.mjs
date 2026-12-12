import assert from 'node:assert/strict';
import { renderHud } from '../../dist/render/header.js';
import { stripAnsi, visualLength } from '../../dist/render/colors.js';

const now = new Date();
const phase = phase => ({ phase, since: now, lastActivityAt: now });
const idle = {
  config: { model: 'gpt-6' }, git: { isGitRepo: false },
  project: { cwd: '/work/demo', projectName: 'demo' },
  session: { id: 'hud', title: 'Build docs', cwd: '/work/demo', startTime: now,
    sandboxMode: 'danger-full-access', approvalPolicy: 'never' },
  contextUsage: { percent: 20, used: 2000, total: 10000 },
  turnActivity: phase('idle'),
};
const peers = { approvals: 1, questions: 2, issues: 0 };
const render = (data, height, width = 110, reservedRow1Width = 11) => {
  const measure = { wantedRows: 0 };
  const lines = renderHud(data, { width, maxLines: height, reservedRow1Width, measure }).map(stripAnsi);
  assert.ok(lines.every(line => visualLength(line) <= width));
  return { measure, lines };
};

// A transient teaching hint must not demand another row for permissions
// that already fit beside the heading and compact controls.
const steady = render(idle, 8);
const teaching = render(idle, 8, 110, 70);
assert.equal(steady.measure.wantedRows, 3);
assert.equal(teaching.measure.wantedRows, steady.measure.wantedRows);
assert.match(teaching.lines[0], /Build docs.*FULL ACCESS/);
assert.match(teaching.lines[1], /Idle/);
assert.ok(teaching.lines.some(line => line.includes('80% left')));
assert.equal(render(idle, 1).measure.wantedRows, steady.measure.wantedRows,
  'the one-row fallback can see when a taller layout is needed');

for (const layoutPreset of ['standard', 'coexist']) {
  const withPeers = { ...idle, layoutPreset, peerSummary: peers };
  const { lines, measure } = render(withPeers, 4);
  const index = lines.findIndex(row => row.includes('Other sessions'));
  assert.ok(index > 0 && index < 4, 'peer issues receive an actionable row');
  assert.equal(measure.peerSummaryRow, index, 'zero-based row is measured after compression');
  assert.equal(measure.peerSummaryWidth, visualLength(lines[index]));
  assert.equal(render(idle, 4).measure.peerSummaryRow, undefined);

  const busy = { ...withPeers, turnActivity: phase('running-tool'),
    toolActivity: { totalCalls: 1, recentCalls: [
      { id: 'live', name: 'exec_command', status: 'running', timestamp: now, summary: 'npm test' },
    ] },
  };
  const narrow = render(busy, 3, 60).lines.slice(0, 3);
  assert.ok(narrow.some(line => line.includes('exec_command') || line.includes('npm test')), 'live work stays visible');
  const single = render(busy, 1);
  assert.ok(single.measure.wantedRows > 1, 'a new tool can grow a one-row pane');
  assert.equal(single.measure.peerSummaryRow, undefined);
  const done = { ...idle, layoutPreset, planProgress: { completedSteps: 1, totalSteps: 1,
    steps: [{ step: 'Archived plan', status: 'completed' }] } };
  assert.doesNotMatch(render(done, 8).lines.join('\n'), /Archived plan/);
  process.env.CODEX_HUD_DETAILS = 'full';
  assert.match(render(done, 8).lines.join('\n'), /Archived plan/, 'finished plans remain in full details');
  delete process.env.CODEX_HUD_DETAILS;
  const pending = { ...busy, pendingQuestionCount: 1, turnActivity: phase('awaiting-approval'),
    rateLimits: { primary: { used_percent: 100, window_minutes: 300, resets_at: now.getTime() / 1000 + 3600 } } };
  const tight = render(pending, 2, 80);
  assert.match(tight.lines[0], /FULL ACCESS/);
  assert.match(tight.lines[1], /Approval needed.*1 to answer.*5h 0% left/);
  assert.equal(tight.measure.peerSummaryRow, undefined, 'a hidden peer row is not clickable');
  assert.ok(tight.measure.wantedRows > 2, 'instant growth sees the full demand behind compact alerts');
  const failed = render({ ...withPeers, turnActivity: phase('failed') }, 3);
  assert.match(failed.lines[1], /Turn failed/);
}

console.log('test-responsive-priority: PASS');
