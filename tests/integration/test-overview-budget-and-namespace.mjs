import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OverviewCollector } from '../../dist/collectors/overview.js';
import { getCodexDataNamespace } from '../../dist/utils/codex-path.js';
import { canonicalSessionMeta, taskStarted, taskComplete } from '../helpers/agent-rollout-fixture.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-overview-budget-'));
const oldEnv = { ...process.env };
try {
  const home = path.join(root, 'account');
  fs.mkdirSync(path.join(home, 'sessions'), { recursive: true });
  const bin = path.join(root, 'bin'); fs.mkdirSync(bin);
  Object.assign(process.env, { CODEX_HOME: home, CODEX_SESSIONS_PATH: path.join(home, 'sessions'), PATH: `${bin}:${process.env.PATH}` });
  const namespace = getCodexDataNamespace();
  const bindings = path.join(root, 'bindings');
  process.env.HUD_TEST_BINDINGS = bindings;
  fs.writeFileSync(path.join(bin, 'tmux'), '#!/bin/sh\ncat "$HUD_TEST_BINDINGS"\n', { mode: 0o755 });
  const encode = records => records.map(JSON.stringify).join('\n') + '\n';
  const rows = [];
  const add = (id, scope = namespace) => {
    const file = path.join(root, `${id}.jsonl`);
    fs.writeFileSync(file, encode([canonicalSessionMeta({ id }), taskStarted()]));
    const payload = { namespace: scope, tmuxSession: `hud-${id}`, sessionId: id, rolloutPath: file };
    rows.push(`hud-${id} %2 0 %2 ${Buffer.from(JSON.stringify(payload)).toString('base64')}`);
    fs.writeFileSync(bindings, rows.join('\n'));
    return file;
  };
  const file = add('backlog');
  add('foreign', 'other-account');
  let now = Date.now();
  const collector = new OverviewCollector({ shared: false, now: () => now });
  assert.deepEqual((await collector.refresh(['backlog'])).sessions.map(row => row.id), ['backlog']);
  const filler = encode([{ timestamp: new Date().toISOString(), type: 'response_item', payload: { type: 'reasoning', content: 'x'.repeat(1024) } }]);
  fs.appendFileSync(file, filler.repeat(Math.ceil(4.5 * 1024 * 1024 / filler.length)) + encode([taskComplete()]));
  now += 5001;
  const behind = await collector.refresh(['backlog']);
  assert.equal(behind.sessions[0].refreshing, true);
  now++;
  const caughtUp = await collector.refresh(['backlog']);
  assert.equal(caughtUp.sessions[0].turnActivity.phase, 'idle', 'sub-MiB backlog drains without another append');
  assert.equal(caughtUp.sessions[0].refreshing, false);

  for (let i = 0; i < 31; i++) add(`session-${i}`);
  // The first read may finish at the deadline. No second parser may start
  // until the next refresh, even if there are free slots in the batch.
  let tick = now;
  const limited = new OverviewCollector({ shared: false, now: () => (tick += 100) });
  const deferred = await limited.refresh(['session-0']);
  assert.equal(deferred.sessions.find(row => row.id === 'session-0').turnActivity.phase, 'thinking');
  assert.equal(limited.getDiagnostics().parsedLastRefresh, 1);
  assert.equal(deferred.sessions.filter(row => row.refreshing).length, 31);

  const observed = new Set();
  for (let i = 0; i < 8; i++) {
    now += 5001;
    const snapshot = await collector.refresh(['backlog', 'session-30']);
    assert.equal(snapshot.sessions.length, 32, 'deferred rows retain identity');
    snapshot.sessions.filter(row => row.turnActivity).forEach(row => observed.add(row.id));
    assert.ok(collector.getDiagnostics().parserCount <= 20);
    assert.ok(collector.getDiagnostics().parsedLastRefresh <= 8);
  }
  assert.equal(observed.size, 32, 'background sessions must not starve behind priority rows');

  rows.length = 0;
  const busyBacklog = add('busy-backlog');
  const hotFiles = Array.from({ length: 8 }, (_, i) => add(`hot-${i}`));
  const busyCollector = new OverviewCollector({ shared: false, now: () => now });
  await busyCollector.refresh();
  now++;
  await busyCollector.refresh();
  fs.appendFileSync(busyBacklog, filler.repeat(Math.ceil(4.5 * 1024 * 1024 / filler.length)) + encode([taskComplete()]));
  now += 100;
  assert.equal((await busyCollector.refresh()).sessions.find(row => row.id === 'busy-backlog').refreshing, true);
  let drained = false;
  for (let i = 0; i < 12; i++) {
    for (const hotFile of hotFiles) fs.appendFileSync(hotFile, encode([taskStarted(), taskComplete()]));
    now += 1000;
    const snapshot = await busyCollector.refresh();
    const row = snapshot.sessions.find(row => row.id === 'busy-backlog');
    drained ||= row.turnActivity?.phase === 'idle' && !row.refreshing;
    assert.ok(busyCollector.getDiagnostics().parsedLastRefresh <= 8);
  }
  assert.ok(drained, 'an existing backlog must advance even while eight peers append continuously');
  // An LRU turn must not drop unfinished cursors. The first file ends in a
  // completion beyond the four-MiB batch. All other files keep changing.
  const longTurn = filler.repeat(Math.ceil(4.25 * 1024 * 1024 / filler.length)) + encode([taskComplete()]);
  for (const size of [20, 21, 32, 64]) {
    rows.length = 0;
    const id = 'long-' + size;
    fs.appendFileSync(add(id), longTurn);
    const peers = Array.from({ length: size - 1 }, (_, i) => add('peer-' + i));
    const busy = new OverviewCollector({ shared: false, now: () => now });
    const observed = new Set();
    let complete = false;
    for (let round = 0; round < 2 * Math.ceil(size / 8) + 2; round++) {
      for (const peer of peers) fs.appendFileSync(peer, encode([taskComplete()]));
      now += 1000;
      const snapshot = await busy.refresh();
      assert.ok(busy.getDiagnostics().parserCount <= 20);
      assert.ok(busy.getDiagnostics().parsedLastRefresh <= 8);
      for (const row of snapshot.sessions) if (row.turnActivity) observed.add(row.id);
      const row = snapshot.sessions.find(row => row.id === id);
      complete = row.turnActivity?.phase === 'idle';
      assert.equal(row.refreshing, !complete, 'partial results stay marked at ' + size + ' rows');
      if (complete && observed.size === size) break;
    }
    assert.equal(observed.size, size);
    assert.ok(complete, 'a long turn drains under sustained writes at ' + size + ' rows');
  }
  console.log('test-overview-budget-and-namespace: PASS');
} finally {
  for (const key of Object.keys(process.env)) if (!(key in oldEnv)) delete process.env[key];
  Object.assign(process.env, oldEnv);
  fs.rmSync(root, { recursive: true, force: true });
}
