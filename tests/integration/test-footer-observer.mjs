import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { PanelHost } from '../../dist/panel/host.js';
import { readActivity, control } from '../../dist/panel/endpoint.js';
import { FooterFeed, panelQuota } from '../../dist/observer/footer.js';
import { providerBuild } from '../../dist/statusline/registration.js';
import { AsyncSnapshotCache } from '../../dist/utils/async-snapshot-cache.js';
import { FooterViews } from '../../dist/statusline/views.js';
import { parsePanes } from '../../dist/statusline/panes.js';
import { statuslineFixture, statuslinePane } from '../fixtures/statusline.mjs';

const { state } = statuslineFixture();
state.thread.workspace.cwd = process.cwd();
const { id } = state.thread;
const main = '%37';
const binding = { sessionId: id, tuiPid: 200, tuiStartedAt: 1000, reliability: 'verified', lastCheckAt: Date.now() };
const feed = new FooterFeed();
const rollout = { session: { id }, observed: { ttftMs: 5200, mcps: 3, skills: 1, hasPlan: true },
  turnActivity: { phase: 'running-tool', turnStartedAtMs: Date.now() - 3000 },
  toolActivity: { commands: ['private tool args'] }, planProgress: { completedSteps: 1, totalSteps: 2, steps: ['private plan'] } };
const agents = { tree: [{ status: 'running', label: '读代码' }, { status: 'tracking-error', label: 'unavailable' }] };
let panel = false, pending = false, failed = false;
const host = new PanelHost(main, {
  open: () => { panel = true; },
  footer: request => feed.read(request, binding, pending ? null : rollout, agents, failed),
});
const target = { main, channel: host.channel, pid: process.pid, birth: binding.tuiStartedAt };
const warnings = [];
const routes = new AsyncSnapshotCache([], async () => [
  { thread: id, tui: binding.tuiPid, width: 144, height: 40, observer: target, hideTitles: true },
], { ttlMs: 750 });
const views = new FooterViews({ routes, report: name => warnings.push(name), terminalSize: () => assert.fail('shared provider queried the tty') });
await host.listen();
try {
  // No replay against a reused process, wrong pane or a different thread.
  const read = (override = {}, thread = id, tui = binding.tuiPid) =>
    readActivity({ ...target, ...override }, thread, tui, providerBuild);
  for (const args of [[{ main: '%72' }], [{ pid: 1 }], [{ birth: 999 }], [{}, 'other'], [{}, id, 201]]) {
    await assert.rejects(read(...args));
  }
  await control(host.channel, 'check', main, process.pid);
  assert.equal(feed.report(binding), undefined, 'control traffic is not a footer request');
  pending = true;
  assert.equal(await read(), null, 'a missing parse alone does not prove a new session');
  binding.awaitingFirstTurn = true;
  assert.deepEqual(await read(), {}, 'a verified empty thread is connected and must not inherit agents');
  assert.equal(feed.report(binding).phase, 'awaiting');
  assert.equal(feed.report(binding).build, providerBuild);
  await assert.rejects(read({}, 'other'), 'an empty thread still requires the exact owner');
  binding.awaitingFirstTurn = false;
  pending = false;
  assert.deepEqual(await read(), { ttftMs: 5200, agents: ['读代码'], plan: { done: 1, total: 2 },
    mcps: 3, skills: 1, startedAt: rollout.turnActivity.turnStartedAtMs });
  assert.equal(feed.report(binding).build, providerBuild);
  assert.equal(feed.report({ ...binding, tuiStartedAt: 2000 }), undefined);
  assert.equal(feed.report({ ...binding, sessionId: 'other' }), undefined);
  const request = { thread: id, tui: binding.tuiPid, birth: binding.tuiStartedAt, build: providerBuild };
  const empty = { ...binding, awaitingFirstTurn: true };
  assert.equal(feed.read(request, empty, null, agents, true), 'failed', 'a failed collection is not healthy');
  assert.equal(feed.read(request, empty, { ...rollout, hasMore: true }, agents, false), null);
  assert.equal(feed.report(binding).phase, 'catching-up');
  assert.equal(feed.read(request, empty, { ...rollout, session: { id: 'previous' } }, agents, false), null);
  for (const update of [{ reliability: 'pending' }, { reliability: 'inferred' }, { error: 'busy' }, { lastCheckAt: 1 }]) {
    assert.equal(feed.read(request, { ...empty, ...update }, null, agents, false), undefined);
    assert.equal(feed.read(request, { ...binding, ...update }, rollout, agents, false), undefined);
  }
  assert.equal(feed.read(request, binding, { ...rollout, session: { id: 'other' } }, agents, false), null);
  assert.equal(feed.read(request, binding, { ...rollout, pendingBytes: 9 }, agents, false), null);
  assert.equal(feed.read(request, binding, rollout, agents, true), 'failed');
  assert.equal(feed.report(binding).phase, 'failed');
  const quota = { pool: 'codex', windows: [{ name: '7d', left: 37, resetAt: Date.now() + 15_000,
    private: 'secret' }] };
  const live = { ...request, quota };
  assert.equal(feed.read(live, binding, { ...rollout, pendingBytes: 12 }, agents, false), null);
  const scanning = feed.report(binding);
  assert.equal(scanning.phase, 'appending');
  assert.ok(scanning.changes.length <= 4);
  assert.equal(scanning.changes.at(-1).phase, 'appending');
  assert.doesNotMatch(JSON.stringify(scanning), /private|secret/);
  assert.equal(panelQuota({}, scanning).rateLimits.secondary.used_percent, 63);
  assert.equal(panelQuota({}, scanning).rateLimitsSource, 'native footer');
  assert.equal(panelQuota({}, scanning, scanning.at + 31_000).rateLimits, undefined);
  assert.equal(panelQuota({}, scanning, quota.windows[0].resetAt).rateLimits, undefined);
  for (const rateLimits of [{ primary: { window_minutes: 300, used_percent: 91 } },
    { spend_control_reached: true }, { limit_id: 'premium' }]) {
    const original = { rateLimits };
    assert.equal(panelQuota(original, scanning), original, 'keep logs, spending controls and pools independent');
  }
  const malformed = { ...request, quota: { ...quota, windows: [{ name: '7d', left: -1 }] } };
  feed.read(malformed, binding, rollout, agents, false);
  assert.equal(feed.report(binding).quota, undefined);
  feed.reset();
  assert.equal(feed.report(binding), undefined);

  const clock = Date.now;
  let offset = 0;
  Date.now = () => clock() + offset;
  const frame = async () => JSON.stringify(await views.render(state));
  const first = await frame();
  assert.match(first, /GPT/);
  let fresh = first;
  for (let i = 0; i < 80 && !fresh.includes('5.2s'); i++) {
    await wait(25);
    fresh = await frame();
  }
  assert.match(fresh, /5\.2s/, 'use a live observer even when no rollout exists under the daemon home');
  assert.doesNotMatch(fresh, /private|unavailable/);
  pending = true;
  try {
    // Simulate a writer that stalls halfway through a record. The observer
    // still owns the thread; neither an IPC error nor a fallback reader.
    offset = 8000;
    await frame();
    await wait(60);
    assert.match(await frame(), /Syncing/);
    assert.equal(feed.report(binding).phase, 'scanning');
    offset = 17_000;
    await frame();
    await wait(60);
    const syncing = await frame();
    assert.match(syncing, /Syncing/);
    assert.doesNotMatch(syncing, /Unlinked|5\.2s/);
    pending = false;
    failed = true;
    offset = 18_000;
    await frame();
    await wait(60);
    const failure = await frame();
    assert.match(failure, /Log error/);
    assert.doesNotMatch(failure, /Unlinked|5\.2s/);
    failed = false;
    offset = 19_000;
    await frame();
    await wait(60);
    assert.match(await frame(), /5\.2s/);
    assert.deepEqual(warnings, []);
  } finally { offset = 0; Date.now = clock; pending = false; }
  routes.reset([]);
  await routes.refresh();
  // A new generation cannot inherit the previous cached activity.
  target.birth++;
  await routes.refresh(true);
  assert.doesNotMatch(await frame(), /5\.2s/);
  assert.equal(panel, false);
  await wait(100);
  const unverified = await frame();
  assert.match(unverified, /Binding/);
  assert.doesNotMatch(unverified, /Unlinked|5\.2s/);
  assert.deepEqual(warnings, [], 'an explicit binding refusal must not start an independent history reader');

  const endpoint = footerApi => parsePanes(statuslinePane(main, {}, { channel: target.channel, footerApi }))[0].observer;
  assert.equal(endpoint(), undefined, 'legacy observer must not receive new requests');
  assert.deepEqual(endpoint(1), { main, channel: target.channel, pid: 100, birth: 1000 });
  target.birth--;
  target.channel = '0'.repeat(32);
  await routes.refresh(true);
  await frame();
  await wait(100);
  assert.deepEqual(warnings, ['observer activity']);
  assert.match(await frame(), /Unlinked/, 'an unreachable observer must be visible after the first frame');
  console.log('test-footer-observer: PASS (private live projection, identity, generations, readiness)');
} finally {
  views.close();
  host.close();
}
