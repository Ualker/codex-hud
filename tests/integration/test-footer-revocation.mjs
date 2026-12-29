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
let approved = true;
const main = '%21', tui = 2222;
const file = join(dir, state.thread.id + '.' + tui + '.json');
const host = new PanelHost(main, { footer: () => approved ? { agents: ['AgentA'] } : undefined });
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
} finally {
  views.close();
  host.close();
  rmSync(dir, { recursive: true, force: true });
}
console.log('test-footer-revocation: PASS (no redraw, no late write, verified recovery)');
