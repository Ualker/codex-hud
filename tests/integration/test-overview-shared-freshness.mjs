import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OverviewCollector } from '../../dist/collectors/overview.js';
import { sessionTitle } from '../../dist/utils/privacy.js';
import { getCodexDataNamespace } from '../../dist/utils/codex-path.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-overview-fresh-'));
process.env.HOME = root;
process.env.CODEX_HOME = path.join(root, '.codex');
process.env.CODEX_SESSIONS_PATH = path.join(process.env.CODEX_HOME, 'sessions');
delete process.env.TMUX;
fs.mkdirSync(process.env.CODEX_SESSIONS_PATH, { recursive: true });
fs.mkdirSync(path.join(root, 'bin'));
const file = path.join(process.env.CODEX_SESSIONS_PATH, 'root.jsonl');
const bindings = path.join(root, 'bindings');
const record = (type, payload) => JSON.stringify({ timestamp: new Date().toISOString(), type, payload }) + '\n';
fs.writeFileSync(file, record('session_meta', { id: 'root', cwd: root, git: { branch: 'fix/test' } }) +
  record('event_msg', { type: 'task_complete', turn_id: 'old' }));
const pane = (name, id, state) => `${name} ${id} 0 ${id} ${Buffer.from(JSON.stringify({
  namespace: getCodexDataNamespace(), tmuxSession: name, sessionId: 'root', rolloutPath: file, ...state,
})).toString('base64')}`;
const setBinding = (state = {}) => fs.writeFileSync(bindings, pane('hud-root', '%2', state));
setBinding();
process.env.HUD_TEST_BINDINGS = bindings;
process.env.PATH = path.join(root, 'bin') + path.delimiter + process.env.PATH;
fs.writeFileSync(path.join(root, 'bin', 'tmux'), '#!/bin/sh\ncat "$HUD_TEST_BINDINGS"\n', { mode: 0o755 });
let now = Date.now();
const a = new OverviewCollector({ now: () => now }), b = new OverviewCollector({ now: () => now });
const phase = snapshot => snapshot.sessions[0].turnActivity.phase;
try {
  assert.equal(phase(await a.refresh(['root'])), 'idle');
  assert.equal((await a.refresh(['root'])).sessions[0].initialBranch, 'fix/test');
  now += 1600;
  assert.equal(phase(await b.refresh(['root'])), 'idle', 'both collectors now have an idle local parser');
  fs.appendFileSync(file, record('event_msg', { type: 'task_started', turn_id: 'fresh' }));
  now += 100;
  a.noteRolloutChanged();
  assert.equal(phase(await a.refresh(['root'])), 'thinking', 'a changed file bypasses shared TTL and the local five-second parse cadence');
  assert.equal(phase(await b.refresh(['root'])), 'thinking', 'another HUD adopts the fresh snapshot');
  now += 1600;
  assert.equal(phase(await b.refresh(['root'])), 'thinking', 'an old local parser cannot downgrade an adopted shared row');
  fs.appendFileSync(file, record('event_msg', { type: 'task_complete', turn_id: 'fresh' }));
  now += 100;
  b.noteRolloutChanged();
  assert.equal(phase(await b.refresh(['root'])), 'idle', 'completion also bypasses the stale shared row');
  assert.equal(phase(await a.refresh(['root'])), 'idle');
  fs.appendFileSync(file, record('event_msg', { type: 'task_started', turn_id: 'tool' }) +
    record('response_item', { type: 'function_call', name: 'exec_command', call_id: 'c', arguments: '{}' }));
  now += 1600;
  assert.equal(phase(await a.refresh()), 'running-tool');
  now += 1600;
  assert.equal(phase(await b.refresh()), 'running-tool');
  setBinding({ approvalNeeded: true });
  now += 1600;
  assert.equal(phase(await a.refresh()), 'awaiting-approval');
  assert.equal(a.getDiagnostics().parsedLastRefresh, 0, 'a pane flag does not require another log read');
  assert.equal(phase(await b.refresh()), 'awaiting-approval', 'shared snapshot carries the overlay');
  setBinding();
  now += 1600;
  assert.equal(phase(await b.refresh()), 'running-tool', 'clearing approval restores the raw shared phase');
  assert.equal(b.getDiagnostics().parsedLastRefresh, 0);

  const own = pane('hud-root', '%2', { label: 'My pane' });
  const waiting = pane('hud-peer', '%4', { label: 'Answer here', approvalNeeded: true });
  for (const order of [[own, waiting], [waiting, own]]) {
    fs.writeFileSync(bindings, order.join('\n'));
    now += 1600;
    process.env.CODEX_HUD_TMUX_SESSION = 'hud-root';
    const mine = (await a.refresh()).sessions;
    assert.deepEqual(mine.map(row => [row.tmuxSession, row.tmuxPane, row.label, sessionTitle(row.title, row.label), row.turnActivity.phase]),
      [['hud-root', '%2', 'My pane', 'My pane', 'awaiting-approval']],
      'both panes contribute detectors, and my label and address stay local regardless of list order');
    for (const viewer of ['hud-peer', 'third-hud']) {
      process.env.CODEX_HUD_TMUX_SESSION = viewer;
      const peer = new OverviewCollector({ now: () => now });
      const [row] = (await peer.refresh()).sessions;
      assert.deepEqual([row.tmuxSession, row.tmuxPane, row.label, sessionTitle(row.title, row.label)],
        ['hud-peer', '%4', 'Answer here', 'Answer here']);
      assert.equal(peer.getDiagnostics().parsedLastRefresh, 0, 'another HUD resolves its destination from the same shared snapshot');
    }
  }
  delete process.env.CODEX_HUD_TMUX_SESSION;
  fs.writeFileSync(bindings, [pane('hud-root', '%2', { codexExited: true }), pane('hud-peer', '%4', {})].join('\n'));
  now += 1600;
  assert.equal(phase(await a.refresh()), 'running-tool', 'one exited copy cannot mark a still-live session exited');
  process.env.CODEX_HUD_TMUX_SESSION = 'hud-root';
  const stillLive = (await b.refresh()).sessions[0];
  assert.equal(stillLive.tmuxSession, 'hud-peer', 'the exited copy cannot take priority over a live sibling');
  assert.ok(stillLive.targets.find(target => target.tmuxSession === 'hud-root').codexExited,
    'peer snapshots preserve per-pane liveness');
  delete process.env.CODEX_HUD_TMUX_SESSION;
  fs.appendFileSync(file, record('event_msg', { type: 'task_complete', turn_id: 'tool' }));
  now += 1600;
  const discarded = a.refresh();
  a.noteBindingChanged();
  const replacement = a.refresh();
  assert.equal(phase(await discarded), 'running-tool', 'a batch overtaken by a binding change publishes no rows');
  assert.equal(phase(await replacement), 'idle', 'the replacement publishes the completed row with its new file version');
  now += 1600;
  assert.equal(phase(await a.refresh()), 'idle');
  assert.equal(a.getDiagnostics().parsedLastRefresh, 0, 'the accepted revision remains reusable');
  assert.equal(a.getDiagnostics().parserCount, 1);
  a.releaseIdleParsers();
  assert.equal(a.getDiagnostics().parserCount, 0);
  assert.equal(a.getDiagnostics().sessionCount, 1, 'compact rows survive releasing parsers');
  now += 1600;
  assert.equal(phase(await a.refresh()), 'idle');
  assert.equal(a.getDiagnostics().parsedLastRefresh, 0, 'unchanged compact rows do not need parser reconstruction');
  fs.appendFileSync(file, record('event_msg', { type: 'task_started', turn_id: 'after-release' }));
  a.noteRolloutChanged(file);
  now += 1600;
  assert.equal(phase(await a.refresh()), 'thinking', 'next append can recreate a retired parser');
  setBinding({ rolloutPath: undefined, codexExited: true, freshPrompt: true });
  now += 1600;
  const exited = (await b.refresh()).sessions[0];
  assert.equal(exited.turnActivity.phase, 'exited', 'Codex can exit before its first turn');
  assert.ok(!exited.freshPrompt && !exited.neverStarted);
  setBinding({ rolloutPath: undefined, freshPrompt: true });
  now += 1600;
  const ready = (await b.refresh()).sessions[0];
  assert.ok(ready.neverStarted && !ready.turnActivity, 'a new Codex at the prompt is ready again');
  console.log('test-overview-shared-freshness: PASS');
} finally { fs.rmSync(root, { recursive: true, force: true }); }
