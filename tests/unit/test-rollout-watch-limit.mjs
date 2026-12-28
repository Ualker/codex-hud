import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { setTimeout as pause } from 'node:timers/promises';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hud-watch-limit-')));
process.env.CODEX_HUD_LOG_FILE = path.join(root, 'watch.log');
delete process.env.CHOKIDAR_USEPOLLING;
delete process.env.CHOKIDAR_INTERVAL;
const { HudFileWatcher } = await import('../../dist/collectors/file-watcher.js');
const main = path.join(root, 'main.jsonl');
const peer = path.join(root, 'peer.jsonl');
const child = path.join(root, 'agent.jsonl');
for (const file of [main, peer, child]) fs.writeFileSync(file, 'original\n');
const watch = fs.watch, events = [], peers = [];
const hud = new HudFileWatcher();
const waitFor = async (condition, message) => {
  for (let n = 0; n < 100 && !condition(); n++) await pause(25);
  assert.ok(condition(), message);
};
try {
  // Fail the native subscription after Chokidar's initial stat. This append
  // must be reconciled even if another write never comes.
  fs.watch = (file, ...args) => {
    if (file !== main && file !== peer) return watch(file, ...args);
    fs.appendFileSync(file, 'during handoff\n');
    throw Object.assign(new Error('watch capacity'), { code: file === main ? 'ENOSPC' : 'EMFILE' });
  };
  syncBuiltinESMExports();
  hud.onRolloutChange((file, event) => events.push([file, event]));
  hud.onOverviewChange((file, event) => peers.push([file, event]));
  hud.setRolloutPollMs(35);
  hud.setRolloutPath(main);
  await waitFor(() => events.length, 'reconcile a missed change on the bound rollout');
  assert.deepEqual(events.splice(0), [[main, 'change']]);
  assert.equal(hud.getDiagnostics().pollMs, 35);
  assert.equal(hud.getDiagnostics().overviewPollMs, undefined, 'the peer subscription is independent');
  hud.setOverviewRolloutPaths([main, peer]);
  await waitFor(() => peers.length, 'a peer watch limit must also fall back');
  assert.deepEqual(peers.splice(0), [[peer, 'change']]);
  assert.equal(hud.getDiagnostics().overviewPollMs, 1000);
  assert.equal(hud.getDiagnostics().overviewRollouts, 1);
  hud.setAgentRolloutPaths([child]);
  await pause(120);
  fs.appendFileSync(child, 'agent update\n');
  await waitFor(() => events.some(([file]) => file === child), 'follow newly tracked agents after fallback');
  assert.deepEqual(events.splice(0), [[child, 'change']]);
  hud.setAgentRolloutPaths([]);
  fs.appendFileSync(child, 'no longer tracked\n');
  fs.writeFileSync(main + '.new', 'atomic replacement\n');
  fs.renameSync(main + '.new', main);
  fs.appendFileSync(peer, 'peer update\n');
  await waitFor(() => events.length && peers.length, 'keep polling both subscriptions');
  assert.deepEqual(events.splice(0), [[main, 'change']]);
  assert.deepEqual(peers.splice(0), [[peer, 'change']]);
  hud.setRolloutPollMs(4000);
  assert.equal(hud.getDiagnostics().pollMs, 4000);
  assert.equal(hud.getDiagnostics().overviewPollMs, 4000);
  await hud.stop();
  assert.equal(hud.getDiagnostics().trackedRollouts, 0);
  assert.equal(hud.getDiagnostics().overviewRollouts, 0);
} finally {
  fs.watch = watch;
  syncBuiltinESMExports();
  await hud.stop();
  fs.rmSync(root, { recursive: true, force: true });
}
console.log('test-rollout-watch-limit: PASS');
