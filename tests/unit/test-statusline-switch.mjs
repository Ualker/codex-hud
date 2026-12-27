import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parsePanes } from '../../dist/statusline/panes.js';
import { getCodexDataNamespace } from '../../dist/utils/codex-path.js';
import { commandVisible, composer, picker, setup } from '../../dist/statusline/screen.js';
import { Popup } from '../../dist/statusline/details.js';
import { registration } from '../../dist/statusline/registration.js';
import { statuslineFixture } from '../fixtures/statusline.mjs';

const prompt = '› Ask Codex to do anything';
const screen = { cursor: true, x: 2, y: 2, lines: ['history', '───', prompt, '───', '  Ready · Fast', '  ← for agents · ? for shortcuts'] };
assert.equal(composer(screen), 'classic');
for (const change of [{ cursor: false }, { x: 3 }, { y: 1 }, { lines: screen.lines.map(s => s === prompt ? '› unsent draft' : s) },
  { lines: [...screen.lines, '  1. Allow once', '  enter confirm'] }]) {
  assert.equal(composer({ ...screen, ...change }), undefined, 'no input in drafts, history, or overlays');
}
const native = ['  ✦ GPT  ✓ Ready', '  CTX 42%'];
const footer = lines => ({ ...screen, lines: [...screen.lines.slice(0, 4), ...lines, screen.lines.at(-1)] });
assert.equal(composer(footer(native)), 'native');
assert.equal(composer(footer([...native, '  Turn 2s'])), 'native');
assert.equal(composer(footer(native.slice(0, 1))), 'failed');
assert.equal(composer(footer(['  Status line unavailable · /statusline'])), 'failed');
assert(!commandVisible(screen));
const command = { cursor: true, x: 13, y: 2,
  lines: ['› /statusline  configure which items appear in the status line', '─', '› /statusline'] };
assert(commandVisible(command));
assert(!commandVisible({ ...command, x: 14 }));
assert(!commandVisible({ ...command, lines: ['history', '─', '› /statusline'] }));
const menu = lines => ({ cursor: false, lines: [...lines, '', '  enter select · esc back'] });
assert(setup(menu(['› Choose a status line provider'])));
assert(!setup(menu(['› Create a custom status line'])));
const choose = ['  Select a status line provider', '', '› 1. Default status line (current)'];
assert.equal(picker(menu(choose)).native, -1, 'discovery is still pending');
assert.equal(picker(menu([...choose, '  2. Codex HUD'])).native, -1, 'unqualified provider');
assert.equal(picker(menu([...choose, '  2. Codex HUD     impostor / statusline'])).native, -1);
assert.deepEqual(picker(menu([...choose, '  2. Codex HUD   codex-hud / statusline'])), { classic: 0, native: 1, selected: 0 });
assert.deepEqual(picker(menu(['  Select a status line provider', '› 1. Codex HUD (current)  codex-hud / statusline',
  '  2. Default status line'])), { classic: 1, native: 0, selected: 0 });

const { state, data } = statuslineFixture();
const namespace = getCodexDataNamespace();
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64');
function row(pane, overrides = {}, owner = 100, terminalStyle = { ascii: true, color: false }) {
  const sessionId = state.thread.id;
  const bound = { ownerPid: owner, sessionId, tmuxSession: 'lab', namespace };
  const d = { namespace, pid: 100, updatedAt: new Date().toISOString(), mainPane: pane,
    terminalStyle, binding: { sessionId, paneId: pane,
    tuiPid: 200, tuiStartedAt: 1000, daemonProcessUuid: 'pid:123:abc', reliability: 'verified', lastCheckAt: Date.now(), ...overrides } };
  return ['lab', '$1', pane, pane, '%3', process.cwd(), namespace, '120', '/dev/pts/2', '117', '2', '0', '0', '1', '0',
    '', encode(bound), encode(d), '1'].join('\t');
}
const [pane] = parsePanes(row('%1'));
assert.equal(pane.problem, undefined);
assert.equal(pane.width, 117);
assert(pane.hideTitles);
assert.deepEqual(pane.style, { ascii: true, color: false });
const lightStyle = { ascii: false, color: true, chinese: true, light: true, highContrast: true };
assert.deepEqual(parsePanes(row('%1', {}, 100, { ...lightStyle, debug: 42 }))[0].style, lightStyle);
assert.deepEqual(parsePanes(row('%1', {}, 100, { ...pane.style, light: 'false', chinese: '0' }))[0].style, pane.style);
for (const key of ['COLORFGBG', 'CODEX_HUD_THEME', 'CODEX_HUD_HIGH_CONTRAST']) {
  assert(registration(process.execPath, true).env_vars.includes(key));
  assert(!registration(process.execPath, true, '/socket').env_vars.includes(key));
}
assert(!registration(process.execPath, true, '/socket').env_vars.includes('NO_COLOR'));
assert(registration(process.execPath, true).env_vars.includes('NO_COLOR'));
assert(parsePanes(row('%1', {}, 333))[0].problem);
assert(parsePanes(row('%1', { lastCheckAt: 10 }))[0].problem);
assert(parsePanes(row('%1', { reliability: 'pending' }))[0].problem);
assert(parsePanes([row('%1'), row('%2')].join('\n')).every(p => p.problem === 'ambiguous thread'));

const dir = mkdtempSync(join(tmpdir(), 'hud-split-'));
try {
  const a = new Popup(dir, 111), b = new Popup(dir, 222);
  a.publish(state, data);
  const other = structuredClone(state);
  other.thread.id = '11111111-2222-3333-4444-555555555555';
  b.publish(other, data);
  assert.equal(readdirSync(dir).length, 2, 'one daemon can serve two clients');
  a.close();
  assert.deepEqual(readdirSync(dir), [other.thread.id + '.222.json']);
  b.close();
} finally { rmSync(dir, { recursive: true }); }
console.log('test-statusline-switch: PASS');
