import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { stripAnsi, visualLength } from '../../dist/render/colors.js';
import { headerControlAt, invalidateRenderedFrame, renderToStdout } from '../../dist/render/index.js';
import { renderToolsLine, renderTurnActivityLine } from '../../dist/render/lines/activity-line.js';

const now = Date.now();
const ago = ms => new Date(now - ms);
const running = { id: 'live', status: 'running', name: 'exec', target: 'npm test', timestamp: ago(4100) };
const busy = {
  config: { model: 'gpt-6' }, git: { isGitRepo: false },
  project: { cwd: '/demo', projectName: 'demo' },
  session: { id: 'hud', title: '处理多任务和渲染稳定性测试', cwd: '/demo', startTime: ago(0),
    sandboxMode: 'danger-full-access', approvalPolicy: 'never' },
  turnActivity: { phase: 'running-tool', since: ago(4500), lastActivityAt: ago(0) },
  contextUsage: { percent: 20, used: 2000, total: 10000 },
  toolActivity: { recentCalls: [running], totalCalls: 1 },
};
const peerSummary = { approvals: 1, questions: 2, issues: 0 };
function paint(data, width, height) {
  process.stdout.columns = width;
  process.stdout.rows = height;
  invalidateRenderedFrame();
  let output = '';
  const original = process.stdout.write;
  try {
    process.stdout.write = value => { output += value; return true; };
    const { wantedRows } = renderToStdout(data);
    const rows = stripAnsi(output).split('\n');
    assert.equal(rows.length, height);
    assert.ok(rows.every(row => visualLength(row) <= width));
    if (process.env.NO_COLOR) assert.doesNotMatch(output, /\x1b\[[0-9;]*m/);
    return { rows, wantedRows };
  } finally { process.stdout.write = original; }
}

for (const layoutPreset of ['standard', 'coexist']) {
  for (const width of [32, 60, 110]) {
    const waiting = { ...busy, pendingQuestionCount: 1, turnActivity: { ...busy.turnActivity, phase: 'awaiting-approval' } };
    for (const sample of [busy, waiting]) {
      const data = { ...sample, layoutPreset };
      const baseline = paint(data, width, 3);
      const { rows, wantedRows } = paint({ ...data, peerSummary }, width, 3);
      const row = rows.findIndex(line => line.includes('[f] 3'));
      assert.ok(row >= 0, `${layoutPreset} ${width}x3 · ${rows.join('\n')}`);
      if (width >= 60) assert.equal(row, 0, 'the compact badge prefers the heading');
      assert.equal(rows.join('\n').match(/\[f\]/g).length, 1);
      assert.match(rows[0], /处理.*\[FULL ACCESS\].*\[view\] \[\?\]/);
      if (sample === waiting) assert.match(rows[1], /Approval needed.*1 to answer/);
      else assert.match(rows.join('\n'), /npm test/);
      assert.equal(wantedRows, baseline.wantedRows, 'a short-lived peer signal does not resize this session');
      const start = visualLength(rows[row].split('[f]')[0]) + 1;
      assert.equal(headerControlAt(start, row + 1), 'attention');
      assert.equal(headerControlAt(start + 4, row + 1), 'attention');
      assert.equal(headerControlAt(start - 1, row + 1), null);
      assert.equal(headerControlAt(start + 5, row + 1), null);
      assert.equal(headerControlAt(width - 9, 1), 'view');
      assert.equal(headerControlAt(width, 1), 'help');
      paint(data, width, 3);
      assert.notEqual(headerControlAt(start, row + 1), 'attention', 'resolved signals lose their hit area');
    }
  }
  const roomy = paint({ ...busy, layoutPreset, peerSummary }, 120, 9).rows;
  assert.equal(roomy.join('\n').match(/\[f\]/g).length, 1);
  const detail = roomy.findIndex(row => row.includes('[f] Other sessions'));
  assert.ok(detail > 0);
  assert.equal(headerControlAt(1, detail + 1), 'attention');
  assert.equal(headerControlAt(visualLength(roomy[detail]), detail + 1), 'attention');
  const crowded = { ...busy, layoutPreset, peerSummary,
    contextUsage: { ...busy.contextUsage, percent: 80, used: 8000, compactCount: 18 },
    toolActivity: { recentCalls: [{ ...running, name: 'exec_command', target: 'npm run build-the-entire-project' }], totalCalls: 1 },
  };
  const work = paint(crowded, 32, 3).rows;
  assert.match(work[0], /处理.*\[FULL ACCESS\].*\[view\] \[\?\]/);
  assert.match(work.join('\n'), /\[f\] 3/);
  if (layoutPreset === 'standard') {
    assert.match(work[1], /20% left.*18.*\[f\] 3/);
    assert.match(work[2], /exec_command/);
  }
  const approval = paint({ ...crowded, pendingQuestionCount: 1,
    turnActivity: { ...busy.turnActivity, phase: 'awaiting-approval' } }, 32, 3).rows;
  assert.match(approval[1], /Approval needed.*Q1.*\[f\] 3/);
  assert.equal(headerControlAt(32, 2), 'attention');
  assert.equal(headerControlAt(27, 2), null);
  const workspace = paint({ ...crowded, session: { ...busy.session,
    sandboxMode: 'workspace-write', approvalPolicy: 'on-request' } }, 60, 3).rows;
  assert.ok(workspace[0].includes(busy.session.title), 'a peer action does not add unrelated metadata and squeeze the title');
  assert.match(workspace[0], /\[f\] 3.*\[view\] \[\?\]/);
}

// A live duration must not make the second tool hop on 9.9s → 10s → 1m00s.
const offset = elapsed => {
  const line = stripAnsi(renderToolsLine({ recentCalls: [
    { ...running, timestamp: ago(elapsed) },
    { ...running, timestamp: ago(0), id: 'second', target: 'git diff' },
  ], totalCalls: 2 }, 112, now));
  assert.match(line, /npm test.*git diff/);
  return line.indexOf('git diff');
};
assert.equal(new Set([9900, 10_000, 59_000, 60_000, 600_000].map(offset)).size, 1);
const groupOffset = calls => {
  const line = stripAnsi(renderToolsLine({ recentCalls: Array.from({ length: calls },
    (_, i) => ({ ...running, id: String(i) })), totalCalls: calls }, 112, now));
  assert.match(line, /tools running.*npm test/);
  return line.indexOf('npm test');
};
assert.equal(groupOffset(9), groupOffset(10));
const callOffset = (calls, ms) => {
  const activity = { phase: 'thinking', since: ago(ms), lastActivityAt: ago(0) };
  const line = stripAnsi(renderTurnActivityLine(activity, 100, now, 0, { calls }));
  assert.match(line, /tool calls this turn/);
  return line.indexOf('tool calls');
};
assert.equal(callOffset(9, 9900), callOffset(10, 10_000));

const done = { phase: 'idle', since: ago(0), lastActivityAt: ago(0), lastTurnDurationMs: 12_000 };
const phaseLine = (turn, delta, questions = 0) => stripAnsi(renderTurnActivityLine(turn, 100, now + delta, questions));
assert.match(phaseLine(done, 0), /Completed in 12s.*Idle/);
assert.match(phaseLine(done, 7999), /Completed in 12s/);
assert.match(phaseLine(done, 8000), /Idle.*last turn 12s/);
assert.doesNotMatch(phaseLine(done, 8000), /Completed/);
assert.doesNotMatch(phaseLine(done, -1), /Completed/);
assert.doesNotMatch(phaseLine({ ...done, lastTurnDurationMs: undefined }, 0), /Completed/);
assert.doesNotMatch(phaseLine({ ...done, phase: 'failed' }, 0), /Completed/);
assert.doesNotMatch(phaseLine({ ...done, since: ago(60_000), lastActivityAt: ago(0) }, 0), /Completed/);
assert.match(phaseLine(done, 0, 2), /2 to answer/);
assert.doesNotMatch(phaseLine(done, 0, 2), /Completed/);
assert.match(stripAnsi(renderTurnActivityLine(done, 25, now, 2)), /Idle.*2 to answer/);

if (!process.env.NO_COLOR) {
  const plain = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], {
    encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' },
  });
  assert.equal(plain.status, 0, plain.stderr);
}
console.log('test-single-session-signals: PASS');
