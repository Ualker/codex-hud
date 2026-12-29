import assert from 'node:assert/strict';
import { classifyFooter, transitionVisible } from '../../dist/statusline/health.js';
import { renderStatusline, renderUnrouted } from '../../dist/statusline/render.js';
import { statuslineFixture } from '../fixtures/statusline.mjs';
const prompt = '› Ask Codex to do anything';
const screen = { cursor: true, x: 2, y: 2, lines: ['history', '───', prompt, '───', '  Ready · Fast', '  ← for agents · ? for shortcuts'] };
assert.equal(classifyFooter(screen), 'classic');
for (const change of [{ cursor: false }, { x: 3 }, { y: 1 }, { lines: screen.lines.map(s => s === prompt ? '› unsent draft' : s) },
  { lines: [...screen.lines, '  1. Allow once', '  enter confirm'] }]) {
  assert.equal(classifyFooter({ ...screen, ...change }), 'unknown', 'no positive classification from drafts, history or overlays');
}
const native = ['  ✦ GPT  ✓ Ready', '  CTX 42%'];
const footer = lines => ({ ...screen, lines: [...screen.lines.slice(0, 4), ...lines, screen.lines.at(-1)] });
assert.equal(classifyFooter(footer(native)), 'native');
assert.equal(classifyFooter(footer([...native, '  Turn 2s'])), 'native');
assert.equal(classifyFooter(footer(native.slice(0, 1))), 'failed');
assert.equal(classifyFooter(footer(['  Status line unavailable · /statusline'])), 'failed');
assert.equal(classifyFooter(footer(['  GPT-6.3 Astra default · /work/a/', '  long-checkout/directory'])), 'classic');
assert.equal(classifyFooter(footer(['  unrelated', '  second line'])), 'unknown');
assert.equal(classifyFooter(footer(['  Some footer', '  CTX not a measurement'])), 'unknown');
assert.equal(classifyFooter(footer(['  Some footer', '  CTX 123%'])), 'unknown');
const fixture = statuslineFixture();
assert.equal(transitionVisible(['  CTX 32% BindingName']), false);
for (const suffix of ['', '…', '...']) {
  const view = footer(['  Initializing status line' + suffix]);
  assert.equal(transitionVisible(view.lines), true);
  assert.equal(classifyFooter(view), 'unknown');
}
assert.equal(transitionVisible(['› Initializing status line…', 'shortcuts']), false);
assert.equal(transitionVisible(['Initializing status line…', 'history', 'prompt', 'shortcuts']), false);
// The real 0.180 TUI folds the banner before it sends a provider request.
for (const rows of [
  ['  Initializing status', '  line…'], ['  Initializing', '  status line…'],
  ['  Initializing', '  status', '  line...'], ['  Initializing status…'],
  ['  CTX 38% 5h 64%', '  7d 42% Binding'], ['  CTX - Bind…'],
]) {
  assert.equal(transitionVisible([...rows, '  ← for agents']), true, rows.join('/'));
}
assert.equal(transitionVisible(['  Initializing', '› status line…', '  ← for agents']), false);
assert.equal(transitionVisible(['  C38% BindingName', '  ← for agents']), false);
assert.equal(transitionVisible(['  CTX 38% used', '  Binding changes', '  ← for agents']), false);
const full = statuslineFixture();
full.state.thread.usage.context.used_percentage = 100;
full.state.account.rate_limits[0].primary_limit.used_percent = 0;
full.state.account.rate_limits[0].secondary_limit.used_percent = 0;
for (const bindingStatus of ['ambiguous', 'failed', 'scanning', 'unavailable']) {
  for (const chinese of [false, true]) {
    const compact = renderStatusline(full.state, { ...full.data, bindingStatus }, 32,
      { ascii: true, color: false, chinese }, 15).map(line => line.map(c => c.value).join(''));
    assert.equal(classifyFooter(footer(compact)), 'native', compact.join(' / '));
  }
}
assert.equal(classifyFooter(footer(['C38% unrelated'])), 'classic');
const sideRow = renderUnrouted(fixture.state, fixture.data.now, 'side')[0].map(c => c.value).join('');
assert.match(sideRow, /CTX 38%.*5h 64%.*7d 42%.*Side.*GPT/);
assert.doesNotMatch(sideRow, /Binding|--doctor/);
assert.equal(transitionVisible([sideRow, 'shortcuts']), false);
for (const expired of [false, true]) {
  const row = renderUnrouted(fixture.state, fixture.data.now, expired ? 'expired' : 'binding')[0].map(c => c.value).join('');
  assert.match(row.slice(0, 32), /CTX 38%.*5h 64%.*7d 42%.*Binding/);
  assert.match(row, expired ? /codex-hud --doctor/ : /GPT/);
  assert.doesNotMatch(row, /Unlinked|[^ -~]/);
  assert.equal(classifyFooter(footer([row])), 'native');
  assert.equal(transitionVisible([row, 'shortcuts']), true);
  assert.equal(transitionVisible([row, '', '', '']), false);
}
for (const columns of [48, 72, 100, 135]) {
  for (const icons of [{ ascii: true }, { ascii: false }, { ascii: false, nerd: true }]) {
    for (const chinese of [false, true]) {
      const rows = renderStatusline(fixture.state, fixture.data, columns, { color: true, ...icons, chinese })
        .map(line => '  ' + line.map(cell => cell.value).join(''));
      assert.equal(classifyFooter(footer(rows)), 'native', rows.join('\n'));
      const small = renderStatusline(fixture.state, fixture.data, columns, { color: true, ...icons, chinese }, 13)
        .map(line => '  ' + line.map(cell => cell.value).join(''));
      assert.equal(small.length, 1);
      assert.equal(classifyFooter(footer(small)), 'native', small[0]);
    }
  }
}
assert.equal(classifyFooter(footer(['  GPT-6.3 Astra persistent | Ready', '  CTX —  Workspace'])), 'native');
assert.equal(classifyFooter(footer(['  CTX —  GPT-6.3 Astra persistent | Ready'])), 'native');
assert.equal(classifyFooter(footer(['  ✦ GPT-6.3 Astra persistent | Ready …'])), 'failed');
assert.notEqual(classifyFooter(footer(['  CTX 101%'])), 'native');
assert.notEqual(classifyFooter(footer(['  CTX not a measurement'])), 'native');
assert.equal(classifyFooter(footer(['  C38% 5h 64% 7d 42%'])), 'native');
assert.equal(classifyFooter(footer(['  7d 0% C—'])), 'native');
assert.notEqual(classifyFooter(footer(['  C101%'])), 'native');
assert.notEqual(classifyFooter(footer(['  C30% and a note'])), 'native');
assert.equal(classifyFooter(footer(['  GPT-6.3 Astra persistent | Ready', '  CTX 已用 ▮▮▮▮ 28%'])), 'native');
assert.equal(classifyFooter({ ...screen, lines: [...screen.lines.slice(0, -1), '  New activity · enter copy & follow · esc clear'] }), 'unknown');
const selecting = { ...screen, cursor: false, lines: [...screen.lines.slice(0, -1),
  '  New activity · ⌃c copy · enter copy & follow · esc clear          Persistent (1h)'] };
assert.equal(classifyFooter(selecting), 'unknown');
const draft = { ...screen, lines: screen.lines.map(s => s === prompt ? '› my private draft' : s) };
assert.equal(classifyFooter(draft), 'unknown');

console.log('test-footer-classification: PASS');
