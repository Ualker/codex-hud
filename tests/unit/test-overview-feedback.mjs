import assert from 'node:assert/strict';
import { displayedOverviewRow, displayedOverviewRowAt, headerControlAt, invalidateRenderedFrame,
  renderToStdout } from '../../dist/render/index.js';
import { stripAnsi, visualLength } from '../../dist/render/colors.js';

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
const busy = paint(48, 3, { ...selectedLog, collectorHealth: { overview: { status: 'error' } },
  rateLimits: { primary: { used_percent: 100, window_minutes: 300, resets_at: Math.round(Date.now() / 1000) + 3600 } } });
assert.match(busy.frame, /Log only/);
assert.match(busy.frame, /0% left/);
console.log('test-overview-feedback: PASS');
