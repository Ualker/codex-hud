import assert from 'node:assert/strict';
import { stripAnsi, visualLength } from '../../dist/render/colors.js';
import { FooterPreview, paintCell } from '../../dist/render/preview.js';

const current = Object.freeze({ color: true, ascii: false, chinese: false, light: false });
const preview = new FooterPreview(current);
const settings = () => [process.env.CODEX_HUD_ICONS, process.env.CODEX_HUD_THEME, process.env.CODEX_HUD_ASCII];
const before = settings();
const frame = () => preview.render(110, 14);
const initial = frame();
const body = lines => lines.map(stripAnsi).join('\n');
assert.equal(paintCell({ value: 'Hi', color: '#102040', background: '#ffffff', bold: true }),
  '\x1b[0;1;38;2;16;32;64;48;2;255;255;255mHi');
assert.match(body(initial), /Preview .*110c.*not saved/);
assert.match(body(initial), /Working.*\nCTX .*38% used.*5h left.*7d left.*\n.*Agents 2/);
assert.match(body(initial), /Ready/);
assert.doesNotMatch(body(initial), /\p{Private_Use}/u);
assert.match(body(initial), /CODEX_HUD_ICONS=standard CODEX_HUD_THEME=blue-purple(?: |$)/);
assert.equal(visualLength(initial[1]), 110);
assert.match(initial[2], /48;2;13;17;23m/);
assert.ok(initial[2].endsWith('\x1b[0m'));

for (const key of ['q', '\x1b', '\r', 'r', 'v']) assert.equal(preview.input(key), false);
assert.deepEqual(frame(), initial);
assert.equal(preview.input('t'), true);
assert.match(frame()[2], /48;2;255;255;255m/);
assert.match(body(frame()), /CODEX_HUD_THEME=blue-purple-light/);
assert.equal(preview.input('i'), true);
assert.match(body(frame()), /\uf07b codex-hud.*\ue0a0 main/);
assert.match(body(frame()), /CODEX_HUD_ICONS=nerd/);
assert.equal(preview.input('c'), true);
const split = frame();
assert.equal(visualLength(split[1]), 44, '48 terminal columns minus the CLI margins');
assert.match(body(split), /split 48c/);
assert.match(body(split), /CTX .*38% used.*5h left.*7d left/);
assert.equal(preview.input('I'), true);
assert.doesNotMatch(body(frame()), /[^\x20-\x7e\n]/);
assert.match(body(frame()), /CODEX_HUD_ICONS=ascii/);
assert.deepEqual(new FooterPreview(current).render(110, 14), initial, 'new previews inherit the window, not a prior preview');
for (const key of ['I', 'C', 'T']) assert.ok(preview.input(key));
assert.deepEqual(frame(), initial);
assert.deepEqual(settings(), before);

// A suggested setting must work even if the shell forces the older ASCII flag.
try {
  process.env.CODEX_HUD_ASCII = '1';
  const forced = new FooterPreview({ ...current, ascii: true });
  assert.match(body(forced.render(110, 14)), /CODEX_HUD_ICONS=ascii/);
  forced.input('i');
  assert.match(body(forced.render(110, 14)), /CODEX_HUD_ICONS=standard .*CODEX_HUD_ASCII=0/);
  assert.equal(process.env.CODEX_HUD_ASCII, '1');
} finally {
  if (before[2] === undefined) delete process.env.CODEX_HUD_ASCII;
  else process.env.CODEX_HUD_ASCII = before[2];
}

const chinese = new FooterPreview({ ...current, chinese: true, nerd: true });
assert.match(body(chinese.render(114, 14)), /底栏预览 .*nerd.*仅示例/);
assert.match(body(chinese.render(114, 14)), /CTX 已用 .*38%.*5h 剩余.*7d 剩余/);
const plain = new FooterPreview({ ...current, color: false, nerd: true });
const noColor = plain.render(114, 14).join('\n');
assert.match(noColor, /Color disabled/);
assert.doesNotMatch(noColor, /[^\x20-\x7e\n]/);
const editable = new FooterPreview(current, true);
assert.match(body(editable.render(120, 14)), /Enter applies to this window/);
for (const key of ['g', 'h', 'i', 't']) assert.ok(editable.input(key));
assert.deepEqual(editable.choice, { mode: 'nerd', theme: 'blue-purple-light', height: 'stable', highContrast: false });
assert.match(body(editable.render(110, 14)), /Glyphs.*\n.* codex-hud.* main.* .*\n.*✓ Ready/);
assert.ok(editable.input('i'));
assert.doesNotMatch(body(editable.render(110, 14)), /[^\x20-\x7e\n]/);
assert.match(body(editable.render(110, 14)), /#####-----.*~ 2h/);
assert.deepEqual(settings(), before);
const examples = new FooterPreview(current, true, { width: 114, height: 40 });
const defaults = examples.choice;
const sample = () => body(examples.render(110, 14));
assert.match(sample(), /\[s\] Agents.*\n.*Working.*\nCTX .*5h .*7d .*[\s\S]*Agents 2/);
for (const [expected, absent] of [
  [/7d only.*\n.*Working.*\nCTX .*7d .*Full access/, /5h /],
  [/No quota.*\n.*Working.*\nCTX .*38%/, /5h |7d /],
  [/Exhausted.*\n.*Working.*\nCTX .*7d .* 0%/, /7d .* 18%/],
  [/Binding.*\nCTX .*5h .*7d .*Binding/, /Agents 2|Full access/],
  [/Log error.*\n.*Ready.*\nCTX .*Log error/, /Agents 2/],
  [/Unlinked.*\n.*Ready.*\nCTX .*Unlinked/, /Agents 2/],
  [/Syncing.*\n.*Ready.*\nCTX .*Syncing/, /Agents 2/],
]) {
  assert.ok(examples.input('s'));
  assert.match(sample(), expected);
  assert.doesNotMatch(sample(), absent);
  assert.deepEqual(examples.choice, defaults, 'sample selection is never a saved setting');
}
assert.ok(examples.input('S'));
assert.match(sample(), /Agents 2/);
assert.equal(examples.input('u'), false);
assert.ok(examples.input('g'));
assert.ok(examples.input('i'));
assert.match(sample(), /Project.*.*\nState.*\nCTX.*\nAgents.*\nKeys.*⌃B.*⇧H.*⇧S.*\n.*u standard/);
assert.ok(examples.input('u'));
assert.equal(examples.choice.mode, 'standard');
assert.doesNotMatch(sample(), /\p{Private_Use}/u);
assert.match(sample(), /▮{5}▯{5}.*50%/);
assert.ok(examples.input('s'));
assert.match(sample(), /7d only/);
assert.ok(chinese.input('s'));
assert.match(body(chinese.render(114, 14)), /仅周额度.*\n.*工作中.*\nCTX .*7d 剩余/);
assert.doesNotMatch(body(chinese.render(114, 14)), /5h /);
const actual = new FooterPreview(current, true, { width: 114, height: 14 });
assert.match(body(actual.render(108, 12)), /pane 114x14 clipped/);
assert.match(stripAnsi(actual.render(108, 12)[1]), /^CTX .*38%.*5h.*7d/);
actual.pane.height = 15;
assert.match(body(actual.render(110, 14)), /Working.*\nCTX/);
assert.doesNotMatch(body(actual.render(110, 14)), /Agents 2/);
actual.pane.height = 21;
assert.match(body(actual.render(110, 14)), /Agents 2/);
assert.ok(actual.input('g'));
const swatch = actual.render(110, 14)[3];
assert.match(swatch, /38;2;100;228;224.*▮{5}.*38;2;88;103;128.*▯{5}/);
assert.ok(actual.input('b'));
assert.match(body(actual.render(110, 14)), /▮{5}▯{5}.*50%/);
for (const view of [preview, chinese, plain, editable, actual]) {
  for (const columns of [1, 8, 16, 24, 32, 47, 48, 60, 80, 114, 139]) {
    for (const height of [1, 2, 4, 6, 8, 14]) {
      const lines = view.render(columns, height);
      assert.ok(lines.length > 0 && lines.length <= height);
      for (const line of lines) assert.ok(visualLength(line) <= columns, columns + ' cols: ' + line);
    }
  }
}
console.log('test-footer-preview: PASS');
