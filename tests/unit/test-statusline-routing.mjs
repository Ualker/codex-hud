import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { FooterViews } from '../../dist/statusline/views.js';
import { parsePanes, routeForFrame, routeTtlMs, routesForPanes } from '../../dist/statusline/panes.js';
import { AsyncSnapshotCache } from '../../dist/utils/async-snapshot-cache.js';
import { Popup } from '../../dist/statusline/details.js';
import { registration } from '../../dist/statusline/registration.js';
import { statuslineFixture, statuslinePane as row } from '../fixtures/statusline.mjs';

const { state, data } = statuslineFixture();
const route = { thread: state.thread.id, width: 44, height: 40, tui: 123, hideTitles: true };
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
assert.equal(pane.height, 40);
for (const height of [0, -1, 1.5, 'invalid']) assert(parsePanes(row('%1', {}, { height }))[0].problem);
const [short] = routesForPanes(parsePanes(row('%1', {}, { height: 13 })));
assert.equal(short.height, 13);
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
const multi = (style, style2) => routesForPanes(parsePanes([
  row('%1', {}, { width: 118, height: 13, terminalStyle: style }),
  row('%2', {}, { width: 77, terminalStyle: style2 }),
  row('%3', {}, { width: 27, height: 7, provider: 'embedded' }),
  row('%4', {}, { width: 18, owner: 333 }),
].join('\n')));
const rich = { ...lightStyle, nerd: true, stableHeight: true };
const [common] = multi(rich, rich);
assert.equal(common.width, 77);
assert.equal(common.height, 13, 'the shortest verified viewport and the narrowest can be different panes');
assert.equal(common.ambiguous, true);
assert.deepEqual(multi({ ...lightStyle, metrics: ['ttft', 'speed'] }, {
  ...lightStyle, metrics: ['cache', 'speed'],
})[0].style.metrics, ['speed']);
assert.equal(parsePanes(row('%1', {}, { terminalStyle: { ...lightStyle, metrics: 'invalid' } }))[0].style.metrics, undefined);
assert.deepEqual(common.style, rich);
assert(common.hideTitles && !common.tui && !common.observer && common.keys === '-');
const [mixed] = multi(rich, pane.style);
assert(mixed.style.ascii && !mixed.style.nerd && !mixed.style.color && !mixed.style.chinese && !mixed.style.stableHeight);
const newer = { ...route, thread: 'new' };
let clock = Date.now(), calls = 0;
const initial = new AsyncSnapshotCache([], async () => ++calls === 1 ? [route] : [route, newer],
  { now: () => clock, ttlMs: 225 });
clock -= 350;
await initial.refresh();
clock += 350;
assert.equal(await routeForFrame(initial, route.thread, true), route);
assert.equal(calls, 1, 'a verified pane keeps its regular refresh interval');
assert.equal(await routeForFrame(initial, newer.thread, true), newer);
assert.equal(calls, 2, 'a new thread need not wait for the regular pane poll');
assert.equal(parsePanes(row('%1', {}, { terminalStyle: { ...lightStyle, nerd: true } }))[0].style.nerd, true);
assert(registration(process.execPath, true).env_vars.includes('CODEX_HUD_ICONS'));
assert(!registration(process.execPath, true, '/socket').env_vars.includes('CODEX_HUD_ICONS'));

// An active provider prepares at most one next inventory. An idle frame
// or an already closed provider must not start a periodic tmux poll.
{
  const now = Date.now;
  let reads = 0, time = now();
  const map = new AsyncSnapshotCache([], async () => {
    reads++;
    return [{ ...mixed, thread: state.thread.id }];
  }, { now: () => time, ttlMs: 225, staleAfterMs: 3500 });
  const views = new FooterViews({ routes: map, report: assert.fail, terminalSize: assert.fail });
  try {
    Date.now = () => time;
    await map.refresh();
    time += routeTtlMs - 50;
    await views.render({ ...state, thread: { ...state.thread, agent: { state: 'ready' } } });
    await delay(55);
    assert.equal(reads, 1, 'idle frame did no extra work');
    await views.render(state);
    await views.render(state);
    await delay(55);
    assert.equal(reads, 2, 'interleaved activity shares the same read');
    time += routeTtlMs - 50;
    await views.render(state);
    views.close();
    await delay(55);
    assert.equal(reads, 2, 'closing cancels a scheduled inventory');
  } finally {
    Date.now = now;
    views.close();
  }
}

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
