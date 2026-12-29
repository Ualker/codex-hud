import assert from 'node:assert/strict';
import { PanelSessions } from '../../dist/panel/transition.js';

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
console.log('test-panel-transition: PASS (unknown, race, cancellation, verified owner, coalescing)');
