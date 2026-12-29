import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { PanelHost } from '../../dist/panel/host.js';
import { Popup } from '../../dist/statusline/details.js';
import { FooterViews } from '../../dist/statusline/views.js';
import { AsyncSnapshotCache } from '../../dist/utils/async-snapshot-cache.js';
import { statuslineFixture } from '../fixtures/statusline.mjs';

const dir = mkdtempSync(join(tmpdir(), 'hud-revoke-'));
const { state } = statuslineFixture(Date.now());
state.thread.workspace.cwd = process.cwd();
let approved = true, selected = state.thread.id, refused = 0;
const main = '%21', tui = 2222;
const file = join(dir, state.thread.id + '.' + tui + '.json');
const host = new PanelHost(main, { footer: request => {
  if (approved && request.thread === selected) return { agents: ['AgentA'] };
  refused++;
} });
const route = { thread: state.thread.id, tui, width: 116, height: 28, keys: 'HS', liveDetails: false,
  observer: { main, pid: process.pid, channel: host.channel, birth: 100 } };
const routes = new AsyncSnapshotCache([], async () => [route], { ttlMs: 225, staleAfterMs: 3500 });
const warnings = [];
const views = new FooterViews({ routes, popup: owner => new Popup(dir, owner), report: s => warnings.push(s) });
await host.listen();
try {
  await views.render(state);
  // Wait for a verified activity frame and its publication.
  for (let i = 0; i < 50; i++) {
    await delay(40);
    await views.render(state);
    if (existsSync(file) && readFileSync(file, 'utf8').includes('AgentA')) break;
  }
  assert.match(readFileSync(file, 'utf8'), /AgentA/);
  await delay(260);
  approved = false;
  state.thread.usage.total.output_tokens = 9000;
  await views.render(state);
  // The request returns before its IPC reply. There may never be a next
  // frame. Revoke both the published file and the scheduled 1.25 s write.
  for (let i = 0; i < 40 && existsSync(file); i++) await delay(20);
  assert.equal(existsSync(file), false, 'binding refusal must withdraw details without another render');
  await delay(1300);
  assert.equal(existsSync(file), false, 'delayed count must not resurrect the file');
  assert.match(JSON.stringify(await views.render(state)), /Binding/);
  assert.deepEqual(warnings, []);
  approved = true;
  for (let i = 0; i < 50 && !existsSync(file); i++) {
    await delay(40);
    await views.render(state);
  }
  assert.match(readFileSync(file, 'utf8'), /Total output  9000/);

  // Two independent providers can briefly coexist on /resume. A delayed
  // request from the first one must leave the new owner's file untouched,
  // both before and after the observer replies. No redraw of B is required.
  const other = structuredClone(state);
  selected = other.thread.id = '11111111-2222-3333-4444-555555555555';
  const latest = join(dir, selected + '.' + tui + '.json');
  const replacement = new FooterViews({ routes: new AsyncSnapshotCache([], async () => [
    { ...route, thread: other.thread.id },
  ], { ttlMs: 225 }), popup: owner => new Popup(dir, owner), report: s => warnings.push(s) });
  try {
    await replacement.render(other);
    for (let i = 0; i < 40 && !existsSync(latest); i++) await delay(15);
    assert.ok(existsSync(latest) && !existsSync(file), 'the confirmed B request publishes even without a redraw');
    const before = readFileSync(latest, 'utf8'), count = refused;
    const delayed = JSON.stringify(await views.render(state));
    assert.match(delayed, /Binding/);
    assert.doesNotMatch(delayed, /AgentA/);
    assert.equal(readFileSync(latest, 'utf8'), before);
    for (let i = 0; i < 40 && refused === count; i++) await delay(15);
    assert.ok(refused > count, 'an old route cannot reclaim the file using cached activity');
    await delay(25);
    assert.equal(existsSync(file), false);
    assert.equal(readFileSync(latest, 'utf8'), before);
    assert.deepEqual(warnings, []);
  } finally { replacement.close(); }
} finally {
  views.close();
  host.close();
  rmSync(dir, { recursive: true, force: true });
}
console.log('test-footer-revocation: PASS (no redraw, no late write, verified recovery)');
