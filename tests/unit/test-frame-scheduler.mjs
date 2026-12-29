import assert from 'node:assert/strict';
import { FrameScheduler } from '../../dist/utils/frame-scheduler.js';
import { RENDER_ACTIVE_MS } from '../../dist/utils/idle-policy.js';

const { setTimeout, clearTimeout } = globalThis;
const pending = new Set();
const calls = [];
const frames = new FrameScheduler(() => calls.push('tick'), () => {
  calls.push('collect');
  frames.begin('collector');
});
try {
  globalThis.setTimeout = (callback, ms) => {
    const timer = { ms, fire: () => { pending.delete(timer); callback(); } };
    pending.add(timer);
    return timer;
  };
  globalThis.clearTimeout = timer => pending.delete(timer);
  frames.schedule(3000);
  frames.wake();
  const [early] = pending;
  assert.equal(early.ms, 100);
  frames.wake();
  assert.deepEqual([...pending], [early], 'multiple events cannot postpone a wake');
  early.fire();
  frames.schedule(RENDER_ACTIVE_MS);
  frames.wake();
  const [active] = pending;
  assert.equal(active.ms, RENDER_ACTIVE_MS);

  frames.request();
  frames.request();
  assert.equal(pending.size, 2);
  frames.begin('resize');
  assert.deepEqual([...pending], [active]);
  frames.request();
  Array.from(pending).at(-1).fire();
  assert.deepEqual(calls, ['tick', 'collect']);
  const stats = frames.metrics.snapshot();
  assert.equal(stats.resize, 1);
  assert.equal(stats.collector, 1);
  assert.equal(stats.coalesced, 2);
  frames.request();
  frames.close();
  frames.request();
  frames.schedule(0);
  assert.equal(pending.size, 0, 'late completions after shutdown must be harmless');
} finally {
  Object.assign(globalThis, { setTimeout, clearTimeout });
}
console.log('test-frame-scheduler: PASS');
