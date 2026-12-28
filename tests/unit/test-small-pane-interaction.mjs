import assert from 'node:assert/strict';
import { renderHud } from '../../dist/render/header.js';
import { renderToStdout, invalidateRenderedFrame, headerControlAt, displayedOverviewRow, displayedOverviewRowAt } from '../../dist/render/index.js';
import { stripAnsi, visualLength } from '../../dist/render/colors.js';
import { fitOverviewTitles } from '../../dist/render/session-title.js';
import { moveSelection } from '../../dist/ui/state.js';

const now = new Date();
const task = {
  config: { model: 'gpt-6' }, git: { isGitRepo: false },
  project: { cwd: '/work/demo', projectName: 'demo', mcpCount: 2 }, sessionStart: now,
  session: { id: 'H', cwd: '/work/demo', title: '检查中文任务面板'.repeat(9), startTime: now },
};
function paint(input, width, height) {
  process.stdout.columns = width;
  process.stdout.rows = height;
  invalidateRenderedFrame();
  const original = process.stdout.write;
  let output = '';
  process.stdout.write = text => { output += text; return true; };
  try {
    const { wantedRows } = renderToStdout(input);
    const lines = stripAnsi(output).split('\n');
    assert.equal(lines.length, height);
    assert.ok(lines.every(line => visualLength(line) <= width));
    return { lines, wantedRows };
  } finally { process.stdout.write = original; }
}

const alerts = { ...task, pendingQuestionCount: 2,
  turnActivity: { phase: 'awaiting-approval', since: now, lastActivityAt: now },
  rateLimits: { primary: { used_percent: 100, window_minutes: 300, resets_at: now.getTime() / 1000 + 3600 } } };
const blocked = { ...alerts, rateLimits: { ...alerts.rateLimits,
  secondary: { ...alerts.rateLimits.primary, window_minutes: 10080 } } };
for (const layoutPreset of ['standard', 'coexist']) {
  const [wide] = paint({ ...alerts, layoutPreset }, 80, 1).lines;
  assert.match(wide, /Approval needed.*2 to answer.*5h 0% left/);
  const [tight] = paint({ ...alerts, layoutPreset }, 40, 1).lines;
  assert.match(tight, /Approval.*Q2.*5h 0%/);
  for (const width of [25, 32, 60, 80]) {
    const baseline = paint({ ...blocked, layoutPreset }, width, 1);
    for (const [uiNotice, uiNoticeShort, result] of [
      ['Tool text: targets · t cycle', 't targets', /(?:Tool text:|t) targets/],
      ['History\/info: compact', 'd compact', /(?:History\/info:|d) compact/],
      ['Layout: standard', 'c standard', /(?:Layout:|c) standard/],
    ]) {
      const { lines: [line], wantedRows } = paint({ ...blocked, layoutPreset, uiNotice, uiNoticeShort }, width, 1);
      assert.match(line, result);
      assert.match(line, /(?:Approval|Ask|▲).*(?:Q2|2 to answer).*5h.*7d 0%/);
      assert.equal(wantedRows, baseline.wantedRows, 'four seconds of feedback must not resize the pane');
      assert.equal(headerControlAt(width, 1), line.endsWith('[?]') ? 'help' : line.endsWith('[view]') ? 'view' : null);
    }
    const busy = { ...task, layoutPreset, session: { ...task.session, sandboxMode: 'danger-full-access' },
      uiNotice: 'Tool text: full · t cycle', uiNoticeShort: 't full' };
    const line = paint(busy, width, 1).lines[0];
    assert.match(line, /(?:Tool text:|t) full/);
    if (layoutPreset === 'coexist') assert.match(line, /\[FULL ACCESS\]/);
  }
}
const longTitle = paint(task, 110, 5).lines[0];
const controls = visualLength(longTitle.split('[view]')[0]) + 1;
assert.match(longTitle, /\[view\] \[\?\]/);
assert.equal(headerControlAt(controls + 8, 1), 'help');
assert.equal(headerControlAt(controls + 6, 1), null);
assert.equal(headerControlAt(controls + 8, 2), null);

for (const height of [1, 2]) {
  const help = Array.from({ length: 30 }, (_, helpPage) => paint({ ...task, helpVisible: true, helpPage }, 80, height).lines.join(' '));
  assert.ok(help.some(page => page.includes('switch view')));
  assert.ok(help.some(page => page.includes('rename this HUD')));
  const info = Array.from({ length: 18 }, (_, inspectionPage) =>
    paint({ ...task, hudSession: 'hud-target', inspectionVisible: true, inspectionPage }, 80, height).lines.join(' '));
  assert.ok(info.some(page => page.includes('Target: hud-target')));
  assert.ok(info.some(page => page.includes('Diagnostics: codex-hud --doctor --json')));
}

const agents = Array.from({ length: 8 }, (_, i) => ({ label: `Worker-${i}`, status: 'running',
  activeDescendantCount: 0, elapsedStartedAt: now }));
const busy = { ...task, layoutPreset: 'coexist', turnActivity: { phase: 'thinking', since: now, lastActivityAt: now },
  agentActivity: { visibleAgentCount: agents.length, activeAgentCount: agents.length, rows: agents } };
const small = paint(busy, 100, 5);
assert.equal(small.wantedRows, 10, 'two non-agent rows plus all eight agents');
assert.match(small.lines.join('\n'), /8 active · a list/);
const large = paint(busy, 100, small.wantedRows);
assert.ok(agents.every(agent => large.lines.some(row => row.includes(agent.label))));
const pages = [0, 1, 2].flatMap(agentPage => paint({ ...busy, agentPage }, 100, 5).lines);
assert.ok(agents.every(agent => pages.some(line => line.includes(agent.label))), 'fixed panes can see all agents by paging');

// Elapsed time cannot substitute for the time since the last agent event.
const worker = { ...agents[0], label: 'Worker', elapsedStartedAt: new Date(now - 1_800_000),
  lastActivityAt: new Date(now - 126_000) };
const working = { ...task, agentActivity: { visibleAgentCount: 1, activeAgentCount: 1, rows: [worker] } };
const realNow = Date.now;
try {
  Date.now = () => now.getTime();
  assert.match(paint(working, 80, 5).lines.join('\n'), /Worker 30m00s(?! · last activity)/);
  assert.match(paint({ ...working, agentPage: 0 }, 80, 4).lines[1], /Worker 30m00s · last activity 2m06s ago/);
  const smallAgent = paint({ ...working, agentPage: 0 }, 25, 3).lines;
  assert.match(smallAgent[0], /Agents 1\/1/);
  assert.match(smallAgent[1], /Worker 30m00s.*2m06s ago/);
  assert.match(smallAgent[2], /j\/k.*Esc/);
} finally { Date.now = realNow; }

// Long steps need more than one physical row. Open the plan on the step
// being worked on, then visit all pages and check every character survives.
const steps = [
  { status: 'completed', step: '准备'.repeat(35) },
  { status: 'in_progress', step: '当前步骤' + '验证⚡\uFE0E进度'.repeat(11) + 'TAIL' },
  { status: 'pending', step: '收尾' },
];
const plan = { ...task, planProgress: { totalSteps: steps.length, completedSteps: 1, steps } };
for (const width of [25, 32, 70]) {
  const read = planPage => paint({ ...plan, planPage }, width, 4).lines;
  const first = read(0);
  assert.ok(first.some(row => row.includes('2. 当前步骤')), first.join('\n'));
  const [, current, total] = first[0].match(/(\d+)\/(\d+)/).map(Number);
  assert.ok(current > 1);
  const pages = Array.from({ length: total }, (_, i) => read(i - current + 1));
  const contents = pages.flatMap(rows => rows.slice(1).filter(line => line && !line.includes('j/k')));
  assert.equal(contents.map(row => row.slice(5)).join(''), steps.map(({ step }) => step).join(''));
  assert.ok(contents.filter(row => !row.includes('. ')).every(row => row.startsWith('     ')));
}

const sessions = Array.from('ABCDEFGH', id => ({ id, title: `Task ${id}`, cwd: '/work/demo', projectName: 'demo',
  tmuxSession: `hud-${id}`, tmuxPane: `%${id.charCodeAt(0)}`, turnActivity: { phase: 'idle', since: now, lastActivityAt: now } }));
const input = { ...task, displayMode: 'overview', overviewSelfSessionId: 'H', overview: { namespace: 'test', updatedAt: now, sessions } };
for (const [id, hint] of [['H', 'Enter single session'], ['B', 'Enter open']]) {
  const [heading] = paint({ ...input, overviewSelectionId: id }, 140, 6).lines;
  assert.ok(heading.includes(hint), heading);
  const button = visualLength(heading.split('[view]')[0]) + 1;
  assert.equal(headerControlAt(button, 1), 'view');
  assert.equal(headerControlAt(button + 7, 1), 'help');
  assert.equal(displayedOverviewRow()?.id, id);
}
const pending = { ...sessions[1], tmuxPane: '%106', turnActivity: alerts.turnActivity, pendingQuestionCount: 2 };
const urgent = { ...input, overviewSelectionId: pending.id, overview: { ...input.overview, sessions: [pending] },
  rateLimits: blocked.rateLimits, uiNotice: 'Long transient notice that cannot replace the quota' };
for (const width of [25, 32, 40, 60, 80]) {
  for (const height of [1, 2]) {
    const { lines } = paint(urgent, width, height);
    assert.match(lines[0], /5h.*7d 0%/);
    assert.match(lines.at(-1), /(?:Appr|Ask|▲).*(?:Q2|2 to answer).*%106/);
    assert.equal(displayedOverviewRow()?.id, pending.id);
  }
  const quietRow = { ...pending, turnActivity: { phase: 'idle' }, pendingQuestionCount: 0 };
  const quiet = paint({ ...urgent, overview: { ...urgent.overview, sessions: [quietRow] } }, width, 1);
  assert.match(quiet.lines[0], /5h.*7d 0%.*%106/);
  const feedback = paint({ ...urgent, uiNotice: 'Tool text: targets · t cycle', uiNoticeShort: 't targets' }, width, 2);
  assert.match(feedback.lines[0], /5h.*7d 0%.*(?:Tool text:|t) targets/);
}
const missing = paint({ ...input, overviewSelectionId: 'gone' }, 60, 4).lines;
assert.match(missing.join('\n'), /Target changed.*j\/k/);
assert.equal(displayedOverviewRow(), undefined);
let selected = 'H';
for (const direction of [...Array(8).fill(1), ...Array(8).fill(-1)]) {
  selected = moveSelection(sessions, selected, direction);
  const measure = { wantedRows: 0 };
  const rows = renderHud({ ...input, overviewSelectionId: selected }, { width: 80, maxLines: 5, measure }).map(stripAnsi);
  const browsing = rows.filter(row => row.includes('Task ') && (!row.includes('[me]') || selected === 'H'));
  const titles = browsing.map(row => row.match(/Task ([A-H])/)[1]).join('');
  assert.ok('ABCDEFGH'.includes(titles), `sessions show a contiguous, ordered window: ${titles}`);
  assert.ok(browsing.some(row => row.startsWith('> ') && row.includes(`Task ${selected}`)));
  assert.ok(rows.some(row => row.includes('[me]') && row.includes('Task H')));
  assert.equal(measure.wantedRows, sessions.length + 1);
}
// A one-cell ellipsis in the project column used to disable the live row at
// 32 columns, even when its title, phase and tmux address were all visible.
const target = { ...sessions[1], projectName: 'very-long-project', title: 'Target label', tmuxSession: 'hud-two',
  turnActivity: { phase: 'failed' } };
const history = { ...sessions[2], projectName: 'history', title: 'History report', cwd: '/tmp/log',
  tmuxSession: undefined, tmuxPane: undefined, id: '019f2222-test' };
const brief = { ...input, overviewSelectionId: target.id, overview: { ...input.overview, sessions: [target, history] } };
process.env.CODEX_HUD_DETAILS = 'full';
for (const width of [32, 36]) {
  const { lines } = paint(brief, width, 5);
  assert.match(lines[1], /> .*Target.*Failed.*hud-two/);
  assert.deepEqual(displayedOverviewRow(), { id: 'B', tmuxSession: 'hud-two', tmuxPane: '%66' });
  assert.equal(displayedOverviewRowAt(1), undefined);
  assert.deepEqual(displayedOverviewRowAt(2), displayedOverviewRow());
  assert.deepEqual(displayedOverviewRowAt(3), { id: history.id, tmuxSession: undefined });
  assert.equal(displayedOverviewRowAt(4), undefined);
}
delete process.env.CODEX_HUD_DETAILS;
const long = sessions.map((session, index) => ({ ...session, title: `同步${session.id}的开发容器配置`,
  turnActivity: { phase: 'thinking' }, contextUsage: { percent: 34 }, pinned: index === 3, unread: index === 3 }));
const narrow = paint({ ...input, overviewSelectionId: 'D', overview: { ...input.overview, sessions: long } }, 48, 5).lines;
assert.match(narrow[0], /\+4 hidden/);
assert.doesNotMatch(narrow.slice(1).join('\n'), /hidden|Current HUD:/);
assert.match(narrow[3], /> .*\*\+.*同步D.*Thinking.*C34%.*%68/);
assert.match(narrow[4], /\[me\].*同步H.*Thinking.*C34%.*%72/);
assert.equal(new Set(narrow.slice(1).map(line => visualLength(line.split('Thinking')[0]))).size, 1);
assert.deepEqual(displayedOverviewRowAt(5), { id: 'H', tmuxSession: 'hud-H', tmuxPane: '%72' });
invalidateRenderedFrame();
assert.equal(displayedOverviewRowAt(5), undefined);
for (const width of [32, 40, 60, 80]) {
  const updated = paint({ ...brief, hudBuildUpdated: true }, width, 5).lines.join('\n');
  assert.match(updated, /codex-hud --reload/);
  const notice = paint({ ...task, session: { ...task.session, sandboxMode: 'danger-full-access' }, layoutPreset: 'coexist',
    uiNotice: 'Layout: coexist' }, width, 5).lines;
  assert.match(notice[0], /\[FULL ACCESS\]/);
  assert.match(notice.join('\n'), /Layout: coexist/);
}
const searching = paint({ ...brief, overviewSearching: true, overviewSearch: '不匹配' }, 32, 5).lines;
assert.match(searching[0], /\/不匹配\|/);
assert.match(searching[1], /No matching/);
assert.equal(displayedOverviewRow(), undefined);
assert.equal(displayedOverviewRowAt(2), undefined);
const fleet = { ...input, overviewSelectionId: 'B', rateLimits: alerts.rateLimits,
  overview: { ...input.overview, sessions: sessions.map(row => row.id === 'G' ? { ...row, unavailable: true } : row) } };
const draft = { ...fleet, overviewSearching: true, overviewSearch: 'Task' };
for (const width of [32, 48, 80]) {
  const { lines, wantedRows } = paint(draft, width, 3);
  assert.match(lines[0], /\/Task\|/);
  assert.match(lines[1], /5h 0%.*1 (?:session log )?unavailable/);
  assert.match(lines[2], /> .*Task A/);
  assert.deepEqual(displayedOverviewRow(), { id: 'A', tmuxSession: 'hud-A', tmuxPane: '%65' });
  assert.deepEqual(displayedOverviewRowAt(3), displayedOverviewRow());
  assert.ok(wantedRows >= sessions.length + 2);
}
assert.match(paint({ ...draft, overviewSearch: '不可用' }, 32, 1).lines[0], /\/不可用\|/);
assert.equal(displayedOverviewRow(), undefined);
const preview = paint(draft, 80, 5).lines;
assert.ok(preview.some(row => row.startsWith('> ') && row.includes('Task A')), 'Enter will apply the first match');
assert.deepEqual(displayedOverviewRowAt(4), { id: 'A', tmuxSession: 'hud-A', tmuxPane: '%65' });
assert.equal(headerControlAt(72, 1), null, 'editing the search consumes mouse input');
for (const filter of ['running', 'waiting', 'completed']) {
  const { lines } = paint({ ...brief, overviewFilter: filter }, 48, 5);
  assert.match(lines[0], new RegExp(filter, 'i'));
}
for (const width of [40, 80, 110]) {
  for (const height of [1, 2]) {
    const { lines, wantedRows } = paint(fleet, width, height);
    assert.match(lines.join('\n'), /> Task B/);
    assert.deepEqual(displayedOverviewRow(), { id: 'B', tmuxSession: 'hud-B', tmuxPane: '%66' });
    assert.match(lines.join('\n'), /5h 0%/);
    if (height > 1 || width >= 80) assert.match(lines.join('\n'), /1 unavailable/);
    assert.ok(wantedRows >= sessions.length + 2, 'the height fitter still sees the full list and global alerts');
  }
}
const similar = sessions.slice(0, 2).map(row => ({ ...row, title: `Publish release to the cluster ${row.id}`, unavailable: true }));
for (const [index, row] of similar.entries()) {
  const { lines } = paint({ ...fleet, overviewSelectionId: row.id, overview: { ...fleet.overview, sessions: similar } }, 40, 1);
  assert.ok(lines[0].includes(`${index + 1}/2`), 'clipped titles with the same prefix can still be distinguished');
}
const distinct = fitOverviewTitles(['苹果', '葡萄'].map(word => `一起来检查今天的${word}价格是否符合预期`), 12);
assert.match(distinct[0], /苹果/);
assert.match(distinct[1], /葡萄/);
assert.ok(distinct.every(title => visualLength(title) <= 12));
const helpText = data => paint({ ...data, helpVisible: true }, 140, 12).lines.join('\n');
assert.match(helpText(task), /a: agents.*P: plan/);
assert.doesNotMatch(helpText(input), /a: agents|P: plan/);
const reviews = ['codex-hud', 'agent-fleet', 'info-radar', 'other-task'].map((repo, i) => ({
  ...sessions[i], title: `全面review下这个${repo}仓库，看看有哪些能够优化的点！`,
  turnActivity: { phase: ['running-tool', 'awaiting-approval', 'idle', 'thinking'][i] },
  activeAgentCount: [3, 0, 0, 2][i], contextUsage: { percent: 91 },
}));
const reviewing = { ...input, overviewSelfSessionId: 'A', overviewSelectionId: 'B',
  overview: { ...input.overview, sessions: reviews } };
for (const width of [48, 60, 71, 72, 73, 80]) {
  const screen = paint(reviewing, width, 5).lines.join('\n');
  assert.match(screen, /codex-hud/);
  assert.match(screen, /agent-fleet.*Approval/);
}
assert.match(paint(reviewing, 32, 1).lines[0], /Approval.*%66/);
const unhealthy = { ...reviewing, overviewSearching: true, overviewSearch: 'review', overviewSearchSelectionId: 'B',
  rateLimits: alerts.rateLimits, collectorHealth: { overview: { status: 'error', errorSummary: 'unavailable' } } };
const problem = paint(unhealthy, 80, 3).lines;
assert.match(problem[1], /5h 0%.*i info/);
assert.match(problem[2], /agent-fleet.*Approval/);
assert.equal(displayedOverviewRow()?.id, 'B');
const mixed = sessions.map(row => row.id === 'H' ? row : { ...row, tmuxSession: undefined, tmuxPane: undefined });
const initial = { ...input, overviewSelfSessionId: undefined, overview: { ...input.overview, sessions: mixed } };
assert.match(paint(initial, 80, 4).lines.join('\n'), /> .*Task H/, 'the default live target scrolls into view past old logs');
assert.deepEqual(displayedOverviewRow(), { id: 'H', tmuxSession: 'hud-H', tmuxPane: '%72' });
paint({ ...initial, overviewSelectionId: 'B' }, 80, 5);
assert.deepEqual(displayedOverviewRow(), { id: 'B', tmuxSession: undefined });
paint({ ...initial, helpVisible: true }, 80, 5);
assert.equal(displayedOverviewRow(), undefined, 'opening an overlay clears the last actionable row');
assert.equal(displayedOverviewRowAt(3), undefined);
paint(fleet, 3, 1);
assert.equal(displayedOverviewRow(), undefined, 'a pane too narrow to paint a target cannot authorize a jump');
for (const [phase, label] of [['awaiting-approval', 'Approval'], ['failed', 'Failed'], ['aborted', 'Aborted'], ['interrupted', 'Interrupted']]) {
  const row = { ...sessions[1], refreshing: true, turnActivity: { ...sessions[1].turnActivity, phase } };
  const state = { ...input, overviewSelectionId: 'B', overview: { ...input.overview, sessions: [row] } };
  for (const height of [1, 5]) {
    const screen = paint(state, 100, height).lines.join('\n');
    assert.ok(screen.includes(label), `refreshing cannot mask ${label} in a ${height}-row overview`);
  }
}
console.log('test-small-pane-interaction: PASS');
