import assert from 'node:assert/strict';
import { displayedOverviewRow, displayedOverviewRowAt, headerControlAt, invalidateRenderedFrame,
  renderToStdout } from '../../dist/render/index.js';
import { stripAnsi, visualLength } from '../../dist/render/colors.js';
import { overviewKey } from '../../dist/collectors/overview-snapshot.js';

const sessions = Array.from({ length: 7 }, (_, i) => ({
  id: 'task-id-' + i, projectName: 'prj', cwd: '/work/prj',
  title: '同一个任务，' + '相同项目的任务名称前缀很长，只有这里有区别，'.repeat(3) + '第' + i + '项',
  tmuxSession: 'codex-hud-work-' + i, tmuxPane: '%' + (100 + i * 2),
  turnActivity: { phase: 'awaiting-approval' }, pendingQuestionCount: 3,
  contextUsage: { percent: 20 }, lastActivityAt: new Date(),
}));
const data = {
  config: {}, project: { cwd: '/work/prj', projectName: 'prj' }, git: { isGitRepo: false },
  displayMode: 'overview', overview: { sessions, updatedAt: new Date(), namespace: 'fixture' },
  overviewSelfSessionId: sessions[0].id, overviewSelectionId: sessions[3].id,
};
function paint(width, height, input = data) {
  const { columns, rows, write } = process.stdout;
  let frame = '';
  try {
    process.stdout.columns = width;
    process.stdout.rows = height;
    process.stdout.write = value => { frame += value; return true; };
    invalidateRenderedFrame();
    renderToStdout(input);
  } finally {
    Object.assign(process.stdout, { columns, rows, write });
  }
  const lines = stripAnsi(frame).split(/\r?\n/);
  const selected = lines.findIndex(line => line.startsWith('> '));
  assert.ok(selected >= 0, frame);
  assert.equal(displayedOverviewRow()?.id, input.overviewSelectionId);
  assert.equal(displayedOverviewRowAt(selected + 1)?.id, input.overviewSelectionId);
  assert.ok(lines.every(line => visualLength(line) <= width), frame);
  const controls = lines[0].indexOf('[view]');
  assert.ok(controls >= 0, frame);
  assert.equal(headerControlAt(visualLength(lines[0].slice(0, controls)) + 1, 1), 'view');
  return { target: lines[selected], frame: lines.join('\n') };
}
for (const width of [25, 32, 60, 139]) {
  const { target } = paint(width, 4);
  assert.match(target, /3项.*%106/, target);
  assert.match(target, /Q3|3 to answer/, target);
  const next = paint(width, 4, { ...data, overviewSelectionId: sessions[4].id });
  assert.match(next.target, /4项.*%108/);
}
const log = { ...sessions[4], tmuxSession: undefined, tmuxPane: undefined, pendingQuestionCount: 0,
  turnActivity: { phase: 'idle' } };
const selectedLog = { ...data, overviewSelectionId: log.id, uiNotice: 'Log only · no live HUD',
  overview: { ...data.overview, sessions: [...sessions.slice(0, 4), log] } };
for (const [w, h] of [[39, 4], [50, 5]]) {
  const result = paint(w, h, selectedLog);
  assert.match(result.frame, /Log only · no live HUD/);
  assert.match(result.target, /log/);
}
for (const width of [48, 60, 80, 150]) {
  const title = 'History report';
  const snapshot = { ...selectedLog, uiNoticeShort: 'no live HUD',
    overview: { ...selectedLog.overview, sessions: [sessions[0], { ...log, title }] } };
  const { target } = paint(width, 1, snapshot);
  assert.match(target, /History report.*no live HUD/, target);
}
const busy = paint(48, 3, { ...selectedLog, collectorHealth: { overview: { status: 'error' } },
  rateLimits: { primary: { used_percent: 100, window_minutes: 300, resets_at: Math.round(Date.now() / 1000) + 3600 } } });
assert.match(busy.frame, /Log only/);
assert.match(busy.frame, /0% left/);
const exhausted = { ...data, rateLimits: {
  primary: { used_percent: 100, window_minutes: 300 },
  secondary: { used_percent: 100, window_minutes: 10080 },
} };
assert.match(paint(25, 4, exhausted).frame.split('\n')[0], /5h 0% 7d 0%.*\[view\] \[\?\]/);
const both = paint(139, 4, { ...exhausted, collectorHealth: { overview: { status: 'error' } } });
assert.match(both.frame.split('\n')[0], /5h 0%.*7d 0%.*overview/i);
assert.ok(displayedOverviewRowAt(3) && displayedOverviewRowAt(4), 'two targets stay actionable below both alerts');
const same = sessions.slice(0,3).map((item, i) => ({
  ...item, tmuxSession: undefined, tmuxPane: undefined, title: '继续', id: '01a27cef-aaaa-7666-9999-12345678900' + i,
}));
const duplicate = paint(139, 4, { ...data, overviewSelfSessionId: undefined, overviewSelectionId: same[0].id,
  overview: { ...data.overview, sessions: same } });
assert.equal(new Set(duplicate.frame.match(/log \w{8}/g)).size, 3, 'same timestamp, same title, three distinct addresses');
const tmux = process.env.TMUX;
try {
  process.env.TMUX = '/tmp/with,commas/socket,123,4';
  const key = overviewKey('demo');
  process.env.TMUX = '/tmp/with,commas/socket,123,5';
  assert.equal(overviewKey('demo'), key);
  process.env.TMUX = '/tmp/with,commas/socket,456,5';
  assert.notEqual(overviewKey('demo'), key);
} finally {
  if (tmux === undefined) delete process.env.TMUX; else process.env.TMUX = tmux;
}
console.log('test-overview-feedback: PASS');
