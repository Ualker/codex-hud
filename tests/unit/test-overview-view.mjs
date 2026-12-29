import assert from 'node:assert/strict';
import { OverviewView, filterKeys } from '../../dist/ui/overview.js';
import { CompletionHistory } from '../../dist/ui/completions.js';
import { renderOverviewLayout } from '../../dist/render/overview.js';
import { visualLength } from '../../dist/render/colors.js';
import { filteredSessions, normalizePreferences } from '../../dist/ui/state.js';
import { LineEditor } from '../../dist/ui/line-editor.js';
import { createTerminalReader } from '../../dist/ui/terminal-input.js';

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
assert.equal(filterKeys.u, 'unread');
assert.equal(normalizePreferences({ filter: 'unread' }).filter, 'unread');
assert.deepEqual(matched('live'), ['alpha']);
assert.deepEqual(matched('active'), ['alpha', 'approve', 'question', 'broken', 'missing']);
assert.deepEqual(filteredSessions([
  { ...active, turnActivity: activity('exited') },
  { ...active, targets: [{ tmuxSession: 'hud-live', codexExited: true }] },
  { ...active, targets: [{ tmuxSession: 'wrong-hud' }] },
  { ...active, targets: [{ tmuxSession: 'hud-live', tmuxPane: '%999' }] },
  { id: 'new', tmuxSession: 'ready', freshPrompt: true },
], 'live').map(row => row.id), ['new'], 'an exited Codex is excluded even when the main pane lives on');
for (const term of ['待回', ' ship NEW ', '%42', 'HUD-Live']) assert.deepEqual(matched('all', term), ['alpha']);
assert.deepEqual(matched('running', 'DESKTOP'), ['alpha']);
const autoTitle = [{ ...idle, title: '全面review下这个codex-hud仓库' }];
for (const query of ['review', '全面审查']) assert.equal(filteredSessions(autoTitle, 'all', query).length, 1);
process.env.CODEX_HUD_HIDE_TITLES = '1';
for (const query of ['review', '全面审查']) assert.deepEqual(filteredSessions(autoTitle, 'all', query), []);
assert.deepEqual(matched('all', '归档'), [], 'search cannot reveal a hidden title');
assert.deepEqual(matched('all', '待回'), ['alpha']);
delete process.env.CODEX_HUD_HIDE_TITLES;
const prefs = normalizePreferences({ pinned: ['idle', 'idle', null, 'a\n', 'hud:pending'], filter: 'waiting' });
assert.deepEqual(prefs.pinned, ['idle']);
assert.equal(prefs.filter, 'waiting');
assert.equal(normalizePreferences({ pinned: Array.from({ length: 200 }, (_, i) => String(i)) }).pinned.length, 32);
assert.equal(normalizePreferences({ group: 'invalid' }).group, 'status');
assert.equal(normalizePreferences({ group: 'project' }).group, 'project');

for (const query of ['', 'desktop']) {
  const pick = new OverviewView();
  pick.snapshot(sample([active, idle]), []);
  pick.editor = new LineEditor('', delta => pick.move('all', active.id, delta));
  let action;
  const reader = createTerminalReader(key => { action = pick.editor.input(key); }, text => pick.editor.paste(text));
  reader.write(query + '\x1b[B\r');
  assert.equal(action, 'save');
  assert.equal(pick.searchPickedId, idle.id);
  pick.finishSearch(true, 'all');
  assert.equal(pick.selectedId, idle.id, 'Enter commits the preview even without a search term');
}
const view = new OverviewView();
for (const filter of ['active', 'unread']) {
  const lookup = new OverviewView();
  const tasks = ['alpha', 'beta', 'gamma'].map((id, i) => ({
    ...idle, id, title: '检查任务 ' + id, tmuxSession: 'hud-' + id, tmuxPane: '%' + (12 + i),
  }));
  const show = (rows = tasks) => {
    const overview = lookup.snapshot(sample(rows), [], undefined, undefined, 'status', filter);
    const measure = { wantedRows: 0 };
    renderOverviewLayout({
      overview, overviewFilter: filter, overviewSearching: !!lookup.editor,
      overviewSelectionId: lookup.selectedId, overviewSearchSelectionId: lookup.searchPickedId,
      overviewSearch: lookup.query,
    }, { barWidth: 8 }, 100, 5, 100, measure);
    const selected = measure.overviewRows?.find(row => row.selected)?.session;
    assert.equal(selected, lookup.selection(filter), 'paint and input resolve the identical task');
    return selected?.id;
  };
  lookup.snapshot(sample(tasks), []);
  for (const row of tasks) assert.ok(lookup.toggleUnread(row, filter));
  lookup.selectedId = 'alpha';
  assert.equal(show(), 'alpha');
  assert.ok(lookup.acknowledge('alpha'));
  assert.equal(show(), 'alpha', 'the read row stays under the cursor outside search');
  lookup.editor = new LineEditor('检查任务', delta => lookup.move(filter, undefined, delta));
  assert.equal(show(), 'beta', 'the old read row is excluded from all search results');
  lookup.editor.input('\x1b[B');
  assert.equal(show(), 'gamma');
  assert.equal(lookup.finishSearch(true, filter), true);
  assert.equal(show(), 'gamma');
  lookup.editor = new LineEditor('检查任务');
  assert.equal(show(), 'beta');
  assert.equal(show([tasks[2], tasks[1]]), 'beta', 'the initial preview survives a refresh');
  assert.equal(show([tasks[2]]), undefined, 'a vanished result cannot pick the replacement');
  assert.equal(lookup.finishSearch(true, filter), false);
  assert.equal(show([tasks[2]]), undefined);
  lookup.move(filter, undefined, 1);
  assert.equal(show([tasks[2]]), 'gamma', 'explicit navigation chooses another row');
  lookup.editor = new LineEditor('检查任务');
  assert.equal(show([tasks[2]]), 'gamma');
  show([{ ...tasks[2], tmuxSession: 'replaced' }]);
  assert.equal(lookup.finishSearch(true, filter), false, 'a changed destination requires reselection');
  lookup.editor = new LineEditor('检查任务');
  assert.equal(show([tasks[2]]), 'gamma');
  show([{ ...tasks[2], tmuxPane: '%999' }]);
  assert.equal(lookup.finishSearch(true, filter), false, 'a reused session name requires reselection');
}
const baseline = sample(rows);
for (const changes of [{ tmuxSession: 'hud-replacement' }, { tmuxPane: '%989' }]) {
  const choice = new OverviewView();
  choice.editor = new LineEditor('Ship new');
  choice.snapshot(sample([active]), []);
  assert.equal(choice.finishSearch(true, 'all'), true);
  choice.snapshot(sample([{ ...active, ...changes }]), []);
  assert.equal(choice.selection('all'), undefined, 'a confirmed search cannot follow a new window');
  choice.move('all', undefined, 1);
  assert.equal(choice.selection('all')?.id, active.id, 'the new address may be explicitly selected');
}
const queue = new OverviewView();
const waiting = (id, start, phase = 'awaiting-approval') => ({ ...active, id, tmuxSession: 'hud-' + id,
  turnActivity: { ...activity(phase, 't-' + id), since: new Date(start) } });
const work = [waiting('failed', 1, 'failed'), waiting('short', 90), waiting('old', 30),
  { ...waiting('question', 20, 'thinking'), pendingQuestionCount: 1 }];
const tasks = items => queue.snapshot(sample(items), ['failed'], 'failed', undefined, 'status', 'attention');
assert.deepEqual(tasks(work).sessions.map(s => s.id), ['old', 'short', 'question', 'failed']);
assert.equal(queue.selection('attention', 'failed')?.id, 'old');
assert.equal(queue.selection('attention')?.attentionSince?.getTime(), 30);
queue.moveAttention('attention', undefined, 1);
assert.equal(queue.selectedId, 'short');
tasks(work.map(row => row.id === 'short' ? waiting('short', 100, 'idle') : row));
assert.equal(queue.selectedId, 'old', 'a settled task advances to the most urgent remaining item');
tasks(work.filter(row => row.id !== 'old'));
assert.equal(queue.selection('attention'), undefined, 'disappearing does not establish that a task was handled');
for (const peersOnly of [false, true]) {
  const search = new OverviewView();
  if (peersOnly) search.openPeers(['alpha', 'beta']);
  const alpha = { ...waiting('alpha', 1), title: 'target A', tmuxPane: '%11' };
  const beta = { ...waiting('beta', 2), title: 'target B', tmuxPane: '%12' };
  const scan = (...rows) => search.snapshot(sample(rows), [], 'self', undefined, 'status', 'attention');
  scan(alpha, beta);
  search.editor = new LineEditor('target');
  scan(alpha, beta);
  assert.equal(search.finishSearch(true, 'attention'), true);
  assert.equal(search.selection('attention')?.tmuxPane, '%11');
  scan({ ...alpha, turnActivity: activity('idle') }, beta);
  assert.equal(search.selection('attention'), undefined, 'resolving a confirmed match cannot redirect the next Enter');
  scan(beta);
  assert.equal(search.selection('attention'), undefined, 'more scans do not select a replacement');
  search.moveAttention('attention', 'self', 1);
  assert.equal(search.selection('attention')?.tmuxPane, '%12');
  search.editor = new LineEditor('target A');
  scan(beta);
  assert.equal(search.finishSearch(true, 'attention'), true);
  scan(alpha, beta);
  assert.equal(search.selection('attention'), undefined, 'no match was confirmed, even if one appears later');
  search.move('attention', 'self', 1);
  assert.equal(search.selection('attention')?.tmuxPane, '%11');
}
const checkingPeers = new OverviewView();
checkingPeers.openPeers(['advertised']);
const preparing = checkingPeers.snapshot(sample([{ id: 'advertised', tmuxSession: 'peer', tmuxPane: '%14', refreshing: true }]),
  [], 'self', undefined, 'status', 'attention');
assert.equal(checkingPeers.selection('attention'), undefined, 'a signal is not an actionable identity');
const checkingFrame = renderOverviewLayout({ overview: preparing, overviewPeersOnly: true, overviewFilter: 'attention' },
  { barWidth: 8 }, 80, 6, 80, {}, true).join('\n');
assert.match(checkingFrame, /Checking 1 for pending items/);
assert.doesNotMatch(checkingFrame, /No live peers|Peer attention 0/);
checkingPeers.snapshot(sample([waiting('advertised', 5)]), [], 'self', undefined, 'status', 'attention');
assert.equal(checkingPeers.selection('attention')?.id, 'advertised');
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

// Closing a panel releases the decorated and shared rows without losing
// the earlier completion baseline or explicit read receipts.
const hidden = new OverviewView();
const observeHidden = row => hidden.snapshot({ ...sample([row]), namespace: 'private' }, []).sessions[0];
observeHidden(active);
hidden.inspect(active);
hidden.releaseRows();
assert.equal(hidden.selection('all'), undefined);
assert.equal(hidden.inspected(sample([active]), 'all').state, 'empty');
assert.ok(observeHidden(done).unread, 'a completion while closed still becomes unread');
assert.ok(hidden.acknowledge(done.id));
hidden.releaseRows();
assert.ok(!observeHidden(done).unread, 'reopening a read completion keeps it read');
assert.ok(hidden.toggleUnread(done, 'all'));
hidden.releaseRows();
assert.ok(observeHidden(done).unread, 'a manual mark survives the release');
assert.ok(!hidden.snapshot({ ...sample([done]), namespace: 'other' }, []).sessions[0].unread);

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
const vanished = restore(checkpoint);
vanished.update(sample(many.slice(0, 128)));
const returned = restore(vanished.checkpoint(namespace));
returned.update(sample([done, ...many]));
assert.ok(returned.unread.has('alpha'), '128 visible read rows must not evict a temporarily absent unread task');
assert.equal(returned.checkpoint(namespace).rows.length, 128);

const manual = new CompletionHistory();
assert.equal(manual.mark({ id: 'hud:pending', freshPrompt: true }), false);
assert.equal(manual.mark(idle), true);
manual.update(sample([idle]), idle.id);
assert.ok(manual.unread.has(idle.id), 'only an explicit mark can make the current task unread');
assert.ok(manual.acknowledge(idle.id));
assert.equal(manual.mark(active), true);
manual.update(sample([active]));
assert.ok(manual.unread.has(active.id), 'an explicit mark survives refresh during a running turn');
manual.update(sample(many));
const marked = restore(manual.checkpoint(namespace));
const closed = { ...done, turnActivity: activity('exited', 'turn-a') };
marked.update(sample([closed]));
assert.ok(marked.unread.has(active.id), 'closing the active pane is not a read receipt');
marked.update(sample([active]));
assert.ok(marked.acknowledge(active.id, 'turn-a', active));
marked.update(sample([active]));
assert.equal(marked.unread.size, 0);
marked.update(sample([done]));
assert.ok(marked.unread.has(active.id), 'reading an in-progress task still allows a completion notification');
marked.update(sample([closed]));
assert.ok(marked.unread.has(active.id), 'closing a pane preserves the unread completion in history');

const navigation = new OverviewView();
const items = sample([rows[2], idle, active, rows[3], rows[4]]);
navigation.snapshot(items, []);
navigation.selectedId = idle.id;
assert.ok(navigation.moveAttention('all', undefined, 1));
assert.equal(navigation.selectedId, 'question', 'start after the cursor, even when it is on a quiet row');
assert.ok(navigation.moveAttention('all', undefined, -1));
assert.equal(navigation.selectedId, 'approve');
assert.ok(navigation.moveAttention('all', undefined, -1));
assert.equal(navigation.selectedId, 'broken', 'N wraps to the final issue');
assert.ok(navigation.moveAttention('all', undefined, 1));
assert.equal(navigation.selectedId, 'approve', 'n wraps to the first issue');
assert.equal(navigation.moveAttention('completed', undefined, 1), false);
assert.equal(navigation.selectedId, 'approve', 'no matching issues leaves the cursor untouched');
assert.ok(navigation.toggleUnread(idle, 'all'));
assert.ok(navigation.toggleUnread(active, 'all'));
const flagged = navigation.snapshot(items, []);
assert.deepEqual(filteredSessions(flagged.sessions, 'unread').map(row => row.id), [idle.id, active.id]);
navigation.selectedId = idle.id;
assert.ok(navigation.toggleUnread(navigation.selection('unread'), 'unread'));
navigation.snapshot(items, []);
assert.equal(navigation.selection('unread')?.id, active.id, 'manually reading advances to the next unread task');
assert.ok(navigation.toggleUnread(navigation.selection('unread'), 'unread'));
navigation.snapshot(items, []);
assert.equal(navigation.selection('unread'), undefined);

const shortcut = new OverviewView();
shortcut.search = '归档';
shortcut.selectedId = idle.id;
shortcut.openPeers(['important']);
const peerRows = sample([
  { ...rows[2], id: 'my-task', tmuxSession: 'mine' },
  { ...rows[4], id: 'old-history' },
  { ...rows[4], id: 'closed', tmuxSession: 'closed', targets: [{ tmuxSession: 'closed', codexExited: true }] },
  { ...rows[2], id: 'another', tmuxSession: 'another' },
  { ...rows[4], id: 'important', tmuxSession: 'important' },
  { ...idle, tmuxSession: 'done' },
]);
const peerList = shortcut.snapshot(peerRows, ['another'], 'my-task');
assert.deepEqual(peerList.sessions.map(row => row.id), ['important', 'another'],
  'the advertised live issue comes before other live work, stale and self targets excluded');
assert.equal(shortcut.query, '');
assert.equal(shortcut.selection('attention')?.id, 'important');
shortcut.moveAttention('attention', 'my-task', 1);
assert.equal(shortcut.selectedId, 'another');
shortcut.closePeers();
assert.equal(shortcut.query, '归档');
assert.equal(shortcut.selectedId, idle.id);
assert.equal(shortcut.peersOnly, false);
console.log('test-overview-view: PASS');
