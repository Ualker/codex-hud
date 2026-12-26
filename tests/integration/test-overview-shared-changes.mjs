import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { OverviewCollector } from '../../dist/collectors/overview.js';
import { filteredSessions } from '../../dist/ui/state.js';
import { sessionTitle } from '../../dist/utils/privacy.js';
import { getCodexDataNamespace } from '../../dist/utils/codex-path.js';
import { resolveHudStateFile } from '../../dist/utils/state-dir.js';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hud-overview-changes-')));
const originalExec = childProcess.execFile;
try {
  fs.mkdirSync(path.join(root, 'sessions'));
  Object.assign(process.env, { HOME: root, CODEX_HOME: root, CODEX_SESSIONS_PATH: path.join(root, 'sessions'),
    XDG_STATE_HOME: path.join(root, 'state') });
  process.env.TMUX = `${root}/socket,123,0`;
  const namespace = getCodexDataNamespace();
  const record = (type, payload) => JSON.stringify({ type, payload, timestamp: new Date().toISOString() }) + '\n';
  const turn = type => record('event_msg', { type, turn_id: 'current' });
  const files = ['one', 'two', 'three'].map(id => {
    const rolloutPath = path.join(process.env.CODEX_SESSIONS_PATH, id + '.jsonl');
    fs.writeFileSync(rolloutPath, record('session_meta', { id, cwd: root }) +
      record('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'PROMPT_MARKER' }] }) +
      record('response_item', { type: 'reasoning', content: 'RAW_ROLLOUT_MARKER' }) + turn('task_complete'));
    return { namespace, sessionId: id, tmuxSession: 'hud-' + id, rolloutPath };
  });
  // Count inventories independently of host load. The injected clock keeps
  // all three cold reads within the same 100 ms scheduling window.
  let probes = 0;
  childProcess.execFile = (executable, args, options, callback) => {
    assert.equal(executable, 'tmux');
    assert.equal(args[0], 'list-panes');
    probes++;
    const stdout = files.map((binding, i) =>
      `${binding.tmuxSession} %${i} 0 %${i} ${Buffer.from(JSON.stringify(binding)).toString('base64')}`).join('\n');
    setImmediate(() => callback(null, stdout));
  };
  syncBuiltinESMExports();
  let now = Date.now();
  const huds = files.map(() => new OverviewCollector({ now: () => now }));
  const parsed = () => huds.reduce((sum, hud) => sum + hud.getDiagnostics().parsedLastRefresh, 0);
  const phase = (snapshot, id) => snapshot.sessions.find(row => row.id === id).turnActivity.phase;
  const batch = async () => Promise.all(huds.map(hud => hud.refresh()));
  const initial = await batch();
  assert.ok(initial.every(snapshot => snapshot.sessions.length === files.length));
  assert.equal(parsed(), 3, 'simultaneous cold readers share one completed batch');
  assert.equal(probes, 1);

  now += 50;
  fs.appendFileSync(files[0].rolloutPath, turn('task_started'));
  for (const hud of huds) hud.noteRolloutChanged(files[0].rolloutPath);
  assert.ok((await batch()).every(snapshot => phase(snapshot, 'one') === 'thinking'));
  assert.ok(huds.every(hud => !hud.hasPendingChanges()));
  assert.equal(probes, 2, 'one tmux inventory for a burst of matching watcher events');
  assert.equal(parsed(), 1, 'only the changed rollout is parsed, once across HUDs');

  now += 50;
  fs.appendFileSync(files[0].rolloutPath, turn('task_complete'));
  huds[1].noteRolloutChanged(files[0].rolloutPath);
  assert.equal(phase(await huds[1].refresh(), 'one'), 'idle', 'an old shared result cannot satisfy an append');
  now += 50;
  fs.appendFileSync(files[1].rolloutPath, turn('task_started'));
  huds[2].noteRolloutChanged(files[1].rolloutPath);
  const mixed = await huds[2].refresh();
  assert.equal(phase(mixed, 'one'), 'idle', 'the newer shared row survives a different local invalidation');
  assert.equal(phase(mixed, 'two'), 'thinking');
  assert.equal(huds[2].getDiagnostics().parsedLastRefresh, 1);

  files[1].label = 'Review';
  files[1].approvalNeeded = true;
  now += 50;
  huds[0].noteBindingChanged();
  const displayTitle = snapshot => {
    const row = snapshot.sessions.find(row => row.id === 'two');
    return sessionTitle(row.title, row.label);
  };
  const renamed = await huds[0].refresh();
  assert.equal(displayTitle(renamed), 'Review');
  const labeled = renamed.sessions.filter(row => row.id === 'two');
  assert.equal(labeled[0].title, 'PROMPT_MARKER', 'labels never replace the original search field');
  assert.equal(filteredSessions(labeled, 'all', 'prompt_marker').length, 1);
  assert.equal(filteredSessions(labeled, 'all', 'review').length, 1);
  assert.equal(huds[0].getDiagnostics().parsedLastRefresh, 0, 'binding changes recheck tmux and reuse verified log rows');
  now += 2000;
  await huds[0].refresh();
  assert.equal(huds[0].getDiagnostics().parsedLastRefresh, 0, 'a verified row outlives the aggregate snapshot TTL');

  process.env.TMUX = `${root}/socket,123,2`;
  const sameServer = new OverviewCollector({ now: () => now });
  assert.equal(displayTitle(await sameServer.refresh()), 'Review');
  assert.equal(sameServer.getDiagnostics().parsedLastRefresh, 0, 'another session on this server can share rows');
  process.env.TMUX = `${root}/socket,456,2`;
  files[1].label = 'New server';
  assert.equal(displayTitle(await sameServer.refresh()), 'New server',
    'a different server on the same socket cannot inherit old navigation targets');
  process.env.CODEX_HUD_HIDE_TITLES = '1';
  now++;
  const hidden = await sameServer.refresh();
  assert.equal(hidden.sessions.find(row => row.id === 'one').title, undefined);
  assert.equal(displayTitle(hidden), 'New server');
  assert.equal(hidden.sessions.find(row => row.id === 'two').title, undefined);
  assert.equal(filteredSessions(hidden.sessions, 'all', 'prompt_marker').length, 0);
  assert.equal(filteredSessions(hidden.sessions, 'all', 'New server').length, 1);
  // A burst larger than the eight-parser budget leaves some rows queued.
  // Followers can display these explicitly as Updating without starting N
  // identical full scans. Each queued row must still get its eventual turn.
  for (let i = 3; i < 13; i++) {
    const id = 'busy-' + i;
    const rolloutPath = path.join(process.env.CODEX_SESSIONS_PATH, id + '.jsonl');
    fs.writeFileSync(rolloutPath, record('session_meta', { id, cwd: root }) + turn('task_started'));
    files.push({ namespace, sessionId: id, tmuxSession: 'hud-' + id, rolloutPath });
  }
  now += 2000;
  const follower = new OverviewCollector({ now: () => now });
  for (const { rolloutPath } of files) follower.noteRolloutChanged(rolloutPath);
  const before = probes;
  const firstBatch = await sameServer.refresh();
  assert.ok(firstBatch.sessions.some(row => row.refreshing));
  const concurrent = await follower.refresh();
  assert.equal(probes, before + 1);
  assert.equal(follower.getDiagnostics().parsedLastRefresh, 0);
  assert.ok(follower.hasPendingChanges());
  assert.deepEqual(concurrent.sessions.filter(row => row.refreshing).map(row => row.id),
    firstBatch.sessions.filter(row => row.refreshing).map(row => row.id));
  now += 1000;
  const next = await follower.refresh();
  assert.ok(next.sessions.every(row => !row.refreshing && !row.unavailable));
  assert.ok(next.sessions.filter(row => row.id.startsWith('busy-')).every(row => row.turnActivity.phase === 'thinking'));
  assert.equal(follower.hasPendingChanges(), false);

  // A late write queued while one pass was already running must survive it.
  now++;
  follower.noteBindingChanged();
  const reading = follower.refresh();
  follower.noteRolloutChanged(files[0].rolloutPath);
  await reading;
  assert.ok(follower.hasPendingChanges(), 'late invalidation is carried into the next pass');
  fs.appendFileSync(files[0].rolloutPath, turn('task_started'));
  now++;
  assert.equal(phase(await follower.refresh(), 'one'), 'thinking');
  assert.equal(follower.hasPendingChanges(), false);
  const dir = path.dirname(resolveHudStateFile('probe'));
  for (const name of fs.readdirSync(dir)) {
    assert.ok(!name.endsWith('.collecting'), 'no retained refresh claims');
    const text = fs.readFileSync(path.join(dir, name), 'utf8');
    assert.doesNotMatch(text, /RAW_ROLLOUT_MARKER|"type":"Buffer"/, 'shared revision checks never persist file excerpts');
    if (name.endsWith('-private.json')) assert.doesNotMatch(text, /PROMPT_MARKER/, 'private mode cannot inherit earlier public rows');
  }
  console.log('test-overview-shared-changes: PASS');
} finally {
  childProcess.execFile = originalExec;
  syncBuiltinESMExports();
  fs.rmSync(root, { recursive: true, force: true });
}
