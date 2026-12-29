import { stopTmux } from '../helpers/stop-tmux.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { getCodexDataNamespace } from '../../dist/utils/codex-path.js';

const root = fs.realpathSync(fs.mkdtempSync('/tmp/hud-attention-'));
const codex = path.join(root, '.codex');
const repo = fileURLToPath(new URL('../..', import.meta.url));
const env = { HOME: root, PATH: process.env.PATH, CODEX_HOME: codex, TMUX_TMPDIR: root, TERM: 'xterm-256color' };
for (const sub of ['sessions', 'shell_snapshots']) fs.mkdirSync(path.join(codex, sub), { recursive: true });
const namespace = getCodexDataNamespace(env);
const tmux = (...args) => execFileSync('tmux', args, { env, cwd: root, encoding: 'utf8', timeout: 5000 }).trimEnd();
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64');
async function waitFor(check, msg) {
  const until = Date.now() + 16000;
  do {
    if (check()) return;
    await delay(80);
  } while (Date.now() < until);
  assert.fail(msg);
}

try {
  const peer = tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'review-peer', '-P', '-F', '#{pane_id}', 'exec sleep 90');
  const pid = Number(tmux('display-message', '-p', '-t', peer, '#{pane_pid}'));
  tmux('set-option', '-t', peer, '@codex_hud_pane', peer);
  const id = '12121212-0000-7000-8000-000000000002';
  const date = new Date();
  const dir = path.join(codex, 'sessions', String(date.getFullYear()), String(date.getMonth()+1).padStart(2,'0'), String(date.getDate()).padStart(2,'0'));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'rollout-' + date.toISOString().slice(0, 19).replaceAll(':', '-') + '-' + id + '.jsonl');
  const event = (type, payload) => JSON.stringify({ type, payload, timestamp: date.toISOString() }) + '\n';
  fs.writeFileSync(file, event('session_meta', { id, cwd: path.join(root, 'other'), source: 'cli' }) +
    event('event_msg', { type: 'task_started', turn_id: 'turn' }) +
    event('response_item', { type: 'function_call', name: 'exec_command', call_id: 'foo', arguments: '{}' }));
  tmux('set-option', '-t', peer, '@codex_hud_bound', encode({ namespace, sessionId: id, tmuxSession: 'review-peer',
    ownerPid: pid, approvalNeeded: true, cwd: path.join(root, 'other'), rolloutPath: file }));
  tmux('set-option', '-t', peer, '@codex_hud_attention', encode({ namespace, id, kind: 'approvals', pid, at: Date.now() }));
  const history = '12121212-0000-7000-8000-000000000003';
  fs.writeFileSync(file.replace(id, history), event('session_meta', { id: history, cwd: path.join(root, 'archive'), source: 'cli' }) +
    event('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Offline history' }] }) +
    event('event_msg', { type: 'task_complete', turn_id: 'old', error: { message: 'failure' } }));

  const main = tmux('new-session', '-d', '-s', 'review-local', '-x', '124', '-y', '28', '-P', '-F', '#{pane_id}', 'exec sleep 90');
  const hud = tmux('split-window', '-v', '-d', '-l', '10', '-t', main, '-P', '-F', '#{pane_id}',
    'env', 'CODEX_HUD_TMUX_SESSION=review-local', 'CODEX_HUD_LABEL=Viewer', 'CODEX_HUD_HEIGHT_FIT=0', 'CODEX_HUD_CWD=' + root,
    process.execPath, path.join(repo, 'dist/index.js'));
  tmux('set-option', '-t', main, '@codex_hud_main_pane', main);
  tmux('set-option', '-t', main, '@codex_hud_pane', hud);
  const capture = () => tmux('capture-pane', '-p', '-t', hud);
  await waitFor(() => /Other sessions .*1 approval/.test(capture()), 'a fresh online peer is visible in single mode');
  const diagnostic = JSON.parse(Buffer.from(tmux('show-option', '-qv', '-t', hud, '@codex_hud_diagnostics'), 'base64'));
  assert.equal(diagnostic.overview.parserCount, 0);
  assert.equal(diagnostic.overview.sessionCount, 0, 'single mode did not collect a full overview');
  assert.equal(diagnostic.resources.subscriptions.overviewRollouts, 0);
  assert.ok(diagnostic.resources.rssBytes > 0);
  assert.equal(diagnostic.build.mtimeMs, fs.statSync(path.join(repo, 'dist/index.js')).mtimeMs);
  const row = capture().split('\n').findIndex(line => line.includes('Other sessions')) + 1;
  tmux('send-keys', '-l', '-t', hud, '\x1b[<0;2;' + row + 'M');
  await waitFor(() => /Peer attention 1/.test(capture()) && /Approval/.test(capture()), 'click shows actionable approval');
  assert.doesNotMatch(capture(), /Offline history/, 'the temporary view matches the online-only summary');
  const saved = () => JSON.parse(Buffer.from(tmux('show-option', '-qv', '-t', hud, '@codex_hud_ui'), 'base64')).preferences;
  assert.equal(saved().mode, 'single', 'the shortcut is not saved as an overview launch');
  assert.equal(saved().filter, 'all');
  tmux('send-keys', '-t', hud, '0', 'C-t');
  await waitFor(() => capture().includes('Viewer') && saved().mode === 'single' && saved().filter === 'all', 'returned to single view');
  tmux('send-keys', '-t', hud, 'f');
  await waitFor(() => /Peer attention 1/.test(capture()) && capture().includes('Approval'), 'f opens the same live issue');
  tmux('send-keys', '-t', hud, 'Escape');
  await waitFor(() => capture().includes('Viewer'), 'Esc closes the temporary view');
  tmux('send-keys', '-t', hud, 'C-t', 'f');
  await waitFor(() => saved().mode === 'overview' && saved().filter === 'attention' &&
    capture().includes('Offline history') && capture().includes('Approval'), 'ordinary overview f persists and also includes history');
  tmux('send-keys', '-t', hud, '/', 'offline', 'Enter');
  const restored = () => capture().includes('/offline') && capture().split('\n').some(row => row.includes('> ') && row.includes('Offline history'));
  await waitFor(restored, 'regular attention filter and query select a history row');
  tmux('send-keys', '-t', hud, 'C-t');
  await waitFor(() => saved().mode === 'single' && capture().includes('Viewer'), 'preserve ordinary overview state while hidden');
  tmux('send-keys', '-t', hud, 'f');
  await waitFor(() => capture().includes('Peer attention 1') && !capture().includes('/offline'), 'temporary view has its own query');
  assert.equal(saved().filter, 'attention');
  assert.equal(saved().mode, 'single');
  tmux('send-keys', '-t', hud, '/', 'review-peer', 'Enter');
  await waitFor(() => capture().includes('/review-peer') && capture().includes('Approval'), 'search within live peers');
  tmux('send-keys', '-t', hud, 'Escape');
  await waitFor(() => !capture().includes('/review-peer') && capture().includes('Peer attention'), 'first Esc clears only the peer query');
  tmux('send-keys', '-t', hud, 'f');
  await waitFor(() => capture().includes('Viewer'), 'a second f returns to single view');
  tmux('send-keys', '-t', hud, 'C-t');
  await waitFor(restored, 'the previous filter, query and selection survived the shortcut');
  tmux('send-keys', '-t', hud, 'Escape');
  await waitFor(() => saved().filter === 'attention' && capture().includes('Approval') && capture().includes('Offline history'),
    'clearing the normal search retains the normal filter');
  tmux('send-keys', '-t', hud, 'Escape');
  await waitFor(() => saved().filter === 'all' && saved().mode === 'overview', 'second Esc clears that filter');
  assert.equal(tmux('display-message', '-p', '-t', main, '#{pane_id}'), main);
} finally {
  await stopTmux(env.TMUX_TMPDIR);
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
}
console.log('test-peer-attention: PASS');
