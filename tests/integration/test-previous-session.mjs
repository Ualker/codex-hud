import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { focusPreviousSession, focusSession } from '../../dist/ui/state.js';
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
let client;
try {
  const a = launch('hud-a'), b = launch('hud-b');
  client = spawn('tmux', ['-C', 'attach-session', '-t', a.name], { env, stdio: ['pipe', 'ignore', 'ignore'] });
  for (let i = 0; i < 100 && clients() !== a.name; i++) await delay(20);
  assert.equal(clients(), a.name);
  view(a);
  assert.equal(await focusPreviousSession(a.id), false);
  assert.equal(await focusSession(b.name, 'stale', a.id), false);
  assert.equal(previous(b.name), '', 'a failed jump writes no return address');
  assert.ok(await focusSession(b.name, b.id, a.id));
  assert.equal(clients(), b.name);
  const saved = previous(b.name);
  assert.ok(saved);
  assert.doesNotMatch(Buffer.from(saved, 'base64').toString(), /Not persisted/);
  view(b);
  assert.equal(await focusPreviousSession('other'), false, 'a different task cannot inherit a shortcut');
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
  tmux('kill-session', '-t', a.name);
  launch(a.name);
  assert.equal(await focusPreviousSession(b.id), false, 'a reused session name cannot inherit the original pane');
  assert.equal(clients(), b.name);
  const c = launch('hud-c');
  assert.ok(await focusSession(c.name, c.id, b.id));
  view(c);
  assert.ok(await focusSession(b.name, b.id));
  assert.equal(clients(), b.name);
  assert.equal(previous(b.name), '', 'an unbound source clears the older return address');
  console.log('test-previous-session: PASS');
} finally {
  client?.kill();
  try { tmux('kill-server'); } finally { fs.rmSync(root, { recursive: true }); }
}
