import assert from 'node:assert/strict';
import { createPasteReader, LineEditor } from '../../dist/ui/line-editor.js';
import { renderLabelEditor } from '../../dist/render/label-editor.js';
import { stripAnsi, visualLength } from '../../dist/render/colors.js';
import { normalizePreferences } from '../../dist/ui/state.js';
import { createHudInput } from '../../dist/ui/input.js';

const editor = new LineEditor('old');
editor.input('\x15');
editor.input('任务 👨‍👩‍👧‍👦');
editor.input('\x7f');
assert.equal(editor.value, '任务 ', 'backspace removes one whole grapheme');
const paste = createPasteReader(keys => editor.input(keys), text => editor.paste(text));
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
console.log('test-label-editor: PASS');
