import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

const zh = process.argv[2] === 'zh';
process.env.CODEX_HUD_LANG = zh ? 'zh' : 'en';
const { renderOverviewLayout } = await import('../../dist/render/overview.js');
const { renderInspection } = await import('../../dist/render/inspection.js');
const { filteredSessions, overviewStatus } = await import('../../dist/ui/state.js');
const { setHudDetails } = await import('../../dist/render/detail-level.js');
const { setAppearance, stripAnsi, visualLength } = await import('../../dist/render/colors.js');

const phases = ['thinking', 'awaiting-approval', 'idle', 'responding', 'failed', 'idle', 'idle'];
const sessions = phases.map((phase, i) => ({
  id: 'task-' + i, projectName: 'codex', cwd: '/work/codex', title: 'long shared session title',
  tmuxSession: 'codex-hud-' + i + '-2a51592d-20260812135511-57225', tmuxPane: '%' + (1111 + i * 1000),
  turnActivity: { phase }, contextUsage: { percent: 97 },
}));
sessions[1].pendingQuestionCount = 2; // approval and questions belong to one session
sessions[2].pendingQuestionCount = 3;
sessions[6].freshPrompt = true;

function paint(rows, width, selected = 'task-2', height = 12, extra = {}) {
  const measure = { wantedRows: 0 };
  const overview = { namespace: 'test', updatedAt: new Date(), sessions: rows };
  const lines = renderOverviewLayout({
    overview, overviewSelectionId: selected, overviewSelfSessionId: 'task-1', ...extra,
  }, { barWidth: 8 }, width, height, width, measure, true).map(stripAnsi);
  assert.ok(lines.length <= height && lines.every(line => visualLength(line) <= width), lines.join('\n'));
  const active = measure.overviewRows.find(row => row.selected);
  if (active) assert.equal(active.session.id, selected);
  return { lines, active, rows: measure.overviewRows };
}

const full = paint(sessions, 124);
assert.match(full.lines[0], zh ? /2 项等待.*1 项异常.*2 项运行.*2 项空闲/ : /2 waiting.*1 issue.*2 running.*2 idle/);
assert.match(full.lines[full.active.line], zh ? /等待.*3 项待答/ : /Waiting.*3 to answer/);
assert.doesNotMatch(full.lines[full.active.line], /Idle|空闲/);
assert.match(paint(sessions, 32).lines[0], zh ? /3 项待办/ : /3 pending/);
const small = paint(sessions, 80, 'task-2', 4);
assert.match(small.lines[0], zh ? /隐藏 4 条.*2 项等待.*1 项异常.*2 项运行.*2 项空闲/
  : /\+4 hidden.*2 waiting.*1 issue.*2 running.*2 idle/, 'counts include off-screen tasks but not individual questions');
const uncertain = paint([
  { ...sessions[0], unavailable: true }, { ...sessions[1], neverStarted: true },
  { ...sessions[2], pendingQuestionCount: 0, refreshing: true }, { ...sessions[3], turnActivity: { phase: 'exited' } },
], 140);
assert.match(uncertain.lines[0], zh ? /1 项异常.*1 项空闲.*1 项刷新.*1 项退出/ : /1 issue.*1 idle.*1 updating.*1 exited/);
assert.doesNotMatch(uncertain.lines[0], /running|waiting|completed|运行|等待|完成/);
const partial = [sessions[0], sessions[5]].map(row => ({ ...row, refreshing: true }));
const failedRead = { ...sessions[2], unavailable: true };
const incomplete = [...partial, failedRead];
for (const filter of ['running', 'waiting', 'completed']) {
  assert.deepEqual(filteredSessions(incomplete, filter), [], 'a stale turn is not ' + filter);
}
assert.deepEqual(filteredSessions(incomplete, 'attention'), [failedRead]);
assert.equal(overviewStatus(failedRead).attention, 'issues');
const unavailableQueue = paint(incomplete, 120, failedRead.id, 6, { overviewFilter: 'attention' });
assert.match(unavailableQueue.lines[0], zh ? /1 项异常.*2 项核对中/ : /1 issue.*2 checking/);
assert.doesNotMatch(unavailableQueue.lines.join('\n'), /Q3|to answer|待答/);
const details = row => renderInspection({ displayMode: 'overview', overviewInspection: { row, state: 'active' } },
  100, 16, true).map(stripAnsi).join('\n');
assert.match(details(sessions[2]), /Questions awaiting|问题等你回复/);
assert.doesNotMatch(details(sessions[2]), /State: idle|状态 空闲/);
assert.doesNotMatch(details(failedRead), /Questions awaiting|问题等你回复|State: idle|状态 空闲/);
assert.match(details(partial[0]), /Updating session log|正在更新会话日志/);
assert.doesNotMatch(details(partial[0]), /State: thinking|状态 思考中/);
const approvalWithBadLog = { ...sessions[1], unavailable: true };
assert.deepEqual(filteredSessions([approvalWithBadLog], 'waiting'), [approvalWithBadLog]);
assert.match(details(approvalWithBadLog), /Approval needed|等待审批/);
assert.doesNotMatch(details(approvalWithBadLog), /Questions awaiting|问题等你回复/);
for (const height of [1, 2, 3]) {
  const stale = paint([{ ...sessions[1], neverStarted: true }, sessions[3]], 18, 'task-1', height);
  assert.doesNotMatch(stale.lines[stale.active.line], /Appr|审批|Q2/);
}

for (const expanded of [false, true]) {
  setHudDetails(expanded);
  // 94% of a 19-column split, less the two tmux popup borders, is 15 cells.
  for (const width of [15, 16, 28]) {
    for (const activeAgentCount of [0, 3]) {
      const twins = ['%141', '%241'].map((tmuxPane, i) => ({ ...sessions[i], tmuxPane,
        title: '全面审查本地项目', activeAgentCount, pendingQuestionCount: 0, turnActivity: { phase: 'awaiting-approval' } }));
      const { lines, rows } = paint(twins, width, twins[0].id);
      assert.equal(rows.length, 2);
      for (const { session, line } of rows) {
        assert.ok(lines[line].includes(session.tmuxPane), lines[line]);
        assert.match(lines[line], /Appr|审批/);
        if (session.id === twins[1].id) assert.match(lines[line], zh ? /当前|我/ : /me/, lines[line]);
      }
    }
  }
  for (const width of [17, 18, 24, 27, 32, 36, 48, 80, 138]) {
    const { rows, lines } = paint(sessions, width);
    for (const { line, session } of rows) {
      assert.ok(lines[line].includes(session.tmuxPane), 'Expected ' + session.tmuxPane + ' in ' + lines[line]);
      if (session.id === 'task-0') assert.match(lines[line], zh ? /思考中/ : /Think/);
      if (session.pendingQuestionCount) {
        const count = session.pendingQuestionCount;
        assert.match(lines[line], new RegExp('Q' + count + '|' + count + ' (to answer|项待答)'));
      }
    }
  }
}

// A refresh can remove a row above the viewport. Keep the same target at
// the same screen offset and never give Enter a replacement if it disappears.
const initial = paint(sessions, 100, 'task-4', 5);
const shifted = paint(sessions.slice(1), 100, 'task-4', 5);
assert.equal(shifted.active.line, initial.active.line);
const missing = paint(sessions.filter(row => row.id !== 'task-4'), 100, 'task-4', 5);
assert.equal(missing.active, undefined);
assert.match(missing.lines.join('\n'), /Target changed|目标已变化/);

// The existing i page shows the full task, including an explicit label, in
// a paged view. Privacy hides auto titles but keeps a user-supplied label.
const label = 'release-2026-long-manual-label-112';
const title = 'see this entire title beyond the edge of the overview';
const inspect = (row, state = 'active') => Array.from({ length: 16 }, (_, inspectionPage) =>
  renderInspection({ displayMode: 'overview', overviewInspection: { state, row }, inspectionPage },
    28, 4, true).slice(1).map(stripAnsi).join('')).join('');
const labeled = { ...sessions[3], title, label, initialBranch: 'fix/panel' };
const checkouts = [labeled, { ...sessions[4], initialBranch: 'main' }];
const branchList = () => paint(checkouts, 145, labeled.id).lines.join('\n');
assert.match(branchList(), /@fix\/panel/);
assert.match(branchList(), /@main/);
assert.ok(inspect(labeled).includes('fix/panel'));
assert.ok(inspect(labeled).includes(title));
assert.ok(inspect(labeled).includes(label));
process.env.CODEX_HUD_HIDE_TITLES = '1';
assert.doesNotMatch(branchList(), /@fix|@main/);
assert.ok(!inspect(labeled).includes('fix/panel'));
assert.ok(!inspect(labeled).includes(title));
assert.ok(inspect(labeled).includes(label));
assert.ok(!inspect(undefined, 'changed').includes(label));
setHudDetails(false);
setAppearance({ mode: 'standard', theme: 'blue-purple', height: 'auto', highContrast: true });
const hidden = paint(sessions, 17);
assert.match(hidden.lines[hidden.active.line], /Q3.*%3111/);
assert.doesNotMatch(hidden.lines.join('\n'), /long shared/);
delete process.env.CODEX_HUD_HIDE_TITLES;

if (!zh) execFileSync(process.execPath, [process.argv[1], 'zh'], { stdio: 'inherit' });
console.log('test-overview-summary: PASS', zh ? 'zh' : 'en');
