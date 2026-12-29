import { stopTmux, waitForExit } from '../helpers/stop-tmux.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { focusPreviousSession, focusSession, recentSessions } from '../../dist/ui/state.js';
import { getCodexDataNamespace } from '../../dist/utils/codex-path.js';

// One real control-mode client switches between two managed panes without
// requiring access to the developer's terminal, tmux socket or cmux.
const root = fs.mkdtempSync('/tmp/hud-back-');
for (const key of Object.keys(process.env)) if (/^(?:TMUX|CMUX_|CODEX_)/.test(key)) delete process.env[key];
Object.assign(process.env, { HOME: root, TMUX_TMPDIR: root, CODEX_HOME: path.join(root, 'codex'), TERM: 'xterm-256color' });
fs.mkdirSync(path.join(process.env.CODEX_HOME, 'sessions'), { recursive: true });
const namespace = getCodexDataNamespace();
const env = { ...process.env };
const tmux = (...args) => execFileSync('tmux', args, { encoding: 'utf8', env, timeout: 5000 }).trim();
const clients = () => tmux('list-clients', '-F', '#{session_name}');
const previous = name => tmux('show-option', '-qv', '-t', name, '@codex_hud_previous');
function bind(session, id, scope = namespace) {
  const record = { tmuxSession: session.name, sessionId: id, namespace: scope, ownerPid: process.pid, label: 'Not persisted' };
  tmux('set-option', '-t', session.name, '@codex_hud_bound', Buffer.from(JSON.stringify(record)).toString('base64'));
}
function launch(name) {
  const main = tmux('-f', '/dev/null', 'new-session', '-d', '-P', '-F', '#{pane_id}', '-s', name, 'exec sleep 90');
  const hud = tmux('split-window', '-d', '-P', '-F', '#{pane_id}', '-t', main, 'exec sleep 90');
  tmux('set-option', '-t', name, '@codex_hud_main_pane', main);
  tmux('set-option', '-t', name, '@codex_hud_pane', hud);
  const session = { name, main, hud, id: 'task-' + name };
  bind(session, session.id);
  return session;
}
function view(session) {
  Object.assign(process.env, {
    CODEX_HUD_TMUX_SESSION: session.name, CODEX_HUD_MAIN_PANE: session.main, TMUX_PANE: session.hud,
  });
}
let client, other;
try {
  const a = launch('hud-a'), b = launch('hud-b');
  client = spawn('tmux', ['-C', 'attach-session', '-t', a.name], { env, stdio: ['pipe', 'ignore', 'ignore'] });
  for (let i = 0; i < 100 && clients() !== a.name; i++) await delay(20);
  assert.equal(clients(), a.name);
  view(a);
  assert.equal(await focusPreviousSession(a.id), false);
  assert.equal(await focusSession(b.name, b.id, a.id, a.hud), false, 'the painted HUD pane changed');
  assert.equal(await focusSession(b.name, 'stale', a.id), false);
  assert.equal(previous(b.name), '', 'a failed jump writes no return address');
  assert.ok(await focusSession(b.name, b.id, a.id));
  assert.equal(clients(), b.name);
  const saved = previous(b.name);
  assert.ok(saved);
  assert.doesNotMatch(Buffer.from(saved, 'base64').toString(), /Not persisted/);
  view(b);
  assert.equal(await focusPreviousSession('other'), false, 'a different task cannot inherit a shortcut');
  bind(b, 'new-task');
  assert.equal(await focusPreviousSession(b.id), false, 'the old sender cannot reuse a shortcut during a rebind');
  bind(b, b.id);
  bind(a, 'changed');
  assert.equal(await focusPreviousSession(b.id), false, 'the original thread moved');
  bind(a, a.id, 'other-scope');
  assert.equal(await focusPreviousSession(b.id), false);
  assert.equal(clients(), b.name);
  bind(a, a.id);
  function validateBinding(extra) {
    const diagnostics = {
      pid: process.pid, namespace, mainPane: a.main, updatedAt: new Date(),
      binding: { sessionId: a.id, paneId: a.main, lastCheckAt: Date.now(), ...extra },
    };
    tmux('set-option', '-t', a.name, '@codex_hud_diagnostics', Buffer.from(JSON.stringify(diagnostics)).toString('base64'));
  }
  for (const stale of [{ waitingReason: 'checking' }, { reliability: 'pending' }, { paneId: b.main }]) {
    validateBinding(stale);
    assert.equal(await focusPreviousSession(b.id), false, 'an unverified binding cannot receive focus');
    assert.equal(clients(), b.name);
  }
  validateBinding({ reliability: 'verified' });
  assert.ok(await focusPreviousSession(b.id));
  assert.equal(clients(), a.name);
  view(a);
  assert.ok(await focusPreviousSession(a.id), 'another return toggles to the most recent destination');
  assert.equal(clients(), b.name);
  view(b);
  const c = launch('hud-c');
  other = spawn('tmux', ['-C', 'attach-session', '-t', c.name], { env, stdio: ['pipe', 'ignore', 'ignore'] });
  for (let i = 0; i < 100 && !clients().includes(c.name); i++) await delay(20);
  assert.ok(clients().includes(c.name));
  view(c);
  assert.ok(await focusSession(b.name, b.id, c.id));
  view(b);
  assert.equal(await focusPreviousSession(b.id), false, 'ambiguous sender');
  const claim = proc => tmux('list-clients', '-F', '#{client_pid}:#{client_created}').split('\n')
    .find(key => key.startsWith(proc.pid + ':'));
  const mine = claim(client), theirs = claim(other);
  assert.ok(mine && theirs && mine !== theirs);
  assert.deepEqual(await recentSessions(b.id, '99999999:12345'), []);
  assert.equal(await focusPreviousSession(b.id, undefined, '99999999:12345'), false);
  // The client loop was added after tmux 3.2. Older servers must decline
  // multi-client navigation when they cannot revalidate the caller.
  if (tmux('display-message', '-p', '#{L:1}')) {
    assert.equal((await recentSessions(b.id, mine))[0].tmuxSession, a.name);
    assert.equal((await recentSessions(b.id, theirs))[0].tmuxSession, c.name);
    assert.equal(await focusPreviousSession(b.id, undefined, theirs), true);
    const active = tmux('list-clients', '-F', '#{client_pid}:#{session_name}').split('\n');
    assert.ok(active.includes(client.pid + ':' + b.name));
    assert.ok(active.includes(other.pid + ':' + c.name));
    assert.equal(await focusPreviousSession(b.id, undefined, theirs), false,
      'a recorded client that moved cannot authorize the remaining terminal');
  } else {
    assert.equal(await focusPreviousSession(b.id, undefined, theirs), false);
  }
  other.kill();
  for (let i = 0; i < 100 && clients() !== b.name; i++) await delay(20);
  assert.equal(clients(), b.name);
  assert.ok(await focusPreviousSession(b.id));
  assert.equal(clients(), a.name, 'another client visiting B cannot replace my return address');
  view(a);
  assert.ok(await focusSession(c.name, c.id, a.id));
  view(c);
  const history = await recentSessions(c.id);
  assert.deepEqual(history.map(item => item.tmuxSession), [a.name, b.name]);
  assert.ok(await focusPreviousSession(c.id, history[1]));
  assert.equal(clients(), b.name);
  view(b);
  assert.equal(await focusPreviousSession(b.id, history[0]), false, 'stale visible history is bound to the originating pane');
  assert.ok(await focusSession(a.name, a.id, b.id));
  view(a);
  // Simulate slow dispatch between the final JS verification and the tmux
  // server. A manual switch or cancellation must still take precedence.
  const real = execFileSync('which', ['tmux'], { encoding: 'utf8' }).trim();
  const gate = path.join(root, 'atguard');
  const wrapper = path.join(root, 'tmux');
  fs.writeFileSync(wrapper, `#!/bin/sh
if [ "$1" = if-shell ]; then
  touch "${gate}"
  sleep .25
fi
exec "${real}" "$@"
`, { mode: 0o755 });
  process.env.PATH = root + ':' + env.PATH;
  async function atGuard() {
    for (let i = 0; i < 200 && !fs.existsSync(gate); i++) await delay(10);
    assert.ok(fs.existsSync(gate));
  }
  const superseded = focusSession(b.name, b.id, a.id);
  await atGuard();
  assert.ok(await focusSession(c.name, c.id, a.id));
  assert.equal(await superseded, false, 'a superseded navigation cannot update selection or receipts');
  assert.equal(clients(), c.name);
  tmux('switch-client', '-c', tmux('list-clients', '-F', '#{client_name}'), '-t', a.name);
  fs.unlinkSync(gate);
  const pending = focusSession(b.name, b.id, a.id);
  await atGuard();
  tmux('switch-client', '-c', tmux('list-clients', '-F', '#{client_name}'), '-t', c.name);
  assert.equal(await pending, false);
  assert.equal(clients(), c.name, 'a delayed request cannot move the client again');
  process.env.PATH = env.PATH;
  view(c);
  assert.ok(await focusSession(a.name, a.id, c.id));
  view(a);
  assert.ok(await focusSession(b.name, b.id, a.id));
  view(b);
  tmux('kill-session', '-t', a.name);
  launch(a.name);
  assert.ok(!(await recentSessions(b.id)).some(item => item.tmuxSession === a.name), 'a reused pane disappears from the picker');
  assert.equal(await focusPreviousSession(b.id), false, 'a reused session name cannot inherit the original pane');
  assert.equal(clients(), b.name);
  assert.ok(await focusSession(c.name, c.id, b.id));
  view(c);
  assert.ok(await focusSession(b.name, b.id));
  assert.equal(clients(), b.name);
  view(b);
  assert.equal(await focusPreviousSession(b.id), false, 'an unbound source clears the older return address');
} finally {
  client?.kill();
  other?.kill();
  await stopTmux(env.TMUX_TMPDIR);
  await waitForExit([client, other]);
  fs.rmSync(root, { recursive: true });
}

console.log('test-previous-session: PASS');
