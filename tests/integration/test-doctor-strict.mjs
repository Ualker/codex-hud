import { stopTmux } from '../helpers/stop-tmux.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../..', import.meta.url));
const root = fs.realpathSync(fs.mkdtempSync('/tmp/hud-strict-'));
const dir = name => fs.mkdirSync(path.join(root, name), { recursive: true, mode: 0o700 });
const bin = dir('bin'), checkout = dir('hud checkout 测试');
const env = { HOME: dir('home'), TMPDIR: dir('tmp'), TMUX_TMPDIR: dir('socket'), TERM: 'xterm-256color',
  SHELL: '/bin/sh', LC_ALL: 'C.UTF-8', PATH: bin + path.delimiter + process.env.PATH, CODEX_HUD_LOG_FILE: 'off' };
const opts = { cwd: root, env, encoding: 'utf8', stdio: 'pipe', timeout: 15000 };
const tmux = (...args) => execFileSync('tmux', args, opts).trim();
const set = (name, key, value) => tmux('set-option', '-t', name, '@codex_hud_' + key, value);
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64');
const pid = pane => Number(tmux('display-message', '-pt', pane, '#{pane_pid}'));
const command = (...args) => spawnSync(path.join(checkout, 'bin/codex-hud'), ['--doctor', ...args], opts);
function strict(expected = [], reverse = false) {
  const result = command(...(reverse ? ['--json', '--strict'] : ['--strict', '--json']));
  assert.equal(result.status, expected.length ? 1 : 0, result.stderr + result.stdout);
  const value = JSON.parse(result.stdout).strict;
  assert.equal(value.ok, !expected.length);
  for (const code of expected) assert.ok(value.issues.some(i => i.code === code), code + ' ' + JSON.stringify(value));
  return value;
}

try {
  for (const file of ['bin', 'scripts', 'src', 'dist', 'package.json', 'package-lock.json', 'tsconfig.json', '.npmrc']) {
    const from = path.join(repo, file);
    if (fs.existsSync(from)) fs.cpSync(from, path.join(checkout, file), { recursive: true });
  }
  fs.symlinkSync(path.join(repo, 'node_modules'), path.join(checkout, 'node_modules'), 'dir');
  fs.writeFileSync(path.join(bin, 'codex'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const plain = command('--json');
  assert.equal(plain.status, 0);
  const { hud, namespace, strict: absent } = JSON.parse(plain.stdout);
  assert.equal(absent, undefined);
  assert.equal(strict(['no-huds']).checked, 0, 'a deployment check requires a live target');
  for (const args of [['--strict', '--watch'], ['--watch', '--strict'], ['--strict', '--strict'],
    ['--strict', '--json', 'extra'], ['--json', '--strict', '--watch']]) {
    const result = command(...args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Usage/);
  }

  const entry = path.join(checkout, 'dist/index.js');
  function launch(name, target = entry) {
    const main = tmux('-f', '/dev/null', 'new-session', '-d', '-P', '-F', '#{pane_id}', '-x', '120', '-y', '30',
      '-s', name, 'exec sleep 180');
    // A real renderer without CODEX_HUD_TMUX_SESSION leaves the diagnostic
    // options to this fixture so inconsistent and old publications are stable.
    const pane = tmux('split-window', '-d', '-t', main, '-P', '-F', '#{pane_id}', process.execPath, target);
    return { name, main, pane, pid: pid(pane) };
  }
  const a = launch('codex-hud-strict-a'), b = launch('codex-hud-strict-b');
  function publish(s, fields = {}, binding = {}, advertisement = {}) {
    const thread = { sessionId: 'same-thread', paneId: s.main, lastCheckAt: Date.now(), error: null, ...binding };
    for (const [key, value] of Object.entries({
      root: checkout, namespace, pane: s.pane, main_pane: s.main,
      diagnostics: encode({ pid: s.pid, mainPane: s.main, namespace, updatedAt: new Date(),
        build: { root: checkout, id: hud.buildId }, binding: thread, ...fields }),
      bound: encode({ tmuxSession: s.name, namespace, ownerPid: s.pid, sessionId: thread.sessionId, ...advertisement }),
    })) set(s.name, key, value);
  }
  publish(a, { sqlite: { failures: 3, access: { failures: 4, consecutiveFailures: 0 } },
    collectors: { renderer: { status: 'fresh', errorSummary: 'resolved' } } });
  publish(b);
  tmux('-L', 'sibling', '-f', '/dev/null', 'new-session', '-d', '-s', 'other', process.execPath, entry);
  const other = dir('foreign');
  const foreignEntry = path.join(other, 'dist/index.js');
  fs.mkdirSync(path.dirname(foreignEntry));
  fs.writeFileSync(foreignEntry, 'setTimeout(() => {}, 180000);');
  const foreign = launch('another-checkout', foreignEntry);
  publish(foreign, { build: { root: other } });
  set(foreign.name, 'root', other);
  // A final asynchronous diagnostic from a retiring renderer must not make
  // the preserved main session a deployment target again.
  const retired = 'codex-hud-retired';
  tmux('new-session', '-d', '-s', retired, 'exec sleep 180');
  set(retired, 'unmanaged', '1');
  set(retired, 'diagnostics', encode({ namespace, build: { root: checkout } }));
  assert.equal(strict([], true).checked, 2, 'two clients of the same thread are valid');
  publish(b, {}, { sessionId: null, source: 'session-ready', awaitingSessionId: true }, { freshPrompt: true });
  const text = command('--strict');
  assert.equal(text.status, 0, text.stdout + text.stderr);
  assert.match(text.stdout, /passed.*2 HUDs/);
  publish(a, {}, { reliability: 'pending', waitingReason: 'Catching up on connection history' });
  strict(['binding-pending']);

  // Stale freshPrompt publications cannot override an explicit loss of
  // ownership. On Linux, all three generations come from /proc, not ps.
  publish(a, {}, { tuiPid: pid(a.main), tuiStartedAt: 1, daemonProcessUuid: 'pid:2147483647:gone',
    daemonConnectionId: 2 }, { ownerStartedAt: 1 });
  publish(b, {}, { sessionId: null, source: 'unbound', awaitingSessionId: false,
    waitingReason: 'Waiting for confirmed connection ownership' }, { freshPrompt: true });
  strict(['client-generation', 'binding-generation', 'daemon-unverified', 'unbound']);
  publish(a, {}, { daemonProcessUuid: 'pid:' + pid(a.main) + ':live', daemonConnectionId: 1, daemonStartedAt: 1 });
  publish(b, {}, { sessionId: null, source: 'unbound', awaitingSessionId: false }, { freshPrompt: true });
  strict(['daemon-generation', 'unbound']);

  // A live renderer can publish a fresh status while the binder has stalled
  // or its reported TUI no longer exists in the process table.
  publish(a, {}, { lastCheckAt: Date.now() - 86_400_000, publicationPending: true });
  publish(b, {}, { tuiPid: 2_147_483_647 });
  strict(['binding-stale', 'binding-publication', 'client-unverified']);
  publish(a, {}, { tuiPid: pid(a.main) });
  publish(b);
  assert.equal(strict().checked, 2, 'a live, correctly mapped client remains valid');

  // A live PID or valid pane ID alone must never certify a renderer.
  const ps = path.join(bin, 'ps');
  fs.writeFileSync(ps, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  assert.equal(strict(['process-scan-unavailable']).processScan, false);
  assert.equal(command('--json').status, 0);
  fs.writeFileSync(ps, '#!/bin/sh\necho "' + a.pid + ' 1 sleep 60"\n');
  assert.equal(strict(['renderer-unverified']).processScan, true);
  fs.unlinkSync(ps);
  publish(b, { pid: a.pid }, {}, { ownerPid: a.pid });
  strict(['renderer-owner', 'identity-conflict']);

  publish(a, { build: { root: checkout, id: '0'.repeat(64) }, sqlite: { access: { consecutiveFailures: 2 } } },
    { daemonProcessUuid: 'shared', daemonConnectionId: 1 });
  publish(b, { build: { root: checkout, mtimeMs: 1234 } },
    { daemonProcessUuid: 'shared', daemonConnectionId: 1, error: 'failure' }, { ownerPid: a.pid });
  strict(['build-outdated', 'build-unknown', 'identity-conflict', 'sqlite-unavailable', 'binding-error', 'binding-owner']);
  assert.equal(command('--json').status, 0, 'ordinary reports still succeed with unhealthy panes');

  publish(a, { updatedAt: new Date(0) });
  publish(b, { mainPane: a.main }, { sessionId: null });
  strict(['stale', 'binding-pane', 'unbound']);
  publish(a);
  publish(b, { collectors: { rollout: { status: 'error' } } }, { tuiPid: pid(a.main) }, { codexExited: true });
  strict(['codex-exited', 'client-owner', 'collector-error']);
  publish(b, { namespace: 'another' }, {}, { namespace: 'another' });
  strict(['namespace-mismatch']);
  set(b.name, 'namespace', 'another');
  assert.equal(strict().checked, 1, 'an unambiguous foreign account is outside the deployment');

  publish(b, { build: { root: other } });
  set(b.name, 'root', other);
  set(b.name, 'main_pane', a.main);
  strict(['checkout-mismatch', 'main-pane']);
  publish(b);
  const orphan = launch('unregistered');
  const unregistered = strict(['renderer-unregistered']);
  assert.ok(unregistered.issues.some(i => i.pane === orphan.pane));
  tmux('kill-session', '-t', orphan.name);

  // Changing sources alone does not alter the process identity.
  fs.appendFileSync(path.join(checkout, 'src/index.ts'), '\n// not built\n');
  const pending = strict(['build-pending']);
  assert.ok(!pending.issues.some(i => i.code === 'build-outdated'));
  fs.copyFileSync(path.join(repo, 'src/index.ts'), path.join(checkout, 'src/index.ts'));

  tmux('set-option', '-p', '-t', a.pane, 'remain-on-exit', 'on');
  tmux('respawn-pane', '-k', '-t', a.pane, 'exit 1');
  for (let i = 0; i < 100 && tmux('display-message', '-pt', a.pane, '#{pane_dead}') !== '1'; i++) {
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  set(b.name, 'pane', '%999999');
  strict(['dead-pane', 'hud-missing']);
  assert.equal(pid(a.main) > 0 && pid(b.main) > 0, true);
  fs.unlinkSync(path.join(checkout, 'node_modules'));
  strict(['dependencies']);
  // An older doctor can ignore --strict and print a successful ordinary report.
  const doctor = path.join(checkout, 'dist/doctor.js');
  fs.writeFileSync(doctor, 'console.log(JSON.stringify({ schemaVersion: 1 }));');
  strict(['doctor-unavailable']);
  assert.equal(command('--strict').status, 1);
  fs.copyFileSync(path.join(repo, 'dist/doctor.js'), doctor);
  fs.unlinkSync(path.join(checkout, 'dist/utils/strict-doctor.js'));
  strict(['doctor-unavailable']);
} finally {
  await stopTmux(env.TMUX_TMPDIR, 'sibling');
  await stopTmux(env.TMUX_TMPDIR);
  fs.rmSync(root, { recursive: true, force: true });
}
console.log('test-doctor-strict: PASS');
