import assert from 'node:assert/strict';
import { renderHud } from '../../dist/render/header.js';
import { OverviewView } from '../../dist/ui/overview.js';
import { visualLength, stripAnsi } from '../../dist/render/colors.js';
const target = 'codex-hud-project-with-a-long-name-12345678-20261106120000-12345';
const data = { config: {}, git: { isGitRepo: false }, project: { cwd: '/tmp/project', projectName: 'project' },
  sessionStart: new Date(), inspectionVisible: true, hudSession: target,
  bindingInfo: { source: 'unbound', error: 'Rollout unavailable' },
  collectorHealth: { rollout: { status: 'error', errorSummary: 'Cannot read session log' } },
};
for (const width of [28, 60, 120]) {
  const pages = Array.from({ length: 20 }, (_, inspectionPage) => renderHud({ ...data, inspectionPage }, { width, maxLines: 5, showDetails: true }));
  assert.ok(pages.every(rows => rows.length <= 5 && rows.every(row => visualLength(row) <= width)));
  const contents = pages.flatMap(rows => rows.slice(1, -1)).map(stripAnsi).join('');
  assert.ok(contents.includes(target), 'full target remains recoverable across wrapped pages');
  assert.match(contents, /Cannot read session log/);
  assert.match(contents, /Quota: unavailable/);
  assert.match(contents, /codex-hud --doctor --json/);
  const waiting = { ...data, bindingInfo: { source: 'unbound', reliability: 'pending', error: null,
    waitingReason: 'Waiting for confirmed connection ownership' } };
  const explanation = Array.from({ length: 20 }, (_, inspectionPage) =>
    renderHud({ ...waiting, inspectionPage }, { width, maxLines: 5, showDetails: true })
      .slice(1, -1).map(stripAnsi).join('')).join('');
  assert.match(explanation, /Waiting for confirmed connection ownership/);
  assert.match(explanation, /Binding: unbound · pending/);
  assert.doesNotMatch(explanation, /Send a message in Codex/);
}
const overview = { ...data, inspectionVisible: false, displayMode: 'overview', overviewSelectionId: 'selected',
  overview: { sessions: [{ id: 'selected', tmuxSession: target, title: 'Fix important failure', projectName: 'project',
    turnActivity: { phase: 'failed' } }], updatedAt: new Date() } };
overview.overview.sessions[0].tmuxPane = '%42';
const selected = renderHud(overview, { width: 100, maxLines: 5, showDetails: true }).find(row => stripAnsi(row).includes('> '));
assert.ok(stripAnsi(selected).includes('%42'), 'compact address is a complete actionable pane ID');
assert.ok(/\x1b\[(?:36|48;|1m)/.test(selected), 'selection is visually emphasized without crude row-wide underline');
assert.ok(!selected.includes('\x1b[4m'), 'selection avoids row-wide underline that collides with progress tracks');
assert.ok(/\x1b\[(?:31|91|38;2;[^m]+)m/.test(selected), 'failure retains its semantic color');
assert.ok(!selected.includes('\x1b[7m'), 'selection does not erase semantic colors');
const remote = { id: 'remote', tmuxSession: 'hud-remote', cwd: '/remote', projectName: 'remote',
  turnActivity: { phase: 'failed' } };
const filtered = { ...overview, overviewSelfSessionId: 'local', overviewSelectionId: undefined, overviewFilter: 'attention',
  overview: { updatedAt: new Date(), sessions: [
    { id: 'local', tmuxSession: 'hud-local' },
    { id: 'history', projectName: 'history', turnActivity: { phase: 'failed' } }, remote,
  ] } };
const frame = input => renderHud(input, { width: 100, maxLines: 6, showDetails: true }).map(stripAnsi).join('\n');
assert.match(frame(filtered), /> +remote/, 'Enter target is marked even when the local row is filtered out');
assert.match(frame({ ...filtered, inspectionVisible: true }), /Target: hud-remote/);
const gone = frame({ ...filtered, inspectionVisible: true, overviewSelectionId: 'gone' });
assert.match(gone, /No available overview target/);
assert.doesNotMatch(gone, /Target:|Directory:|hud-local/);

// The list advances when an approval is resolved. The open info page keeps the
// original pane, including when a peer-only list drops the resolved row.
for (const peersOnly of [false, true]) {
  const view = new OverviewView();
  if (peersOnly) view.openPeers([]);
  const picked = { ...remote, tmuxPane: '%42', title: 'private prompt', turnActivity: { phase: 'awaiting-approval' } };
  const next = { id: 'another', tmuxSession: 'hud-another', tmuxPane: '%43', turnActivity: { phase: 'failed' } };
  const update = (row, namespace = 'one') => {
    const snapshot = { updatedAt: new Date(), namespace, sessions: row ? [next, row] : [next] };
    const overview = view.snapshot(snapshot, [], 'local', undefined, 'status', 'attention');
    return { ...filtered, overview, overviewSelectionId: view.selectedId, inspectionVisible: true,
      overviewInspection: view.inspected(snapshot, 'attention') };
  };
  update(picked);
  view.inspect(view.selection('attention'));
  assert.match(frame(update(picked)), /Target: hud-remote.*Approval needed/);
  const updating = update({ ...picked, refreshing: true, turnActivity: { phase: 'idle' } });
  assert.equal(view.selectedId, picked.id, 'a partial scan cannot advance the pending cursor');
  assert.match(frame(updating), /Updating session log/);
  assert.doesNotMatch(frame(updating), /Resolved|hud-another/);
  const resolved = update({ ...picked, turnActivity: { phase: 'idle' } });
  assert.equal(view.selection('attention')?.id, 'another', 'leaving info returns to the next pending task');
  assert.match(frame(resolved), /Resolved.*\n.*Target: hud-remote/);
  assert.doesNotMatch(frame(resolved), /hud-another|Approval needed|open this target/);
  assert.match(frame({ ...resolved, inspectionPage: 1 }), /Resolved/);
  process.env.CODEX_HUD_HIDE_TITLES = '1';
  const hidden = renderHud(resolved, { width: 100, maxLines: 40, panel: true }).map(stripAnsi).join('\n');
  delete process.env.CODEX_HUD_HIDE_TITLES;
  assert.doesNotMatch(hidden, /private prompt|hud-another/);
  for (const [row, expected] of [
    [{ ...picked, tmuxPane: '%99' }, /Target changed/],
    [{ ...picked, tmuxSession: 'replacement' }, /Target changed/],
    [{ ...picked, turnActivity: { phase: 'exited' } }, /Session offline/],
    [{ ...picked, tmuxSession: undefined, tmuxPane: undefined }, /Session offline/],
    [undefined, /Session offline/],
  ]) {
    const message = frame({ ...update(row), inspectionPage: 8 });
    assert.match(message, expected);
    assert.doesNotMatch(message, /hud-another|hud-remote|private prompt|replacement|%99/);
  }
  assert.match(frame(update(picked, 'other')), /Target changed/);
  view.inspect(null);
  assert.match(frame(update(picked)), /No selection/);
}

const logs = new OverviewView();
const local = new OverviewView();
const startup = { sessions: [], updatedAt: new Date(0) };
const bound = { id: 'me', title: 'first frame', tmuxSession: target, tmuxPane: '%41' };
const measure = { wantedRows: 0 };
renderHud({ ...overview, overview: startup, overviewSelfSessionId: bound.id, overviewSelectionId: undefined,
  session: { id: bound.id, title: bound.title }, bindingInfo: { paneId: bound.tmuxPane } },
  { width: 100, maxLines: 5, panel: true, measure });
const firstTarget = measure.overviewRows.find(row => row.selected).session;
assert.equal(firstTarget.tmuxPane, bound.tmuxPane);
assert.equal(firstTarget.tmuxSession, target);
local.inspect(firstTarget);
assert.equal(local.inspected(startup, 'all').state, 'loading');
const scanned = { sessions: [bound], updatedAt: new Date() };
local.snapshot(scanned, [], bound.id);
assert.equal(local.inspected(scanned, 'all').row, bound);
assert.equal(local.inspected({ ...scanned, sessions: [{ ...bound, tmuxPane: '%42' }] }, 'all').state, 'changed');
const history = { sessions: [{ id: 'logs', title: 'old task' }], updatedAt: new Date() };
logs.inspect(history.sessions[0]);
assert.equal(logs.inspected({ sessions: [], updatedAt: new Date(0) }, 'all').state, 'loading',
  'a bound row can be painted before the first scan and must not be declared offline');
logs.snapshot(history, []);
logs.inspect(logs.selection('all'));
const logFrame = frame({ ...overview, inspectionVisible: true, overview: history, overviewInspection: logs.inspected(history, 'all') });
assert.match(logFrame, /Log only/);
assert.doesNotMatch(logFrame, /open this target/);
console.log('test-inspection-ui: PASS');
