import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stopTmux } from '../helpers/stop-tmux.mjs';

const repo = fileURLToPath(new URL('../..', import.meta.url));
const wrapper = path.join(repo, 'bin/codex-hud');
// A TMPDIR inside the checkout would let the intentionally broken copy
// resolve dependencies from the parent node_modules and hide the failure.
const root = fs.realpathSync(fs.mkdtempSync('/tmp/hud-doctor-'));
const home = path.join(root, 'home');
const env = {
  HOME: home, SHELL: '/bin/zsh', TERM: 'xterm-256color',
  PATH: path.join(root, 'bin') + path.delimiter + process.env.PATH,
  TMUX_TMPDIR: path.join(root, 'tmux'), TMPDIR: path.join(root, 'tmp'), XDG_STATE_HOME: path.join(root, 'state'),
};
for (const dir of [home, env.TMUX_TMPDIR, env.TMPDIR, path.join(root, 'bin')]) fs.mkdirSync(dir);
const rc = path.join(home, '.zshrc');
const configureAlias = target => fs.writeFileSync(rc, execFileSync('bash', ['-c',
  'source "$1"; managed_alias_line codex-hud "$2" zsh "# codex-hud alias"', 'fixture',
  path.join(repo, 'scripts/shell-rc.sh'), target], { env }));
fs.writeFileSync(path.join(root, 'bin/codex'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
const tmux = (...args) => execFileSync('tmux', args, { env, cwd: root, stdio: 'pipe' });
function doctor(args = [], overrides = {}, program = wrapper) {
  const result = spawnSync(program, ['--doctor', ...args], { cwd: root, env: { ...env, ...overrides }, encoding: 'utf8', timeout: 12000 });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout, text: result.stdout + result.stderr };
}
let serverStarted = false;
try {
  fs.writeFileSync(rc, '# codex-hud alias\n');
  const markerOnly = doctor();
  assert.equal(markerOnly.status, 1, markerOnly.text);
  assert.match(markerOnly.text, /alias is missing or targets another checkout/);
  configureAlias(wrapper);
  const fresh = doctor();
  assert.equal(fresh.status, 0, fresh.text);
  assert.match(fresh.text, /Self-check passed/);

  const copy = path.join(root, 'codex-hud');
  fs.mkdirSync(copy);
  for (const entry of ['bin', 'scripts', 'dist', 'src', 'tsconfig.json', 'package.json', 'package-lock.json', '.npmrc']) {
    const from = path.join(repo, entry);
    if (fs.existsSync(from)) fs.cpSync(from, path.join(copy, entry), { recursive: true });
  }
  fs.symlinkSync(path.join(repo, 'node_modules'), path.join(copy, 'node_modules'), 'dir');
  const check = (args = []) => doctor(args, {}, path.join(copy, 'bin/codex-hud'));
  const build = () => JSON.parse(check(['--json']).stdout).hud;
  assert.match(check().text, /alias is missing or targets another checkout/);
  configureAlias(path.join(copy, 'bin/codex-hud'));
  fs.unlinkSync(path.join(copy, 'node_modules'));
  const missing = check();
  assert.equal(missing.status, 1, missing.text);
  assert.match(missing.text, /Cannot load HUD dependencies/);
  const broken = JSON.parse(check(['--json']).stdout);
  assert.equal(broken.hud.buildPending, false);
  assert.ok(broken.errors.some(message => message.includes('Cannot load HUD dependencies')));
  fs.symlinkSync(path.join(repo, 'node_modules'), path.join(copy, 'node_modules'), 'dir');
  const source = path.join(copy, 'src/index.ts');
  const future = new Date(Date.now() + 60_000);
  fs.utimesSync(source, future, future);
  assert.match(check().text, /HUD build output is current/, 'source timestamps do not invalidate unchanged code');
  const before = build();
  assert.equal(before.buildPending, false);
  fs.appendFileSync(source, '\n// changed after checkout\n');
  fs.utimesSync(source, new Date(0), new Date(0));
  const outdated = check();
  assert.equal(outdated.status, 1, outdated.text);
  assert.match(outdated.text, /HUD build output is stale/, 'older timestamps do not mask changed code');
  const after = build();
  assert.equal(after.buildPending, true);
  assert.equal(after.buildId, before.buildId, 'pending edits do not change the installed runtime');
  configureAlias(wrapper);
  assert.match(fresh.text, /No HUD diagnostics logged/);
  const freshJson = JSON.parse(doctor(['--json']).stdout);
  assert.deepEqual(freshJson.errors, [], 'a stopped tmux server is healthy in JSON mode too');
  assert.deepEqual(freshJson.panes, []);
  const watched = doctor(['--watch', '1']);
  assert.equal(watched.status, 0, watched.text);
  assert.match(watched.stdout, /0\/0 fresh.*baseline\n.*no comparable new samples/);
  for (const args of [['--watch', '0'], ['--watch', 'abc'], ['--watch', '1', '--json'], ['--watch', '--json'],
    ['--share', '--json'], ['--json', '--share'], ['--strict', '--share'], ['--share', '--watch']]) {
    const invalid = doctor(args);
    assert.notEqual(invalid.status, 0);
    assert.match(invalid.text, /Usage/);
  }
  assert.equal(fs.existsSync(path.join(home, '.codex')), false, 'first-run data roots remain uncreated');
  const fallback = path.join(env.TMPDIR, 'codex-hud-' + process.getuid(), 'hud.log');
  for (const dir of [path.join(home, 'Library'), env.XDG_STATE_HOME, path.dirname(fallback)]) {
    assert.equal(fs.existsSync(dir), false, 'inspection must not create log directories');
  }
  const blockedBin = path.join(root, 'blocked-bin');
  fs.mkdirSync(blockedBin);
  fs.writeFileSync(path.join(blockedBin, 'tmux'), `#!/bin/sh
case "$*" in
  *-V) echo 'tmux 3.2' ;;
  *) echo 'error connecting to socket (Permission denied)' >&2; exit 1 ;;
esac
`, { mode: 0o755 });
  const denied = doctor([], { PATH: blockedBin + path.delimiter + env.PATH });
  assert.equal(denied.status, 1, denied.text);
  assert.match(denied.text, /Permission denied/);
  assert.match(denied.text, /No HUD diagnostics logged/);
  const deniedJson = JSON.parse(doctor(['--json'], { PATH: blockedBin + path.delimiter + env.PATH }).stdout);
  assert.ok(deniedJson.errors.some(message => message.includes('Permission denied')));

  const exitedBin = path.join(root, 'exited-bin');
  fs.mkdirSync(exitedBin);
  const deadPane = ['$1', 'codex-hud-quiet task', '', '', '', '%8', '%9', '%9', '1', '', '', '', '', '', '', '24', '', '', '/tmp/fixture/socket'].join('\t');
  fs.writeFileSync(path.join(exitedBin, 'tmux'), `#!/bin/sh
case "$*" in
  *-V) echo 'tmux 3.8' ;;
  *) echo '${deadPane}' ;;
esac
`, { mode: 0o755 });
  const exited = JSON.parse(doctor(['--json'], { PATH: exitedBin + path.delimiter + env.PATH }).stdout);
  assert.equal(exited.panes[0]?.diagnosticsStatus, 'dead-pane', 'tmux 3.8 clears pane_pid on exit');
  assert.equal(exited.panes[0].tmuxSession, 'codex-hud-quiet task');
  assert.equal(exited.summary.fresh, 0);

  // The alias checks model zsh even when this host lacks /bin/zsh or the
  // fixture user has no login shell. Give tmux the executable directly.
  tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'fixture', '/bin/sh', '-c', 'exec sleep 60');
  serverStarted = true;
  tmux('set-window-option', '-g', 'pane-base-index', '2');
  assert.match(doctor().text, /pane-base-index=2/);
  const healthy = JSON.parse(doctor(['--json']).stdout);
  assert.deepEqual(healthy.errors, []);
  assert.equal(healthy.codexHome, path.join(home, '.codex'));
  assert.equal(healthy.sessionsDir, path.join(home, '.codex', 'sessions'));
  const pane = tmux('display-message', '-p', '-t', 'fixture', '#{pane_id}').toString().trim();
  const panePid = Number(tmux('display-message', '-p', '-t', pane, '#{pane_pid}'));
  tmux('set-option', '-t', 'fixture', '@codex_hud_pane', pane);
  const diagnostics = (fields) => {
    const value = { pid: process.pid, parentPid: process.ppid, namespace: healthy.namespace,
      updatedAt: new Date().toISOString(), ...fields };
    tmux('set-option', '-t', 'fixture', '@codex_hud_diagnostics', Buffer.from(JSON.stringify(value)).toString('base64'));
    return JSON.parse(doctor(['--json']).stdout).panes.find(item => item.pane === pane);
  };
  const changed = diagnostics({});
  assert.equal(changed.diagnosticsFresh, false, 'a different live process cannot certify a reused pane');
  assert.equal(changed.diagnosticsStatus, 'pane-changed');
  const stale = diagnostics({ pid: panePid, updatedAt: new Date(Date.now() - 60000).toISOString() });
  assert.equal(stale.diagnosticsStatus, 'stale');
  assert.ok(stale.diagnosticsAgeMs >= 60000);
  assert.equal(JSON.parse(doctor(['--json']).stdout).summary.fresh, 0, 'exclude retained samples from stale renderers');
  assert.match(healthy.hud.buildId, /^[0-9a-f]{64}$/);
  const legacy = { pid: panePid, build: { root: healthy.hud.root, mtimeMs: 123 } };
  assert.equal(diagnostics(legacy).buildStatus, 'unknown', 'a timestamp alone cannot identify executable code');
  assert.equal(diagnostics({ ...legacy, build: { ...legacy.build, id: healthy.hud.buildId } }).buildStatus, 'current');
  const runtime = diagnostics({
    pid: panePid, build: { root: healthy.hud.root, id: '0'.repeat(64) }, binding: { sessionId: 'self' },
    cadence: { idleReason: 'deep-idle' },
    resources: { rssBytes: 1024 * 1024, sqliteWorker: { active: true, cpuMs: 18 },
      refresh: { cadence: 12, collector: 1, resize: 0, interaction: 1, binding: 0, detector: 0,
        coalesced: 7, skippedFrames: 4, paintedRows: 30, syncOpens: 10, syncReadBytes: 128,
        maxTickDelayMs: 12, PRIVATE_REASON: 42 } }, probes: {
      psStart: { count: 2, totalMs: 1200, maxMs: 900 }, PRIVATE_PROBE: { count: 1, totalMs: 999 },
    },
    collectors: { PRIVATE_NAME: { status: 'error', errorSummary: 'PRIVATE_DETAIL' }, git: { status: 'fresh' } },
    sqlite: { statements: 10, failures: 1, overBudget: 0, recent: { slowQueries: { PRIVATE_SQL: 10 } } },
    rollout: '/private/PRIVATE_PATH',
  });
  assert.equal(runtime.buildStatus, 'outdated');
  const measured = JSON.parse(doctor(['--json']).stdout);
  const live = measured.summary;
  assert.equal(live.builds.outdated, 1);
  assert.equal(live.bound, 1);
  const memory = measured.panes.find(p => p.pane === pane);
  assert.equal(live.rssBytes, memory.rssBytes);
  if (memory.rssSource === 'smaps_rollup') {
    assert.equal(process.platform, 'linux');
    assert.equal(live.kernelSamples, 1);
    assert.ok(live.rssBytes > 0);
  } else {
    assert.equal(memory.rssSource, 'node');
    assert.equal(live.rssBytes, 1024 * 1024);
  }
  const shared = doctor(['--share']);
  assert.equal(shared.status, 0, shared.text);
  const compact = JSON.parse(shared.stdout);
  assert.equal(compact.sessions.bound, 1);
  if (compact.resources.kernelSamples) assert.ok(compact.resources.rssBytes > 0);
  else assert.equal(compact.resources.rssBytes, 1024 * 1024);
  assert.equal(compact.resources.sqliteWorkers, 1);
  assert.equal(compact.resources.cpuTotals.workerMs, 18);
  assert.equal(compact.resources.groups['deep-idle'].count, 1);
  assert.equal(compact.resources.refresh.skippedFrames, 4);
  assert.equal(compact.resources.tickDelay.maxMs, 12);
  assert.equal(compact.probes.psStart.count, 2);
  assert.equal(compact.sqlite.failures, 1);
  assert.deepEqual(compact.collectors, { fresh: 1, pending: 0, stale: 0, error: 1 });
  for (const fragment of ['PRIVATE_', 'fixture', 'self', root, repo, healthy.namespace, 'tmuxSession', 'panes']) {
    assert.ok(!shared.text.includes(fragment), 'redacted report leaked ' + fragment);
  }
  const deniedReport = doctor(['--share'], { PATH: blockedBin + path.delimiter + env.PATH });
  assert.ok(JSON.parse(deniedReport.stdout).errorCount >= 1);
  assert.doesNotMatch(deniedReport.text, /Permission denied/);
  const diagnosticText = doctor().text;
  assert.match(diagnosticText, /psStart 2x 600\/900/);
  assert.match(diagnosticText, /--reload --all-dirs --outdated --dry-run/);
  tmux('set-option', '-u', '-t', 'fixture', '@codex_hud_pane');

  for (const [variable, field] of [['CODEX_HOME', 'codexHome'], ['CODEX_SESSIONS_PATH', 'sessionsDir']]) {
    const missing = { [variable]: path.join(root, 'missing') };
    const text = doctor([], missing);
    assert.equal(text.status, 1, text.text);
    assert.match(text.text, /Self-check found/);
    const machine = doctor(['--json'], missing);
    assert.equal(machine.status, 0, 'completed JSON reports expose check failures in errors[]');
    const report = JSON.parse(machine.stdout);
    assert.equal(report[field], null);
    const error = report.errors.find(message => message.includes(variable));
    assert.ok(error && text.text.includes(error), variable + ' failure agrees across formats');
  }
  const missingBoth = doctor([], { CODEX_HOME: path.join(root, 'missing-home'), CODEX_SESSIONS_PATH: path.join(root, 'missing-sessions') });
  assert.equal(missingBoth.status, 1);
  assert.match(missingBoth.text, /Self-check found 2 issue/);

  // Force the real writer past both preferred directories, on macOS and Linux.
  fs.writeFileSync(path.join(home, 'Library'), 'not a directory');
  fs.writeFileSync(env.XDG_STATE_HOME, 'not a directory');
  const beforeWriting = doctor();
  assert.match(beforeWriting.text, /No HUD diagnostics logged\r?$/m);
  assert.equal(fs.existsSync(path.dirname(fallback)), false);
  const writer = new URL('../../dist/utils/hud-log.js', import.meta.url).href;
  execFileSync(process.execPath, ['--input-type=module', '-e',
    `import { logHudError } from ${JSON.stringify(writer)}; for (let i=1; i<=7; i++) logHudError('fixture', 'diagnostic-' + i);`],
  { cwd: root, env, stdio: 'pipe' });
  assert.equal(fs.existsSync(fallback), true);
  fs.chmodSync(fallback, 0o644);
  fs.chmodSync(path.dirname(fallback), 0o755);
  const withHistory = doctor();
  assert.equal(withHistory.status, 0, withHistory.text);
  assert.ok(withHistory.text.includes(fallback));
  assert.doesNotMatch(withHistory.text, /diagnostic-[12]/);
  assert.match(withHistory.text, /diagnostic-3/);
  assert.match(withHistory.text, /diagnostic-7/);
  assert.equal(fs.statSync(fallback).mode & 0o777, 0o644);
  assert.equal(fs.statSync(path.dirname(fallback)).mode & 0o777, 0o755);
  assert.match(doctor([], { CODEX_HUD_LOG_FILE: 'OFF' }).text, /logging is disabled/);
  fs.writeFileSync(path.join(copy, 'dist/doctor.js'), "console.log('sensitive legacy report');\n");
  const legacyShare = check(['--share']);
  assert.equal(legacyShare.status, 1);
  assert.equal(legacyShare.stdout, '', 'never invoke a legacy doctor that ignores --share');
  console.log('test-doctor-paths: PASS');
} finally {
  if (serverStarted) await stopTmux(env.TMUX_TMPDIR);
  fs.rmSync(root, { recursive: true, force: true });
}
