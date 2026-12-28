import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parsePanes, routeForFrame } from '../../dist/statusline/panes.js';
import { AsyncSnapshotCache } from '../../dist/utils/async-snapshot-cache.js';
import { Popup } from '../../dist/statusline/details.js';
import { registration } from '../../dist/statusline/registration.js';
import { statuslineFixture, statuslinePane as row } from '../fixtures/statusline.mjs';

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
const [pane] = parsePanes(row('%1'));
assert.equal(pane.problem, undefined);
assert.equal(pane.width, 117);
assert.equal(pane.keys, 'HS');
assert.equal(parsePanes(row('%1', {}, { keys: '-' }))[0].keys, '-');
assert.equal(parsePanes(row('%1', {}, { prefix: 'C-a' }))[0].keys, '-');
assert.equal(parsePanes(row('%1', {}, { provider: 'embedded' }))[0].embedded, true);
assert.equal(parsePanes(row('%1', {}, { provider: 'external' }))[0].embedded, true);
assert.equal(parsePanes(row('%1', {}, { layout: '' }))[0].problem, undefined, 'pre-existing companion remains readable');
const legacy = { layout: '', provider: '' };
const [oldEmbedded] = parsePanes(row('%1', { source: 'in-process-connection', daemonProcessUuid: 'pid:200:abc' }, legacy));
assert.equal(oldEmbedded.problem, undefined);
assert.equal(oldEmbedded.embedded, true, 'a split --no-daemon thread is outside the shared provider');
assert.equal(parsePanes(row('%1', { source: 'daemon-connection' }, legacy))[0].embedded, false);
assert(parsePanes(row('%1', { source: 'in-process-connection', reliability: 'pending' }, legacy))[0].problem);
for (const change of [{ split: '%5' }, { mainPid: 122 }, { supervisor: '' }, { supervisor: '98' },
  { layout: '', split: '%1' }, { layout: '', split: '' }, { layout: 'unknown' }]) {
  assert.equal(parsePanes(row('%1', {}, change))[0].problem, 'wrong publisher pane');
}
assert(pane.hideTitles);
assert.deepEqual(pane.style, { ascii: true, color: false });
const lightStyle = { ascii: false, color: true, chinese: true, light: true, highContrast: true };
assert.deepEqual(parsePanes(row('%1', {}, { terminalStyle: { ...lightStyle, debug: 42 } }))[0].style, lightStyle);
assert.deepEqual(parsePanes(row('%1', {}, { terminalStyle: { ...pane.style, light: 'false', chinese: '0' } }))[0].style, pane.style);
for (const key of ['COLORFGBG', 'CODEX_HUD_THEME', 'CODEX_HUD_HIGH_CONTRAST']) {
  assert(registration(process.execPath, true).env_vars.includes(key));
  assert(!registration(process.execPath, true, '/socket').env_vars.includes(key));
}
assert(!registration(process.execPath, true, '/socket').env_vars.includes('NO_COLOR'));
assert(registration(process.execPath, true).env_vars.includes('NO_COLOR'));
assert(parsePanes(row('%1', {}, { owner: 333 }))[0].problem);
assert(parsePanes(row('%1', { lastCheckAt: 10 }))[0].problem);
assert(parsePanes(row('%1', { reliability: 'pending' }))[0].problem);
assert(parsePanes([row('%1'), row('%2')].join('\n')).every(p => p.problem === 'ambiguous thread'));
for (const other of [{ provider: 'embedded' }, { provider: 'external' }, { dead: true }, { retired: '1' },
  { owner: 333 }]) {
  const [shared, excluded] = parsePanes([row('%1'), row('%2', {}, other)].join('\n'));
  assert.equal(shared.problem, undefined, JSON.stringify(other));
  assert(!excluded || excluded.embedded || (excluded.problem && excluded.problem !== 'ambiguous thread'));
}
assert(parsePanes([row('%1'), row('%2'), row('%3')].join('\n')).every(p => p.problem === 'ambiguous thread'));
assert.equal(parsePanes(row('%1', {}, { terminalStyle: { ...lightStyle, nerd: true } }))[0].style.nerd, true);
assert(registration(process.execPath, true).env_vars.includes('CODEX_HUD_ICONS'));
assert(!registration(process.execPath, true, '/socket').env_vars.includes('CODEX_HUD_ICONS'));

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
console.log('test-statusline-routing: PASS');
