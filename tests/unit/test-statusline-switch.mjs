import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parsePanes, routeForFrame } from '../../dist/statusline/panes.js';
import { AsyncSnapshotCache } from '../../dist/utils/async-snapshot-cache.js';
import { getCodexDataNamespace } from '../../dist/utils/codex-path.js';
import { commandVisible, composer, picker, promptProblem, setup } from '../../dist/statusline/screen.js';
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
assert.equal(composer(footer(['  GPT-6.3 Astra default · /work/a/', '  long-checkout/directory'])), 'classic');
assert.equal(composer(footer(['  unrelated', '  second line'])), undefined);
assert.equal(composer(footer(['  Some footer', '  CTX not a measurement'])), undefined);
assert.equal(composer(footer(['  GPT-6.3 Astra persistent | Ready', '  CTX —  Workspace'])), 'native');
assert.equal(composer(footer(['  GPT-6.3 Astra persistent | Ready', '  CTX 已用 ▮▮▮▮ 28%'])), 'native');
assert.equal(composer({ ...screen, lines: [...screen.lines.slice(0, -1), '  New activity · enter copy & follow · esc clear'] }), undefined);
assert(!commandVisible(screen));
const selecting = { ...screen, cursor: false, lines: [...screen.lines.slice(0, -1),
  '  New activity · ⌃c copy · enter copy & follow · esc clear          Persistent (1h)'] };
assert.equal(composer(selecting), undefined);
assert.match(promptProblem(selecting).message, /Esc to clear/);
assert.match(promptProblem(selecting).chinese, /取消选择/);
assert.match(promptProblem({ ...selecting, lines: ['enter copy+↓ · esc'] }).message, /Esc to clear/);
const draft = { ...screen, lines: screen.lines.map(s => s === prompt ? '› my private draft' : s) };
assert.equal(composer(draft), undefined);
assert.match(promptProblem(draft).message, /Draft preserved/);
assert.doesNotMatch(promptProblem(draft).message, /private/);
assert.doesNotMatch(promptProblem({ ...selecting, lines: [...selecting.lines, 'menu'] }).message, /Esc/);
const command = { cursor: true, x: 13, y: 2,
  lines: ['› /statusline  configure which items appear in the status line', '─', '› /statusline'] };
assert(commandVisible(command));
assert(commandVisible({ ...command, y: 4, lines: ['› /statusline  configure which items',
  '               appear in the status', '               line', '─', '› /statusline'] }));
assert(!commandVisible({ ...command, y: 3, lines: ['› /statusline  configure which',
  '  › something else', '─', '› /statusline'] }));
assert(!commandVisible({ ...command, x: 14 }));
assert(!commandVisible({ ...command, lines: ['history', '─', '› /statusline'] }));
const menu = lines => ({ cursor: false, lines: [...lines, '', '  enter select · esc back'] });
assert(setup(menu(['› Choose a status line provider'])));
assert(!setup(menu(['› Create a custom status line'])));
assert(!setup(menu(['› Choose a status line provider', '› Something else'])));
const choose = ['  Select a status line provider', '', '› 1. Default status line (current)'];
assert.equal(picker(menu(choose)).native, -1, 'discovery is still pending');
assert.equal(picker(menu([...choose, '  2. Codex HUD'])).native, -1, 'unqualified provider');
assert.deepEqual(picker(menu(['  Select a status line', '  provider', '› 1. Codex HUD (current)',
  '  2. Default status line'])), { native: -1, classic: 1, selected: 0 }, 'allow a verified return on a 32-column split');
for (const notice of [['  Discovering MCP status line providers…'], ['  Discovering MCP status line', '  providers…']]) {
  assert.deepEqual(picker(menu(['  Select a status line provider', ...notice,
    '  1. statusline (current)', '› 2. Default status line'])), { native: -1, classic: -1, selected: 1 },
    'do not send Enter on the temporary Default row while discovery can move the selection');
  assert.deepEqual(picker(menu(['  Select a status line', '  provider', ...notice,
    '› 1. Codex HUD (current)  codex-hud / statusline', '  2. Default status line'])),
    { native: -1, classic: -1, selected: 0 }, 'neither target is stable during discovery');
}
assert.deepEqual(picker(menu(['  Discovering MCP status line providers…', '  Select a status line provider',
  '  1. statusline (current)', '› 2. Default status line'])), { native: -1, classic: 1, selected: 1 },
  'a discovery message in scrollback does not block the current menu');
assert.equal(picker(menu([...choose, '  2. Codex HUD     impostor / statusline'])).native, -1);
assert.equal(picker(menu([...choose, '› 2. Codex HUD   codex-hud / statusline'])), undefined);
assert.equal(picker(menu([...choose, '  2. Codex HUD   codex-hud / statusline',
  '  3. Codex HUD   codex-hud / statusline'])), undefined);
assert.deepEqual(picker(menu([...choose, '  2. Codex HUD   codex-hud / statusline'])), { classic: 0, native: 1, selected: 0 });
assert.deepEqual(picker(menu(['  Select a status line provider', '› 1. Codex HUD (current)  codex-hud / statusline',
  '  2. Default status line'])), { classic: 1, native: 0, selected: 0 });

const { state, data } = statuslineFixture();
const route = { thread: state.thread.id, width: 44, tui: 123, hideTitles: true };
let finish;
const routes = new AsyncSnapshotCache([], () => new Promise(resolve => { finish = resolve; }), { ttlMs: 750 });
const firstFrame = routeForFrame(routes, route.thread);
finish([route]);
assert.equal(await firstFrame, route, 'use a fast resize on this redraw');
assert.equal(await routeForFrame(routes, 'another-thread'), undefined);
routes.reset([]);
const blocked = routeForFrame(routes, route.thread);
const inFlight = routes.refresh();
assert.equal(await blocked, undefined, 'a stalled tmux read cannot hold the footer open');
// Subsequent requests are served without another timer, even on a slow host.
const queued = Promise.all(Array.from({ length: 12 }, (_, i) => routeForFrame(routes, 'thread-' + i)));
const nextTick = new Promise(resolve => setImmediate(() => resolve('stalled')));
assert.deepEqual(await Promise.race([queued, nextTick]), Array(12).fill(undefined));
finish([{ ...route, width: 35 }]);
await inFlight;
assert.equal((await routeForFrame(routes, route.thread)).width, 35, 'late width appears on the next redraw');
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
