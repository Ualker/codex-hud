import assert from 'node:assert/strict';
import { renderHud } from '../../dist/render/header.js';
import { renderToStdout, invalidateRenderedFrame, headerControlAt } from '../../dist/render/index.js';
import { stripAnsi, visualLength } from '../../dist/render/colors.js';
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
for (const layoutPreset of ['standard', 'coexist']) {
  const [wide] = paint({ ...alerts, layoutPreset }, 80, 1).lines;
  assert.match(wide, /Approval needed.*2 to answer.*5h 0% left/);
  const [tight] = paint({ ...alerts, layoutPreset }, 40, 1).lines;
  assert.match(tight, /Approval.*Q2.*5h 0%/);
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
  agentActivity: { visibleAgentCount: agents.length, rows: agents } };
const small = paint(busy, 100, 5);
assert.equal(small.wantedRows, 10, 'two non-agent rows plus all eight agents');
assert.match(small.lines.join('\n'), /8 active · a list/);
const large = paint(busy, 100, small.wantedRows);
assert.ok(agents.every(agent => large.lines.some(row => row.includes(agent.label))));
const pages = [0, 1, 2].flatMap(agentPage => paint({ ...busy, agentPage }, 100, 5).lines);
assert.ok(agents.every(agent => pages.some(line => line.includes(agent.label))), 'fixed panes can see all agents by paging');

const sessions = Array.from('ABCDEFGH', id => ({ id, title: `Task ${id}`, cwd: '/work/demo', projectName: 'demo',
  tmuxSession: `hud-${id}`, tmuxPane: `%${id.charCodeAt(0)}`, turnActivity: { phase: 'idle', since: now, lastActivityAt: now } }));
const input = { ...task, displayMode: 'overview', overviewSelfSessionId: 'H', overview: { namespace: 'test', updatedAt: now, sessions } };
let selected = 'H';
for (const direction of [...Array(8).fill(1), ...Array(8).fill(-1)]) {
  selected = moveSelection(sessions, selected, direction);
  const measure = { wantedRows: 0 };
  const rows = renderHud({ ...input, overviewSelectionId: selected }, { width: 80, maxLines: 5, measure }).map(stripAnsi);
  const browsing = rows.filter(row => row.includes('Task ') && !row.startsWith('Current HUD:'));
  const titles = browsing.map(row => row.match(/Task ([A-H])/)[1]).join('');
  assert.ok('ABCDEFGH'.includes(titles), `sessions show a contiguous, ordered window: ${titles}`);
  assert.ok(browsing.some(row => row.startsWith('> ') && row.includes(`Task ${selected}`)));
  assert.ok(rows.some(row => row.includes('[me]') && row.includes('Task H')));
  assert.equal(measure.wantedRows, sessions.length + 1);
}
console.log('test-small-pane-interaction: PASS');
