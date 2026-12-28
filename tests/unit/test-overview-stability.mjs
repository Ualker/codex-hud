import assert from 'node:assert/strict';
import { OverviewView } from '../../dist/ui/overview.js';
import { LineEditor } from '../../dist/ui/line-editor.js';
import { renderOverviewLayout } from '../../dist/render/overview.js';
import { stripAnsi, visualLength } from '../../dist/render/colors.js';
import { projectLabels } from '../../dist/render/session-title.js';

function sample(order, phase = 'thinking', percent = 91, age = 2) {
  return { namespace: 'test', updatedAt: new Date(), sessions: [...order].map(id => ({
    id, title: '任务 ' + id, projectName: 'demo', cwd: '/work/demo',
    tmuxSession: 'target-' + id, tmuxPane: '%' + id.charCodeAt(0),
    turnActivity: { phase }, contextUsage: { percent },
    lastActivityAt: new Date(Date.now() - age * 1000),
  })) };
}

function frame(view, snapshot, { self, pinned = [], group = 'status', filter = 'all', width = 90 } = {}) {
  const overview = view.snapshot(snapshot, pinned, self, undefined, group, filter);
  const measure = { wantedRows: 0 };
  const lines = renderOverviewLayout({
    overview, overviewSelfSessionId: self, overviewGroup: group, overviewFilter: filter,
    overviewSelectionId: view.editor ? undefined : view.selectedId,
    overviewSearch: view.query, overviewSearching: Boolean(view.editor),
  }, { barWidth: 8 }, width, 5, width, measure).map(stripAnsi);
  const selected = measure.overviewRows.find(row => row.selected);
  if (!view.editor) assert.equal(selected?.session, view.selection(filter, self), 'Enter uses the very row painted');
  assert.ok(lines.every(line => visualLength(line) <= width));
  return { lines, selected, order: measure.overviewRows.map(row => row.session.id).join('') };
}

const fallback = new OverviewView();
const similar = sample('ABC');
similar.sessions[0].cwd = '/work/release/source/demo';
similar.sessions[1].cwd = '/work/feature/source/demo';
similar.sessions[2].cwd = similar.sessions[0].cwd;
assert.deepEqual([...projectLabels(similar.sessions).values()], ['feature/demo', 'release/demo']);
const overviewText = frame(new OverviewView(), similar, { width: 128 }).lines.join('\n');
assert.match(overviewText, /release\/demo/);
assert.match(overviewText, /feature\/demo/);
assert.doesNotMatch(overviewText, /\/work\//);
process.env.CODEX_HUD_HIDE_TITLES = '1';
assert.deepEqual([...projectLabels(similar.sessions).values()], ['#1 demo', '#2 demo']);
delete process.env.CODEX_HUD_HIDE_TITLES;
const summary = sample('ABCDE', 'idle');
summary.sessions[0].turnActivity.phase = 'failed';
summary.sessions[1].turnActivity.phase = 'aborted';
summary.sessions[2].pendingQuestionCount = 1;
summary.sessions[3].freshPrompt = true;
const heading = renderOverviewLayout({ overview: summary }, { barWidth: 8 }, 156, 12, 156, undefined, true).map(stripAnsi)[0];
assert.match(heading, /1 failed.*1 stopped.*1 completed/);
assert.equal(frame(fallback, sample('ABC')).selected.session.id, 'A');
assert.equal(frame(fallback, sample('CBA')).order, 'ACB', 'same-priority refresh keeps the default target');
const urgent = sample('BCA');
urgent.sessions[0].turnActivity.phase = 'awaiting-approval';
assert.equal(frame(fallback, urgent).order, 'BAC', 'an approval can still move ahead of the cursor');

const view = new OverviewView();
view.selectedId = 'B';
const first = frame(view, sample('ABC'));
const refreshed = sample('BCA', 'running-tool', 90, 12);
const second = frame(view, refreshed);
assert.equal(second.order, 'CBA', 'only the cursor holds its slot, other tasks keep their fresh ranking');
assert.equal(second.selected.line, first.selected.line);
assert.equal(second.selected.session.turnActivity.phase, 'running-tool');
assert.deepEqual(refreshed.sessions.map(row => row.id), ['B', 'C', 'A'], 'viewer order does not mutate a shared scan');
view.move('all', undefined, 1);
assert.equal(frame(view, refreshed).selected.session.id, 'A');
view.move('all', undefined, -1);
assert.equal(frame(view, refreshed).selected.session.id, 'B', 'backtracking on the same scan follows the rows on screen');

const third = frame(view, sample('CAB', 'responding', 0, 55));
const full = frame(view, sample('CAB', 'responding', 100, 55));
const column = ({ lines, selected }, text) => {
  const line = lines[selected.line];
  assert.ok(line.includes(text), line);
  return visualLength(line.slice(0, line.indexOf(text)));
};
for (const text of ['% used', '%66']) {
  assert.equal(new Set([first, second, third, full].map(row => column(row, text))).size, 1,
    'column stays aligned across one-, two- and three-digit values: ' + text);
}
assert.equal(third.lines.join('\n').match(/demo/g).length, 1, 'share the project in the heading at desktop widths');
assert.match(third.lines[third.selected.line], /Responding.*0% used/);
assert.match(full.lines[full.selected.line], /Responding.*100% used/);
const medium = frame(new OverviewView(), sample('AB', 'thinking', 76), { width: 60 });
assert.match(medium.lines[medium.selected.line], /76% used/, 'spare space restores the full usage label');
const other = sample('CAB');
other.sessions[0].cwd = '/elsewhere/demo';
assert.ok(!frame(view, other).lines[0].includes('demo'), 'same basename does not imply the same directory');
const narrow = sample('AB', 'thinking', 99);
narrow.sessions.forEach((row, index) => {
  row.title = 'Task ' + row.id + ' examples';
  row.tmuxPane = '%' + (1234 + index);
});
const compact = frame(new OverviewView(), narrow, { width: 32, self: 'A' });
assert.match(compact.lines[1], /> \[me\] Task A.*Think.*C99% %1234/,
  'at 32 cells the distinguishing title and complete pane number outrank number padding');

const filtered = new OverviewView();
filtered.selectedId = 'B';
const running = { filter: 'running', width: 32 };
frame(filtered, sample('ABC'), running);
const mixed = sample('DCAB');
mixed.sessions[0].turnActivity.phase = 'awaiting-approval';
assert.equal(frame(filtered, mixed, running).order, 'CBA', 'anchor inside the current filter, ignoring hidden rows');
assert.equal(frame(filtered, sample('BAC'), { pinned: ['B'] }).order, 'BAC', 'a pin intentionally moves the target');
const projects = sample('ABC');
projects.sessions[1].projectName = 'z';
assert.equal(frame(filtered, projects, { group: 'project' }).order, 'ACB');
filtered.editor = new LineEditor('任务');
assert.equal(frame(filtered, sample('CAB')).selected.session.id, 'C', 'search previews the first fresh match');
filtered.finishSearch(true, 'all');
assert.equal(filtered.selectedId, 'C');
assert.equal(frame(filtered, sample('AB')).selected, undefined, 'a missing explicit selection never retargets Enter');
filtered.move('all', undefined, 1);
assert.equal(frame(filtered, sample('AB')).selected.session.id, 'A', 'the user can select a replacement');
assert.equal(frame(filtered, sample('')).selected, undefined);
console.log('test-overview-stability: PASS');
