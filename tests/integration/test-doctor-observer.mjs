import { stopTmux } from '../helpers/stop-tmux.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { currentBuildId } from '../../scripts/build-identity.mjs';
import { processTableStarts, readProcessTable, readProcStartTimes } from '../../dist/collectors/process-probes.js';
import { getCodexDataNamespace } from '../../dist/utils/codex-path.js';

const checkout = fs.realpathSync(fileURLToPath(new URL('../..', import.meta.url)));
const root = fs.realpathSync(fs.mkdtempSync('/tmp/hud-observer-'));
const dir = name => fs.mkdirSync(path.join(root, name), { recursive: true, mode: 0o700 });
const env = { HOME: dir('home'), TMUX_TMPDIR: dir('socket'), TMPDIR: dir('tmp'),
  TERM: 'xterm-256color', SHELL: '/bin/sh', PATH: root + path.delimiter + process.env.PATH };
const opts = { cwd: root, env, encoding: 'utf8', stdio: 'pipe', timeout: 15000 };
const tmux = (...args) => execFileSync('tmux', args, opts).trim();
const doctor = (args, issue) => {
  const result = spawnSync(path.join(checkout, 'bin/codex-hud'), ['--doctor', ...args], opts);
  assert.equal(result.status, issue ? 1 : 0, result.stderr + result.stdout);
  const report = JSON.parse(result.stdout);
  if (issue) assert.ok(report.strict.issues.some(i => i.code === issue), result.stdout);
  return report;
};
const strict = issue => doctor(['--strict', '--json'], issue);
const session = 'codex-hud-PRIVATE-observer';
const set = (name, value) => tmux('set-option', '-t', session, '@codex_hud_' + name, value);
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64');
const namespace = getCodexDataNamespace(env);
const entry = path.join(checkout, 'dist/index.js');

try {
  fs.writeFileSync(path.join(root, 'codex'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  // Run the actual Node argv in a real pane tree. Stop before importing the
  // app so it cannot repair the invalid registrations under test.
  fs.writeFileSync(path.join(root, 'hold.cjs'), `
    const fs = require('node:fs');
    fs.writeFileSync(process.env.READY + '.tmp', process.ppid + ' ' + process.pid);
    fs.renameSync(process.env.READY + '.tmp', process.env.READY + '.id');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 180000);
    process.exit(0);
  `);
  fs.writeFileSync(path.join(dir('project/dist'), 'index.js'), '');
  fs.writeFileSync(path.join(root, 'supervise'), `
    export NODE_OPTIONS=--require=./hold.cjs
    if [ "$READY" = owner ]; then
      READY=panel "$1" "$2" --panel &
      READY=project "$1" "$PWD/project/dist/index.js" &
    fi
    "$@" & wait
  `);
  const launch = (name, ...args) => tmux(...args, '-d', '-c', root, '-P', '-F', '#{pane_id}',
    'bash', '-c', 'export READY=$1; shift; bash ./supervise "$@" & wait', 'main', name, process.execPath, entry, '--observe');
  async function identity(name) {
    const file = path.join(root, name + '.id');
    for (let i = 0; i < 200 && !fs.existsSync(file); i++) await delay(20);
    const [parentPid, pid] = fs.readFileSync(file, 'utf8').trim().split(' ').map(Number);
    await readProcessTable();
    const starts = readProcStartTimes([String(pid)]) ?? (await processTableStarts()).births;
    const ownerStartedAt = starts.get(String(pid));
    assert.ok(ownerStartedAt > 0);
    return { parentPid, pid, ownerStartedAt };
  }
  const main = launch('owner', '-f', '/dev/null', 'new-session', '-s', session);
  const mainPid = Number(tmux('display-message', '-pt', main, '#{pane_pid}'));
  const owner = await identity('owner');
  const panel = await identity('panel');
  const project = await identity('project');
  const supervisor = pid => tmux('set-option', '-p', '-t', main, '@codex_hud_supervisor', String(pid));
  supervisor(owner.parentPid);
  for (const [name, value] of Object.entries({ layout: 'native', root: checkout, namespace, main_pane: main })) set(name, value);
  const build = { root: checkout, id: currentBuildId(checkout) };
  const publish = ({ pid, parentPid, ownerStartedAt } = owner, extra = {}) => {
    const sessionId = 'PRIVATE-thread';
    set('diagnostics', encode({ schemaVersion: 1, namespace, role: 'observer', mainPid, mainPane: main,
      pid, parentPid, build, updatedAt: new Date(), binding: { sessionId, paneId: main, lastCheckAt: Date.now() }, ...extra }));
    set('bound', encode({ namespace, tmuxSession: session, sessionId, ownerPid: pid, ownerStartedAt }));
  };
  publish();
  assert.equal(strict().strict.checked, 1, 'one observer is sufficient without a companion pane');
  const extra = tmux('split-window', '-b', '-d', '-t', main, '-P', '-F', '#{pane_id}', 'exec sleep 180');
  tmux('set-option', '-p', '-t', extra, '@codex_hud_diagnostics', encode({ role: 'stale' }));
  const report = strict();
  assert.deepEqual(report.panes.map(p => p.pane), [main], 'an earlier user split must not override the main registration');
  assert.equal(report.summary.fresh, 1);
  const shared = doctor(['--share']);
  const version = JSON.parse(fs.readFileSync(path.join(checkout, 'package.json'), 'utf8')).version;
  for (const hud of [report.hud, shared]) {
    assert.equal(hud.version, version);
    assert.equal(hud.buildVersion, version);
    assert.equal(hud.buildPending, false);
  }
  assert.equal(shared.sessions.fresh, 1);
  for (const key of ['PRIVATE', 'mainPid', 'parentPid', 'ownerStartedAt', namespace, checkout]) {
    assert.ok(!JSON.stringify(shared).includes(key));
  }
  for (const imposter of [panel, project]) {
    assert.equal(imposter.parentPid, owner.parentPid);
    publish(imposter);
    strict('renderer-unverified');
  }
  publish(owner, { binding: { paneId: main, sessionId: 'PRIVATE-thread', lastCheckAt: Date.now(),
    tuiPid: panel.pid, tuiStartedAt: panel.ownerStartedAt } });
  strict('client-unverified');
  publish({ ...owner, ownerStartedAt: 1 });
  strict('binding-generation');
  assert.equal(doctor(['--share']).sessions.fresh, 0, 'a recycled process cannot contribute samples');
  publish({ ...owner, ownerStartedAt: undefined });
  strict('binding-generation');
  publish();
  set('bound', '');
  strict('binding-owner');
  publish(owner, { updatedAt: new Date(0) });
  strict('stale');
  publish(owner, { role: 'panel' });
  strict('pane-changed');
  publish(owner, { mainPid: mainPid + 1 });
  strict('pane-changed');
  publish();
  supervisor(mainPid);
  strict('pane-changed');
  supervisor(owner.parentPid);
  set('pane', extra);
  strict('pane-changed');
  set('pane', '');
  assert.equal(strict().strict.checked, 1);
  // A second observer in a different branch cannot replace the publisher
  // even with matching arguments, PID birth and supervisor metadata.
  launch('other', 'split-window', '-t', main);
  const other = await identity('other');
  strict('renderer-unregistered');
  supervisor(other.parentPid);
  publish(other);
  strict('renderer-owner');
} finally {
  await stopTmux(env.TMUX_TMPDIR);
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
}
console.log('test-doctor-observer: PASS');
