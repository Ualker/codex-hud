import assert from 'node:assert/strict';
import { OverviewView } from '../../dist/ui/overview.js';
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
console.log('test-overview-view: PASS');
