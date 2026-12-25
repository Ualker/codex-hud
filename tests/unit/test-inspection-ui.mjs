import assert from 'node:assert/strict';
import { renderHud } from '../../dist/render/header.js';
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
console.log('test-inspection-ui: PASS');
