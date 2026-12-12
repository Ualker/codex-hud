import assert from 'node:assert/strict';
import { OverviewView, filterKeys } from '../../dist/ui/overview.js';
import { CompletionHistory } from '../../dist/ui/completions.js';
import { renderOverviewLayout } from '../../dist/render/overview.js';
import { visualLength } from '../../dist/render/colors.js';
import { filteredSessions, normalizePreferences } from '../../dist/ui/state.js';
import { LineEditor } from '../../dist/ui/line-editor.js';

const activity = (phase, turnId) => ({ phase, turnId, since: new Date(100), lastActivityAt: new Date(100) });
const sample = (rows, stamp = 100) => ({ sessions: rows, updatedAt: new Date(stamp) });
const active = { id: 'alpha', label: '待回看', title: 'Ship new version', projectName: 'desktop',
  tmuxSession: 'hud-live', tmuxPane: '%42', rolloutPath: '/alpha', lastActivityAt: new Date(100),
  turnActivity: activity('thinking', 'turn-a') };
const idle = { id: 'idle', projectName: 'desktop', title: '归档任务', turnActivity: activity('idle', 'old') };
const rows = [active, idle, { id: 'approve', turnActivity: activity('awaiting-approval') },
  { id: 'question', turnActivity: activity('idle'), pendingQuestionCount: 2 },
  { id: 'broken', turnActivity: activity('failed') }, { id: 'missing', turnActivity: activity('idle'), unavailable: true },
  { id: 'ready', neverStarted: true }, { id: 'fresh', freshPrompt: true, turnActivity: activity('idle') }];
const matched = (filter, query) => filteredSessions(rows, filter, query).map(row => row.id);
assert.deepEqual(matched('attention'), ['approve', 'question', 'broken', 'missing']);
assert.deepEqual(matched('waiting'), ['approve', 'question']);
assert.deepEqual(matched('running'), ['alpha']);
assert.deepEqual(matched('completed'), ['idle']);
assert.equal(filterKeys['4'], 'live');
assert.equal(filterKeys['5'], 'active');
assert.deepEqual(matched('live'), ['alpha']);
assert.deepEqual(matched('active'), ['alpha', 'approve', 'question', 'broken', 'missing']);
assert.deepEqual(filteredSessions([
  { ...active, turnActivity: activity('exited') },
  { ...active, targets: [{ tmuxSession: 'hud-live', codexExited: true }] },
  { ...active, targets: [{ tmuxSession: 'wrong-hud' }] },
  { id: 'new', tmuxSession: 'ready', freshPrompt: true },
], 'live').map(row => row.id), ['new'], 'an exited Codex is excluded even when the main pane lives on');
for (const term of ['待回', ' ship NEW ', '%42', 'HUD-Live']) assert.deepEqual(matched('all', term), ['alpha']);
assert.deepEqual(matched('running', 'DESKTOP'), ['alpha']);
process.env.CODEX_HUD_HIDE_TITLES = '1';
assert.deepEqual(matched('all', '归档'), [], 'search cannot reveal a hidden title');
assert.deepEqual(matched('all', '待回'), ['alpha']);
delete process.env.CODEX_HUD_HIDE_TITLES;
const prefs = normalizePreferences({ pinned: ['idle', 'idle', null, 'a\n', 'hud:pending'], filter: 'waiting' });
assert.deepEqual(prefs.pinned, ['idle']);
assert.equal(prefs.filter, 'waiting');
assert.equal(normalizePreferences({ pinned: Array.from({ length: 200 }, (_, i) => String(i)) }).pinned.length, 32);
assert.equal(normalizePreferences({ group: 'invalid' }).group, 'status');
assert.equal(normalizePreferences({ group: 'project' }).group, 'project');

const view = new OverviewView();
const baseline = sample(rows);
const opened = view.snapshot(baseline, prefs.pinned);
assert.equal(opened.sessions[0].id, 'idle');
assert.ok(opened.sessions[0].pinned);
assert.ok(!opened.sessions.some(row => row.unread), 'old completions start as read');
assert.equal(baseline.sessions[0], active);
assert.equal(idle.pinned, undefined, 'a viewer never changes another viewer’s snapshot');
view.selectedId = 'alpha';
view.editor = new LineEditor('归档');
view.finishSearch(false, 'all');
assert.equal(view.selectedId, 'alpha');
assert.equal(view.query, '');
view.editor = new LineEditor('归档');
view.finishSearch(true, 'all');
assert.equal(view.selectedId, 'idle');
view.clearSearch();
view.move('all', 'alpha', -1);
assert.equal(view.selectedId, 'idle');
const done = { ...active, turnActivity: activity('idle', 'turn-a') };
const completed = sample([done, { ...idle, turnActivity: activity('idle', 'new') }], 200);
assert.ok(view.snapshot(completed, [], 'idle').sessions[0].unread);
assert.ok(!view.snapshot(completed, [], 'idle').sessions[1].unread, 'self never gains unread');
assert.ok(view.snapshot(sample([done], 300), []).sessions[0].unread, 'a refresh is not an acknowledgement');
view.acknowledge('alpha');
assert.ok(!view.snapshot(sample([done], 400), []).sessions[0].unread);
assert.ok(view.snapshot(sample([{ ...done, turnActivity: activity('idle', 'turn-b') }], 500), []).sessions[0].unread,
  'completion between two scans is detected once');
assert.ok(!view.snapshot(sample([active], 600), []).sessions[0].unread);

const local = { rolloutPath: '/alpha', turnActivity: activity('responding', 'turn-a'), lastActivityAt: new Date(200) };
const preview = (row, latest = local) => view.snapshot(sample([row]), [], 'alpha', latest).sessions[0];
assert.equal(preview(active).turnActivity.phase, 'responding', 'short idle wake uses the latest bound parse');
assert.equal(active.turnActivity.phase, 'thinking');
assert.equal(preview(active, { ...local, lastActivityAt: new Date(50) }).turnActivity.phase, 'thinking');
assert.equal(preview(active, { ...local, rolloutPath: '/rebound' }).turnActivity.phase, 'thinking');
for (const change of [{ unavailable: true }, { freshPrompt: true }, { targets: [{}, {}] }]) {
  assert.equal(preview({ ...active, ...change }).turnActivity.phase, 'thinking');
}

const grouped = new OverviewView();
const projects = sample([{ ...active, projectName: 'z' }, { ...idle, projectName: 'b' },
  { ...idle, projectName: 'z', id: 'same' }, { ...idle, projectName: 'a', id: 'first' }]);
const projectOrder = grouped.snapshot(projects, ['idle'], undefined, undefined, 'project');
assert.deepEqual(projectOrder.sessions.map(row => row.id), ['idle', 'first', 'alpha', 'same']);
assert.deepEqual(grouped.snapshot(projects, []).sessions.map(row => row.id), ['alpha', 'idle', 'same', 'first'],
  'grouping never changes the order of the shared snapshot');
for (const filter of ['active', 'live']) {
  const overview = grouped.snapshot(sample(Array.from({ length: 9 }, (_, i) => ({
    ...active, id: 'task-' + i, label: '开发容器' + i, tmuxSession: 'live-' + i, tmuxPane: '%' + i,
    projectName: ['backend', 'frontend', 'api'][i % 3],
  }))), [], undefined, undefined, 'project');
  for (const height of [1, 2, 5]) {
    const measure = { wantedRows: 0 };
    const lines = renderOverviewLayout({ overview, overviewGroup: 'project', overviewFilter: filter,
      overviewSelectionId: 'task-4', overviewSelfSessionId: 'task-0' }, { barWidth: 4 }, 32, height, 21, measure);
    assert.ok(lines.length <= height && lines.every(line => visualLength(line) <= 32));
    assert.equal(measure.overviewRows.find(row => row.selected)?.session.id, 'task-4',
      'compact project grouping must leave the selected task visible');
  }
}
grouped.snapshot(sample([done, rows[2]]), []);
grouped.selectedId = 'alpha';
grouped.acknowledge('alpha');
grouped.snapshot(sample([done, rows[2]]), []);
assert.equal(grouped.selection('active')?.id, 'alpha', 'reading does not hide the selected row');
grouped.move('active', undefined, 1);
assert.equal(grouped.selection('active')?.id, 'approve');
grouped.move('active', undefined, 1);
assert.equal(grouped.selection('active')?.id, 'approve', 'after moving away the read row folds');

const history = new CompletionHistory();
const namespace = '0123456789abcdef';
const restore = (checkpoint, scope = namespace) => {
  const next = new CompletionHistory();
  next.restore(checkpoint, scope);
  return next;
};
history.update(sample([active, idle]));
const before = history.checkpoint(namespace);
assert.doesNotMatch(JSON.stringify(before), /alpha|turn-a|idle|待回看|Ship new version/);
const after = restore(before);
after.update(sample([]));
after.update(sample([{ ...done, refreshing: true }]));
after.update(sample([{ ...done, unavailable: true }]));
after.update(sample([done, idle]));
assert.deepEqual([...after.unread], ['alpha'], 'a completion during reload survives a cold or deferred first scan');
assert.equal(after.update(sample([done, idle])), false, 'repainting does not require another write');
const checkpoint = after.checkpoint(namespace);
const burst = restore(checkpoint);
assert.equal(burst.update(sample([{ ...done, turnActivity: activity('idle', 'turn-b') }, idle])), false,
  'a burst of unread completions does not fan out repeated tmux writes');
assert.equal(burst.acknowledge('alpha', 'turn-a'), false, 'opening the older turn cannot acknowledge the new one');
assert.equal(burst.acknowledge('alpha', 'turn-b'), true);
const persisted = restore(checkpoint);
persisted.update(sample([done, idle]));
assert.deepEqual([...persisted.unread], ['alpha']);
assert.equal(persisted.acknowledge('alpha', 'wrong-turn'), false);
assert.equal(persisted.acknowledge('alpha', 'turn-a'), true);
const read = restore(persisted.checkpoint(namespace));
read.update(sample([done, idle]));
assert.equal(read.unread.size, 0, 'the known completion stays acknowledged after reload');
read.update(sample([{ ...done, turnActivity: activity('idle', 'turn-b') }]));
assert.deepEqual([...read.unread], ['alpha'], 'a whole new turn between visits is reported');
read.update(sample([done]), 'alpha');
assert.equal(read.unread.size, 0, 're-binding clears self markers');
const expired = { ...checkpoint, rows: checkpoint.rows.map(([id, turn, status]) => [id, turn, status, Date.now() - 8 * 86400_000]) };
for (const invalid of [restore(checkpoint, 'other'), restore(expired), restore({ ...checkpoint, rows: [null, [], ['bad']] })]) {
  invalid.update(sample([done, idle]));
  assert.equal(invalid.unread.size, 0, 'stale, foreign and invalid checkpoints are discarded');
}
const many = Array.from({ length: 300 }, (_, i) => ({ ...idle, id: 'idle-' + i }));
after.update(sample([...many, done]));
const bounded = after.checkpoint(namespace);
assert.equal(bounded.rows.length, 128);
assert.ok(Buffer.from(JSON.stringify(bounded)).toString('base64').length < 16384);
assert.equal(after.update(sample([...many, done])), false, 'a large steady fleet does not churn the checkpoint');
const crowded = restore(bounded);
crowded.update(sample([done]));
assert.ok(crowded.unread.has('alpha'), 'unread entries outlive a flood of old history');
console.log('test-overview-view: PASS');
