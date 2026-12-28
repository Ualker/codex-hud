import assert from 'node:assert/strict';
import { createHudInput } from '../../dist/ui/input.js';
import { displayedOverviewRowAt, headerControlAt, renderToStdout } from '../../dist/render/index.js';
import { cycleToolDetailsMode } from '../../dist/render/lines/activity-line.js';

const press = (button, x = 10, y = 3) => '\x1b[<' + [button, x, y].join(';') + 'M';
const release = (button, x, y) => press(button, x, y).slice(0, -1) + 'm';

// Test the real decoder against painted cells. Packet boundaries never turn
// a partial report into a key or merge two independent presses.
const { columns, rows, write } = process.stdout;
try {
  process.stdout.columns = 80;
  process.stdout.rows = 5;
  process.stdout.write = () => true;
  renderToStdout({
    displayMode: 'overview', overview: { updatedAt: new Date(), namespace: 'fixture',
      sessions: [{ id: 'demo', title: 'Input test', tmuxSession: 'hud-one', tmuxPane: '%3' }] },
    config: {}, project: { cwd: '/work/prj', projectName: 'prj' }, git: { isGitRepo: false },
  });
} finally { Object.assign(process.stdout, { columns, rows, write }); }
const cells = Array.from({ length: 80 }, (_, i) => i + 1);
const view = cells.find(x => headerControlAt(x, 1) === 'view');
const help = cells.find(x => headerControlAt(x, 1) === 'help');
const row = cells.find(y => displayedOverviewRowAt(y)?.id === 'demo');
assert.ok(view && help && row && row > 1);
const events = [];
const input = createHudInput({
  editor: () => undefined,
  key: key => {
    events.push(key);
    return ['\t', '\x1b[Z', 'B', 'a', 'f'].includes(key);
  },
  mouse: ({ click, wheel }) => events.push(click || wheel),
});
const consume = (...chunks) => {
  for (const chunk of chunks) input.write(chunk);
  input.flush();
  return events.splice(0);
};
assert.deepEqual(consume('t'), ['t']);
assert.deepEqual(consume('\x14', '\r'), ['\x14'], 'adjacent Enter cannot open the newly switched view');
assert.deepEqual(consume('\x14\x14', '4', '5', '0', press(65), '\r'), ['\x14', '\x14', '4', '5', '0', 1, '\r'],
  'fast filtering and scrolling after a view switch must not consume the next deliberate Enter');
assert.deepEqual(consume('\x14', 'j', '\r'), ['\x14', 'j', '\r']);
for (const key of ['\t', '\x1b[Z', 'B', 'a', 'f']) {
  assert.deepEqual(consume(key + '\r\n'), [key]);
  assert.deepEqual(consume(key, '\x1b[I', '\r', '\r'), [key, '\x1b[I', '\r']);
  assert.deepEqual(consume(key, 'j', '\r'), [key, 'j', '\r']);
  assert.deepEqual(consume(key), [key]);
  assert.deepEqual(consume('\r'), ['\r'], 'after the input burst, Enter is intentional');
}
assert.deepEqual(consume(press(0, view, 1)), ['view']);
assert.deepEqual(consume(release(0, view, 1)), []);
assert.deepEqual(consume(press(2, view, 1)), [], 'right button is ignored');
assert.deepEqual(consume(press(65)), [1]);
assert.deepEqual(consume(press(64)), [-1]);
assert.deepEqual(consume(press(65).repeat(3)), [1], 'a scaled notch counts once');
assert.deepEqual(consume(press(65) + press(64)), [1, -1], 'direction changes are distinct');
assert.deepEqual(consume(press(32, view, 1)), [], 'drag motion is ignored');
assert.deepEqual(consume(press(0, view, 1) + release(0, view, 1)), ['view']);
assert.deepEqual(consume(press(0, view - 1, 1)), [], 'clicking text does not toggle');
assert.deepEqual(consume(press(0, help, 1)), ['help']);
for (const packet of [press(0, view, 1), press(0, help, 1)]) {
  for (let split = 1; split < packet.length; split++) {
    input.write(packet.slice(0, split));
    assert.deepEqual(events, [], 'partial mouse bytes never become keyboard input');
    assert.deepEqual(consume(packet.slice(split)), [packet === press(0, view, 1) ? 'view' : 'help']);
  }
}
const click = press(0, 1, row) + release(0, 1, row);
const target = { id: 'demo', tmuxSession: 'hud-one', tmuxPane: '%3' };
for (let i = 0; i <= click.length * 2; i++) {
  const burst = click.repeat(2);
  assert.deepEqual(consume(burst.slice(0, i), burst.slice(i)), [target, target]);
}
assert.deepEqual(consume('j' + click + 'k' + press(65) + click + '\r'), ['j', target, 'k', 1, target],
  'mouse and keys preserve their order and trailing Enter never double-activates a target');

// The focused tool-detail control can also walk its cycle backwards.
assert.equal(cycleToolDetailsMode(1), 'full');
assert.equal(cycleToolDetailsMode(-1), 'targets');
assert.equal(cycleToolDetailsMode(-1), 'off');
assert.equal(cycleToolDetailsMode(1), 'targets');
console.log('test-mouse-input: PASS');
