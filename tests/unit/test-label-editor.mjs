import assert from 'node:assert/strict';
import { LineEditor } from '../../dist/ui/line-editor.js';
import { createTerminalReader } from '../../dist/ui/terminal-input.js';
import { renderLabelEditor } from '../../dist/render/label-editor.js';
import { stripAnsi, visualLength } from '../../dist/render/colors.js';
import { normalizePreferences } from '../../dist/ui/state.js';
import { createHudInput } from '../../dist/ui/input.js';

const editor = new LineEditor('old');
editor.input('\x15');
editor.input('任务 👨‍👩‍👧‍👦');
editor.input('\x7f');
assert.equal(editor.value, '任务 ', 'backspace removes one whole grapheme');
const paste = createTerminalReader(keys => editor.input(keys), text => editor.paste(text));
paste.write('\x1b[20');
paste.write('0~jkt\n\x1b[31m新名称\x1b[0m\x1b[20');
assert.equal(editor.value, '任务 ', 'partial paste is not a command');
paste.write('1~');
assert.equal(editor.value, '任务 jkt 新名称');
assert.equal(editor.input('\r'), 'save');
const words = new LineEditor('release');
words.paste('  notes\x1b[31m\x1b[0m ');
assert.equal(words.value, 'release  notes ');
assert.equal(stripAnsi(renderLabelEditor(words.value, 40)[1]), 'Label: release  notes |');
words.input('today');
assert.equal(normalizePreferences({ label: words.value }).label, 'release notes today');
words.paste('\u009b\x03\u202e');
assert.doesNotMatch(words.value, /[\x00-\x1f\x7f-\x9f\u202e]/);
const cancelled = new LineEditor('kept');
assert.equal(cancelled.input('\x1b'), 'cancel');
const family = '👨‍👩‍👧‍👦'.repeat(80);
assert.equal(normalizePreferences({ label: new LineEditor(family).value }).label, family);
assert.equal(normalizePreferences({ label: family + 'extra' }).label, family);
const bounded = new LineEditor('');
bounded.input('😀'.repeat(100));
assert.equal(Array.from(bounded.value).length, 80);
assert(bounded.limited);
assert.match(stripAnsi(renderLabelEditor(bounded.value, 28, 2, bounded.cursor, bounded.limited)[1]), /Limit!/);
const full = '项'.repeat(77) + '-QA';
const middle = new LineEditor(full);
middle.input('\x01');
middle.paste('新');
assert.equal(middle.value, full);
assert.equal(middle.cursor, 0);
assert(middle.limited);
middle.input('\x1b[3~');
assert(!middle.limited);
middle.paste('👩‍💻ABC');
assert.equal(middle.value, '👩‍💻' + full.slice(1));
assert.equal(middle.cursor, 1);
const combined = new LineEditor('e' + full.slice(1));
combined.input('\x01');
combined.input('\x1b[C');
combined.input('\u0301');
assert.equal(combined.value, 'e\u0301' + full.slice(1), 'a combining mark does not consume a new character');
assert.equal(combined.cursor, 1);
const bytes = new LineEditor('e' + '\u0301'.repeat(2046) + '-QA');
bytes.input('\x01');
bytes.paste('A');
assert(bytes.limited);
assert.equal(Buffer.byteLength(bytes.value), 4096);
assert(bytes.value.endsWith('-QA'));
for (const width of [16, 28, 80]) assert.ok(renderLabelEditor(bounded.value, width).every(line => visualLength(line) <= width));
for (const prefix of ['\x1b[I', '\x1b[A', '\x1b[1;5D']) {
  const packet = 'r标签' + prefix + '\x14\r';
  for (let split = 1; split <= packet.length; split++) {
    let draft;
    const actions = [];
    const reader = createHudInput({
      editor: () => draft,
      key(key) {
        if (key === 'r') draft = new LineEditor('');
        else { draft = undefined; actions.push(key); }
      },
      edited(action) { if (action) actions.push(action); },
    });
    reader.write(packet.slice(0, split));
    reader.write(packet.slice(split));
    reader.flush();
    assert.deepEqual(actions, ['\x14'], 'focus and cursor CSI before a view switch cannot submit the draft or activate a row');
    reader.write('\r');
    assert.deepEqual(actions, ['\x14', '\r'], 'a later intentional Enter still works');
  }
}
for (const packet of ['rq', 'Rj', 'rRjq', 'rrrq', 'r/查找']) {
  for (let split = 0; split <= packet.length; split++) {
    const events = [];
    let draft;
    const reader = createHudInput({
      editor: () => draft,
      key(key) {
        if (key === '/') draft = new LineEditor('');
        else events.push(key);
      },
      edited() {},
    });
    reader.write(packet.slice(0, split));
    reader.write(packet.slice(split));
    reader.flush();
    assert.equal(events.join(''), packet.split('/')[0]);
    assert.equal(draft?.value, packet.split('/')[1]);
  }
}
function play(chunks) {
  const events = [];
  let draft;
  const reader = createHudInput({
    editor: () => draft,
    key(key) {
      if (key === 'r' || key === '/') draft = new LineEditor('');
      else { events.push(key); draft = undefined; }
    },
    edited(action) {
      if (action) { events.push([action, draft.value]); draft = undefined; }
    },
    mouse() { assert.fail('unexpected mouse event'); },
  });
  for (const chunk of chunks) {
    if (chunk === null) reader.flush();
    else reader.write(chunk);
  }
  reader.flush();
  return events;
}
for (const [packet, expected] of [
  ['\x1b[5~\x1b[6~', ['\x1b[5~', '\x1b[6~']],
  ['\x1bOA\x1bOB', ['\x1b[A', '\x1b[B']],
  ['\x14\r', ['\x14']],
  ['\x14j\r', ['\x14', 'j', '\r']],
  ['rabc\x1b[3\x03', [['shutdown', 'abc']]],
  ['rabc\x1b[3\x14\r', ['\x14']],
  ['rabc\x1b[3\x1b', [['cancel', 'abc']]],
  ['rabc\x1b[3\x1b[D!\r', [['save', 'ab!c']]],
  ['rabc\x1b[3' + '0'.repeat(200) + 'D!\r', [['save', 'abc!']]],
  ['rabc\x1b[3' + '0'.repeat(200) + '\x03', [['shutdown', 'abc']]],
  ['r\x1b[200~j\nk\x1b[201~\r\n', [['save', 'j k']]],
  ['r\x1b[200~j\nk\x03', [['shutdown', '']]],
  ['/输入\r\n', [['save', '输入']]],
  ['/Target\r\r', [['save', 'Target'], '\r']],
  ['/demo\rj\r', [['save', 'demo'], 'j', '\r']],
  ['uj\r', ['u', 'j', '\r']],
  ['zZ', ['z', 'Z']],
  ['\x1b]8;;ignored\x07\x1b[1;7R\x1b[<65;2;0mk', ['k']],
  ['bBVv', ['b', 'B', 'V', 'v']],
]) {
  for (let i = 0; i <= packet.length; i++) {
    assert.deepEqual(play([packet.slice(0, i), packet.slice(i)]), expected, 'split at ' + i);
  }
  assert.deepEqual(play([...packet]), expected, 'one character at a time');
}
assert.deepEqual(play(['r测试\r', null, '\n']), [['save', '测试']], 'CRLF across timeout commits once');
assert.deepEqual(play(['r测试\x1b[3', null, 'ok\r']), [['save', '测试ok']], 'timeout expires an incomplete CSI');
assert.deepEqual(play(['r\x1b[3', null, '\x1b']), [['cancel', '']], 'Esc still cancels the editor');
assert.deepEqual(play(['\x1b[<0;2;', null, 'k']), ['k'], 'a partial mouse report cannot lock commands');
assert.deepEqual(play(['\x1b[200~rtest\n\x1b[201~j']), ['j'], 'paste outside an editor is inert');
const chunks = [];
const boundedReader = createTerminalReader(text => chunks.push(text), text => chunks.push(text));
boundedReader.write('a'.repeat(4095) + '😀'.repeat(5000) + '\x1b[200~' + 'b'.repeat(20_000) + '\x1b[201~');
assert.ok(chunks.every(chunk => chunk.length <= 4096));
assert.equal(chunks.pop(), 'b'.repeat(4096), 'oversized paste is truncated as a single event');
assert.equal(chunks.join(''), 'a'.repeat(4095) + '😀'.repeat(5000));
console.log('test-label-editor: PASS');
