import assert from 'node:assert/strict';
import { stripAnsi, visualLength } from '../../dist/render/colors.js';
import { renderHelp } from '../../dist/render/help.js';
import { renderHud } from '../../dist/render/header.js';
import { renderInspection } from '../../dist/render/inspection.js';

const task = {
  config: {}, git: { isGitRepo: false }, project: { projectName: 'demo', cwd: '/tmp/demo' },
  session: { id: '019f-demo', cwd: '/tmp/demo', rolloutPath: '/tmp/demo/rollout.jsonl' },
  hudSession: 'hud-demo', layoutPreset: 'coexist',
};
const views = [task, { ...task, displayMode: 'overview' }, { ...task, displayMode: 'overview', overviewPeersOnly: true }];
const plain = (lines, width, height) => {
  assert.ok(lines.length <= height);
  for (const line of lines) {
    assert.ok(visualLength(line) <= width, stripAnsi(line));
    if (process.env.NO_COLOR) assert.equal(line, stripAnsi(line));
  }
  return lines.map(stripAnsi);
};
const pages = heading => Number(heading.match(/(\d+)\/(\d+)/)?.[2]);

process.env.CODEX_HUD_TOGGLE_KEY = 'Prefix+键';
const medium = plain(renderHelp(task, 60, 5), 60, 5);
assert.match(medium[1], /switch view.*f: issues in live peers/);
assert.ok(pages(medium[0]) <= 3);
for (const width of [110, 112]) {
  for (const [height, maximum] of [[2, 6], [3, 4], [4, 3], [5, 2], [7, 1]]) {
    for (const data of views) {
      const frame = helpPage => plain(renderHelp({ ...data, helpPage }, width, height), width, height);
      const first = frame(0);
      const count = pages(first[0]);
      assert.ok(count >= 1 && count <= maximum, first[0]);
      if (data.displayMode === 'overview') {
        assert.match(first[1], /j\/k: select.*\/ search.*Enter: open live HUD/);
        assert.ok(first[1].includes(data.overviewPeersOnly ? 'f: return to single view' : 'f: all issues'));
      } else {
        assert.match(first[1], /Prefix\+键: switch view.*f: issues in live peers.*i: inspect.*a: agents/);
      }
      const entries = Array.from({ length: count }, (_, i) => frame(i).slice(1)).flat();
      assert.equal(entries.length, 6);
      for (const command of ['Prefix+键: switch view', 't: tool text', 'd: history/info', 'c: layout (coexist)',
        'n/N: next/previous', 'Enter: open live HUD', '[me] current', 'p: pin', 'u unread', 'm toggle read',
        '1 running', '2 waiting', '3 completed', '4 live', '5 active', '0 all', 'g project/status',
        'r: rename this HUD', 'Ctrl+U: clear', 'Enter: save', 'Esc: close']) {
        assert.ok(entries.some(row => row.includes(command)), command);
      }
      const firstColumn = entries.find(row => row.includes('Prefix+键')).split('Prefix+键')[0];
      const displayColumn = entries.find(row => row.includes('t: tool text')).split('t: tool text')[0];
      assert.equal(visualLength(firstColumn), visualLength(displayColumn));
      assert.deepEqual(frame(-1), frame(count - 1));
      assert.deepEqual(frame(count), first);
    }
  }
}

// One-row panes reserve eleven cells for the view/help buttons. Even then
// all commands can be read by paging; no terminal escape or half emoji leaks.
process.env.CODEX_HUD_TOGGLE_KEY = '\x1b[31m前缀👩🏽‍💻+G\x1b[0m';
for (const width of [28, 32, 40, 60, 80]) {
  const entries = Array.from({ length: 60 }, (_, helpPage) => {
    const frame = renderHud({ ...task, helpVisible: true, helpPage }, { width, maxLines: 1, reservedRow1Width: 11 });
    return plain(frame, width - 11, 1)[0].replace(/(?: · \d+\/\d+)? j\/k$/, '');
  }).join('');
  assert.match(entries, /前缀👩🏽‍💻\+G: switch view/);
  assert.match(entries, /r: rename this HUD/);
  assert.match(entries, /Ctrl\+U: clear/);
  assert.doesNotMatch(entries, /…|\uFFFD/);
}

const fault = {
  ...task, bindingInfo: { source: 'unbound', error: 'Ownership not confirmed' },
  collectorHealth: { git: { status: 'fresh' }, environment: undefined,
    session: { status: 'stale' }, rollout: { status: 'error', errorSummary: 'Cannot read session log' } },
};
const info = (data, width = 110, height = 5, inspectionPage = 0) =>
  plain(renderInspection({ ...data, inspectionPage }, width, height), width, height);
const first = info(fault).join('\n');
assert.match(first, /Target: hud-demo.*Ownership not confirmed/);
assert.match(first, /Cannot read session log/);
assert.match(first, /codex-hud --doctor --json/);
assert.ok(first.indexOf('rollout: error') < first.indexOf('session: stale'));
assert.doesNotMatch(first, /git: fresh/);
assert.match(info(fault, 110, 2)[1], /Target: hud-demo.*Ownership not confirmed/);
const unbound = info({ ...fault, session: undefined, bindingInfo: undefined }, 110, 3).join('\n');
assert.match(unbound, /Cannot read session log/);
assert.doesNotMatch(unbound, /Send a message in Codex/);
const live = info({ ...task, boundWithoutRollout: true, turnActivity: { phase: 'awaiting-approval' } }, 110, 3).join('\n');
assert.match(live, /Approval needed/);
assert.doesNotMatch(live, /Send a message|Waiting for first message/);

const remote = { id: 'remote', tmuxSession: 'hud-remote', tmuxPane: '%42', refreshing: true,
  turnActivity: { phase: 'awaiting-approval' }, pendingQuestionCount: 2 };
const overview = { ...fault, displayMode: 'overview', overviewSelectionId: remote.id, overview: { sessions: [remote] } };
const current = info(overview, 110, 3).join('\n');
assert.match(current, /Target: hud-remote.*Approval needed.*Questions awaiting your reply: 2/);
assert.doesNotMatch(current, /hud-demo|Ownership not confirmed/);
const target = 'codex-hud-demo-20260909100000-11223';
const named = { ...overview, overview: { sessions: [{ ...remote, tmuxSession: target }] } };
const lead = info(named, 60, 5).join('\n');
assert.ok(lead.includes(target));
assert.equal(lead.match(/Target:/g)?.length, 1);
assert.match(info(named, 60, 2)[1], /Pane: %42.*Approval needed/);
assert.match(info({ ...task, turnActivity: { phase: 'failed', lastTurnError: { message: 'Usage limit' } } }, 110, 2)[1],
  /Turn failed.*Usage limit/);
const unknown = info({ ...task, collectorHealth: { git: { status: 'pending' } } }, 110, 12).join('\n');
assert.match(unknown, /git: pending/);
assert.match(unknown, /Log backlog: unavailable/);
assert.doesNotMatch(unknown, /healthy|git: error|git: fresh/i);

const directory = '/tmp/中文  目录/' + '👩🏽‍💻e\u0301'.repeat(12);
const rolloutPath = directory + '/rollout-019fa73e-2026-12-14.jsonl';
const long = { ...task, hudSession: 'hud-' + '远程任务'.repeat(10), project: { ...task.project, cwd: directory },
  session: { ...task.session, rolloutPath, id: '019fb987-952d-7ec3-9bb6-989715338f04' } };
for (const width of [28, 32, 60, 110]) {
  const count = pages(info(long, width)[0]);
  const lines = Array.from({ length: count }, (_, i) => info(long, width, 5, i).slice(1, -1)).flat();
  const text = lines.join('');
  for (const field of [long.hudSession, long.session.id, directory, rolloutPath]) assert.ok(text.includes(field), field);
  assert.ok(lines.every(line => !line.startsWith('\u0301') && !line.endsWith('\u200d')));
}
console.log('test-compact-overlays: PASS');
