import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PanelSessions } from '../../dist/panel/transition.js';
import { panelTransition } from '../../dist/statusline/health.js';
import { statuslineFixture, statuslinePane } from '../fixtures/statusline.mjs';

let sample = { state: 'clear' };
let resolveProbe, block = false, checks = 0, opened = 0, lastFrame = 0;
const binding = { sessionId: 'old', reliability: 'verified', lastCheckAt: Date.now(), source: 'daemon-connection' };
const finder = {
  check(force) {
    assert.equal(force, true);
    checks++;
    if (!block) return Promise.resolve();
    return new Promise(resolve => { resolveProbe = resolve; });
  },
  getDiagnostics: () => binding,
};
const gate = new PanelSessions(async () => sample, finder, { report: () => ({ at: lastFrame }) });
const open = () => { opened++; };
assert.equal(await gate.prepare(), undefined);
assert.equal(checks, 1, 'recheck even when a narrow pane could have clipped the badge');
block = true;
sample = { state: 'unknown', reason: 'capture-timeout' };
const blocked = await gate.prepare();
assert.equal(blocked.reason, 'capture-timeout');
const stale = gate.wait(blocked, open, () => {});
sample = { state: 'clear' };
const inFlight = stale.check();
stale.close();
resolveProbe();
await inFlight;
assert.equal(opened, 0, 'late probe must not reopen a closed lease');
block = false;
sample = { state: 'switching' };
const pending = await gate.prepare();
const next = gate.wait(pending, open, () => {});
await next.check();
sample = { state: 'clear' };
await next.check();
assert.equal(opened, 0, 'a clear screen cannot renew the previous thread');
binding.sessionId = 'new';
binding.reliability = 'inferred';
await next.check();
assert.equal(opened, 0);
binding.reliability = 'verified';
await next.check();
assert.equal(opened, 1);
next.close();
assert.equal(checks, 3, 'one fresh lookup per lease, coalescing bursts of manual checks');
sample = { state: 'switching' };
const current = await gate.prepare();
const same = gate.wait(current, open, () => {});
sample = { state: 'clear' };
lastFrame = current.since - 1;
await same.check();
assert.equal(opened, 1);
lastFrame = current.since + 1;
await same.check();
assert.equal(opened, 2);
same.close();

// An ambiguous thread has no per-window activity feed. Exercise a real
// inventory parse with two verified TUI owners and a fake tmux executable.
{
  const dir = mkdtempSync(join(tmpdir(), 'hud-panel-map-'));
  const path = process.env.PATH, tmux = process.env.TMUX;
  const channel = 'a'.repeat(32);
  const owner = { main: '%1', mainPid: 120, supervisor: 97 };
  const thread = statuslineFixture().state.thread.id;
  const pane = (id, tuiPid) => {
    const fields = statuslinePane(id, { tuiPid }, { channel, footerApi: 1 }).split('\t');
    for (const [index, field] of [[12, 'ownerPid'], [13, 'pid']]) {
      const object = JSON.parse(Buffer.from(fields[index], 'base64').toString());
      fields[index] = Buffer.from(JSON.stringify({ ...object, [field]: process.pid })).toString('base64');
    }
    return fields.join('\t');
  };
  try {
    process.env.PATH = dir + ':' + path;
    process.env.TMUX = '/fixture,comma,12,0';
    writeFileSync(join(dir, 'panes'), [pane('%1', 200), pane('%2', 201)].join('\n'));
    writeFileSync(join(dir, 'tmux'), `#!/bin/sh
case "$2" in
  display-message) echo '120 10 0 0 ${channel} %1 1 2 5 97 100'; printf 'clear\\n%.0s' 1 2 3 4 5 6 7 8 9 10 ;;
  -S) test "$3" = '/fixture,comma' || exit 1; touch "$0.read"; cat "$(dirname "$0")/panes" ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
    const clear = await panelTransition(owner, channel);
    assert.equal(clear.state, 'clear');
    assert(!existsSync(join(dir, 'tmux.read')), 'a regular clear sample does not request a new pane map');
    assert.equal(await clear.shared(thread, 200, 999), false, 'a prior TUI generation is ineligible');
    assert.equal(await clear.shared(thread, 201, 1000), false, 'the other pane cannot vouch for this one');
    assert.equal(await clear.shared(thread, 200, 1000), true);
    writeFileSync(join(dir, 'panes'), pane('%1', 200));
    assert.equal(await clear.shared(thread, 200, 1000), false, 'single-owner transitions still require live IPC');
  } finally {
    process.env.PATH = path;
    if (tmux === undefined) delete process.env.TMUX;
    else process.env.TMUX = tmux;
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const outcome of ['shared', 'single', 'moved', 'new-owner', 'copy-mode', 'closed']) {
  const live = { ...binding, tuiPid: 100, tuiStartedAt: 900 };
  let opened = 0, inventories = 0, checks = 0;
  let sample = { state: 'switching' };
  const panel = new PanelSessions(async () => sample, {
    check: async () => { checks++; live.lastCheckAt = Date.now(); },
    getDiagnostics: () => live,
  }, { report: () => undefined });
  const waiting = await panel.prepare();
  const lease = panel.wait(waiting, () => { opened++; }, () => {});
  sample = { state: 'clear', shared: async () => {
    inventories++;
    if (outcome === 'new-owner') live.tuiStartedAt++;
    if (outcome === 'moved') live.sessionId = 'another';
    if (outcome === 'copy-mode') sample = { state: 'unknown', reason: 'copy-mode' };
    if (outcome === 'closed') lease.close();
    return outcome !== 'single';
  } };
  await lease.check();
  assert.equal(opened, outcome === 'shared' ? 1 : 0, outcome);
  if (outcome === 'single') await lease.check();
  assert.equal(inventories, 1, 'throttle inventories even during a manual burst');
  if (outcome === 'shared') assert.equal(checks, 2, 'obtain a fresh binding after the inventory');
  lease.close();
}
console.log('test-panel-transition: PASS (unknown, race, cancellation, verified owner, coalescing)');
