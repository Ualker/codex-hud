import assert from 'node:assert/strict';

import { interpretMouseInput, createMouseInputParser } from '../../dist/utils/mouse-input.js';
import { cycleToolDetailsMode } from '../../dist/render/lines/activity-line.js';

// With mouse reporting on, tmux hands wheel and click events to the pane
// instead of entering copy-mode. Only visible header controls react to clicks.

const press = (button, x = 10, y = 3) => `\x1b[<${button};${x};${y}M`;
const hitTest = (x, y) => y === 1 && x >= 20 && x <= 25 ? 'view'
  : y === 1 && x >= 27 && x <= 29 ? 'help' : null;
const release = (button, x = 10, y = 3) => `\x1b[<${button};${x};${y}m`;

assert.deepEqual(interpretMouseInput('t', hitTest), { handled: false, click: null, wheel: 0 }, 'keys are not mouse input');
assert.deepEqual(interpretMouseInput(press(0, 21, 1), hitTest), { handled: true, click: 'view', wheel: 0 }, 'left press is a click');
assert.deepEqual(interpretMouseInput(release(0), hitTest), { handled: true, click: null, wheel: 0 }, 'a release does nothing');
assert.deepEqual(interpretMouseInput(press(2), hitTest), { handled: true, click: null, wheel: 0 }, 'right button is ignored');
assert.deepEqual(interpretMouseInput(press(65), hitTest), { handled: true, click: null, wheel: 1 }, 'wheel down');
assert.deepEqual(interpretMouseInput(press(64), hitTest), { handled: true, click: null, wheel: -1 }, 'wheel up');
assert.deepEqual(
  interpretMouseInput(press(65) + press(65) + press(65), hitTest),
  { handled: true, click: null, wheel: 1 },
  'a scaled notch counts once'
);
assert.deepEqual(interpretMouseInput(press(32), hitTest), { handled: true, click: null, wheel: 0 }, 'drag motion is ignored');
assert.deepEqual(
  interpretMouseInput(press(0, 21, 1) + release(0, 21, 1), hitTest),
  { handled: true, click: 'view', wheel: 0 },
  'press and release in one read is one click'
);

// The focused tool-detail control can also walk its cycle backwards.
assert.equal(cycleToolDetailsMode(Date.now(), 1), 'full');
assert.equal(cycleToolDetailsMode(Date.now(), -1), 'targets');
assert.equal(cycleToolDetailsMode(Date.now(), -1), 'off');
assert.equal(cycleToolDetailsMode(Date.now(), 1), 'targets');

assert.equal(interpretMouseInput(press(0, 10, 1), hitTest).click, null, 'clicking text does not toggle');
assert.equal(interpretMouseInput(press(0, 20, 1), hitTest).click, 'view', 'only the displayed button toggles');
assert.equal(interpretMouseInput(press(0, 28, 1), hitTest).click, 'help');
for (let split = 1; split < press(0, 20, 1).length; split++) {
  const parse = createMouseInputParser(hitTest);
  const event = press(0, 20, 1);
  const first = parse(event.slice(0, split));
  assert.equal(first.mouse.click, null);
  assert.equal(first.keys, '', 'partial mouse bytes never become keyboard input');
  const second = parse(event.slice(split));
  assert.equal(second.mouse.click, 'view', `mouse split at byte ${split}`);
  assert.equal(second.keys, '');
}
assert.equal(createMouseInputParser(hitTest)('t').keys, 't');
console.log('test-mouse-input: PASS');
