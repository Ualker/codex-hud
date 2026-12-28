import assert from 'node:assert/strict';
import { renderToStdout, invalidateRenderedFrame } from '../../dist/render/index.js';
import { getRenderStats } from '../../dist/utils/refresh-metrics.js';
import { stripAnsi } from '../../dist/render/colors.js';

const now = Date.now();
const time = new Date(now - 3000);
const data = {
  displayMode: 'single', config: { model: 'gpt-6' }, git: { isGitRepo: false },
  project: { projectName: 'demo', cwd: '/tmp/demo' },
  session: { id: 'one', title: 'demo task', cwd: '/tmp/demo' },
  turnActivity: { phase: 'thinking', turnId: 'T', since: time, lastActivityAt: time },
  contextUsage: { used: 30000, total: 100000, percent: 30 },
};
const stdout = process.stdout;
const descriptors = Object.getOwnPropertyDescriptors(stdout);
const realNow = Date.now;
const writes = [];
const draw = () => {
  renderToStdout(data);
  assert.ok(writes.length <= 1);
  return writes.pop() ?? '';
};
const rowCount = frame => frame.split('\x1b[2K').length - 1;
try {
  Date.now = () => now;
  for (const [key, value] of Object.entries({ isTTY: true, columns: 110, rows: 6, write: text => writes.push(text) })) {
    Object.defineProperty(stdout, key, { configurable: true, writable: true, value });
  }
  const initial = draw();
  assert.ok(initial.includes('\x1b[?7l') && initial.includes('\x1b[?7h'), 'restore right-edge wrapping after painting');
  assert.ok(!initial.includes('\n') && initial.includes('\x1b[1;1H'));
  assert.ok(rowCount(initial) >= 2);
  assert.equal(draw(), '', 'an unchanged frame issues no write');
  assert.deepEqual(getRenderStats(), { skippedFrames: 1, paintedRows: rowCount(initial) });
  data.session.title = 'updated task';
  const changed = draw();
  assert.ok(rowCount(changed) > 0 && rowCount(changed) < rowCount(initial), JSON.stringify(changed));
  assert.match(stripAnsi(changed), /updated task/);
  assert.equal(getRenderStats().paintedRows, rowCount(initial) + rowCount(changed));
  assert.ok(!changed.includes('\x1b[2J'));
  data.helpVisible = true;
  const help = draw();
  assert.ok(rowCount(help) > rowCount(initial));
  data.helpVisible = false;
  const restored = draw();
  assert.ok(restored.includes('\x1b[6;1H\x1b[2K'), 'clear rows left behind by help');
  stdout.columns = 80;
  assert.ok(draw().includes('\x1b[2J'), 'resizing invalidates the frame');
  invalidateRenderedFrame();
  assert.ok(draw().includes('\x1b[2J'));
  stdout.isTTY = false;
  assert.equal(rowCount(draw()), 6);
  data.session.title = 'independent frame';
  const painted = getRenderStats().paintedRows;
  const pipe = draw();
  assert.equal(getRenderStats().paintedRows, painted + 6);
  assert.equal(rowCount(pipe), 6);
  assert.equal(pipe.split('\n').length, 6);
  assert.ok(!pipe.includes('\x1b[?7l'));
} finally {
  Date.now = realNow;
  for (const key of ['write', 'rows', 'columns', 'isTTY']) {
    if (descriptors[key]) Object.defineProperty(stdout, key, descriptors[key]);
    else delete stdout[key];
  }
}
console.log('test-terminal-frame-updates: PASS');
