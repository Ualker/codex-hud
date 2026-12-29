import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { until, withNativeWrapper } from '../helpers/native-wrapper-fixture.mjs';
import { recordTuiStart } from '../helpers/attached-wrapper.mjs';
import { canonicalSessionMeta, taskStarted, writeRolloutFile } from '../helpers/agent-rollout-fixture.mjs';

await withNativeWrapper(async ({ env, checkout, dir, tmux, option, pane, snapshot, launch }) => {
  const here = dir('here'), there = dir('other 项目');
  const savedTools = dir("saved-private '路径"), callerTools = dir('caller-private');
  const foreign = dir('other installation');
  fs.cpSync(checkout, foreign, { recursive: true, verbatimSymlinks: true });
  const saved = {
    ...env, PATH: savedTools + path.delimiter + env.PATH, CODEX_HUD_NOTIFY_CMD: 'printf project-secret',
    CMUX_SOCKET_CAPABILITY: 'synthetic', CMUX_SOCKET_PASSWORD: 'synthetic', CMUX_SESSION_PLAN: 'synthetic',
    CODEX_HUD_LABEL: 'project-label', CODEX_HUD_TOOL_DETAILS: 'off', CODEX_HUD_TMUX_STYLE: 'blue-purple',
    CHOKIDAR_USEPOLLING: 'yes',
  };
  const caller = {
    ...env, PATH: callerTools + path.delimiter + env.PATH, CODEX_HUD_NOTIFY_CMD: 'printf caller-secret',
    CODEX_HUD_LABEL: 'sensitive-name', CODEX_HUD_TOOL_DETAILS: 'full',
  };
  const thread = '019f3333-3333-7333-8333-333333333333';
  const run = (args, expected = 0) => {
    const result = spawnSync(path.join(checkout, 'bin/codex-hud'), args, {
      cwd: here, env: caller, encoding: 'utf8', stdio: 'pipe', timeout: 45_000,
    });
    if (result.error) throw result.error;
    const output = result.stdout + result.stderr;
    assert.equal(result.status, expected, args.join(' ') + '\n' + output);
    assert.doesNotMatch(output, /caller-secret|project-secret|saved-private|caller-private|sensitive-name|project-label/);
    assert.ok(!output.includes(thread), 'a reload never prints a private thread ID');
    return output;
  };
  const set = (host, key, value) => tmux('set-option', '-t', host.session, '@codex_hud_' + key, value);
  const encoded = value => Buffer.from(JSON.stringify(value)).toString('base64');
  const owner = host => host.diagnostics().pid;
  const stable = ({ main, diagnostics }) => {
    const live = diagnostics();
    return {
      pane: pane(main, '#{pane_pid}|#{pane_dead}|#{window_panes}|#{@codex_hud_supervisor}|#{@codex_hud_channel}|#{session_attached}'),
      config: pane(main, '#{@codex_hud_root}|#{@codex_hud_node}|#{@codex_hud_path}|#{@codex_hud_settings}|#{@codex_hud_cwd}|#{@codex_hud_keys}'),
      pid: live.pid, build: live.build.id, thread: live.binding.sessionId,
    };
  };
  tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'bootstrap', 'exec sleep 180');
  for (const args of [['--kill', '--all-dirs'], ['--kill', '--outdated'], ['--panel', '--dry-run'],
    ['--reload', '--all', '--all-dirs'], ['--reload', '--target', 'bootstrap', '--all-dirs']]) run(args, 1);
  const a = await launch({ cwd: here, caller: saved });
  const b = await launch({ cwd: there, caller: saved });
  tmux('detach-client', '-s', '=' + b.session);
  const all = ['--reload', '--all-dirs'], filtered = [...all, '--outdated'];
  const target = host => ['--reload', '--target', host.session];

  // Move one ready prompt to a real, verified rollout before replacing its
  // observer. Other windows stay on their own independent fresh prompts.
  const home = path.join(env.HOME, '.codex');
  const timestamp = new Date().toISOString();
  writeRolloutFile(home, { sessionId: thread, relativeDir: timestamp.slice(0, 10).replaceAll('-', '/'),
    timestampLabel: timestamp.slice(0, 10) + 'T00-00-00', records: [
      canonicalSessionMeta({ id: thread, cwd: here, timestamp }),
      taskStarted({ timestamp, startedAt: Math.floor(Date.now() / 1000) }),
    ] });
  recordTuiStart(home, a.codex.pid, thread);
  await until(() => snapshot(a.session, 'bound')?.sessionId === thread &&
    a.diagnostics().binding.sessionId === thread, 'a fresh prompt must become a verified thread');

  // Merely touching the entry point is a no-op. Compile a second build
  // changing only a non-entry module and restore its original timestamp.
  const entry = path.join(checkout, 'dist/index.js');
  const future = new Date(Date.now() + 10_000);
  fs.utimesSync(entry, future, future);
  assert.match(run([...filtered, '--dry-run']), /0 would reload, 0 failed, 2 skipped/);
  const source = path.join(checkout, 'src/namespace.ts');
  const module = path.join(checkout, 'dist/namespace.js');
  const original = fs.statSync(module);
  const before = [a, b].map(stable);
  fs.appendFileSync(source, '\nexport const fixtureRevision = 2;\n');
  const pending = run([...filtered, '--dry-run']);
  assert.match(pending, /Build pending/);
  assert.match(pending, /0 would reload, 0 failed, 2 skipped/);
  assert.deepEqual([a, b].map(stable), before);
  assert.equal(fs.readFileSync(module, 'utf8').includes('fixtureRevision'), false);
  execFileSync(process.execPath, ['scripts/build.mjs'], { cwd: checkout, env, stdio: 'pipe', timeout: 30_000 });
  fs.utimesSync(module, original.atime, original.mtime);
  const c = await launch({ cwd: there, caller: saved });
  const d = await launch({ cwd: there, caller: saved, installation: foreign });
  const e = await launch({ cwd: here, caller: { ...saved, CODEX_HOME: dir('other-account') } });
  const hosts = [a, b, c, d, e];
  // A removed shortcut must disappear only from the sessions actually reloaded.
  for (const host of hosts) set(host, 'keys', 'HS');
  const state = () => hosts.map(stable);
  const initial = state();
  const current = c.diagnostics().build.id;
  assert.notEqual(a.diagnostics().build.id, current);
  assert.notEqual(option(a.session, 'namespace'), option(e.session, 'namespace'));
  assert.equal(run(['--list']).match(/HUD: observer outdated/g)?.length, 2);
  const preview = run([...filtered, '--dry-run']);
  assert.match(preview, /main %\d+ \| running [a-f0-9]{12} -> disk [a-f0-9]{12}/);
  const release = JSON.parse(fs.readFileSync(path.join(checkout, 'package.json'))).version;
  assert.ok(preview.includes('HUD v' + release + ' -> v' + release), 'different builds of the same release must still reload');
  assert.match(preview, /watcher polling .*notifications on .*Node v[\d.]+ \(preflight, unchanged\) \| PATH saved \(saved differs from caller\) \| settings unchanged/);
  assert.match(preview, /2 would reload, 0 failed, 3 skipped/);
  for (const host of [a, b]) assert.ok(preview.includes('Would reload ' + host.session + ' (build: outdated)'));
  assert.ok(preview.includes('Skipped ' + c.session + ' (build: current)'));
  for (const host of [d, e]) assert.ok(preview.includes('Skipped ' + host.session + ' (foreign checkout or Codex home)'));
  assert.match(run([...target(a), '--dry-run']), /PATH caller .*settings changed/);
  assert.match(run(['--reload', '--all', '--dry-run']), /1 would reload, 0 failed, 0 skipped/);
  assert.deepEqual(state(), initial, 'previews do not replace observers or rewrite saved context');

  const moved = dir('after resume');
  set(b, 'cwd', moved);
  assert.match(run(filtered), /2 succeeded, 0 failed, 3 skipped/);
  for (const [index, host] of [a, b].entries()) {
    const cwd = host === a ? here : moved;
    const observer = host.observer();
    assert.notEqual(observer.pid, before[index].pid);
    assert.equal(host.diagnostics().build.id, current);
    assert.equal(observer.cwd, cwd);
    assert.equal(observer.CODEX_HUD_CWD, cwd);
    assert.equal(observer.path, saved.PATH);
    assert.equal(observer.isolated, true);
    assert.equal(option(host.session, 'keys'), '-');
    for (const key of ['CODEX_HUD_LABEL', 'CODEX_HUD_TOOL_DETAILS', 'CODEX_HUD_TMUX_STYLE', 'CODEX_HUD_NOTIFY_CMD']) {
      assert.equal(observer[key], saved[key]);
    }
    assert.equal(snapshot(host.session, 'bound').sessionId, host === a ? thread : null);
    host.assertIntact();
  }
  assert.equal(pane(b.main, '#{session_attached}'), '0');
  assert.deepEqual([c, d, e].map(stable), initial.slice(2));
  const after = state();
  assert.doesNotMatch(run(['--list']), /HUD: observer outdated/);
  assert.match(run(filtered), /0 succeeded, 0 failed, 5 skipped/);
  assert.deepEqual(state(), after);

  // Do not infer an outdated build from a live observer with no build ID.
  const shim = path.join(callerTools, 'tmux');
  const real = path.join(env.PATH.split(path.delimiter)[0], 'tmux');
  function intercept(script, check) {
    fs.writeFileSync(shim, '#!/bin/sh\nset -eu\nreal="' + real + '"\n' + script + '\nexec "$real" "$@"\n', { mode: 0o755 });
    try { return check(); } finally { fs.unlinkSync(shim); }
  }
  // Publish each synthetic option and query it in the same private tmux
  // command queue, so periodic observer updates cannot race the inspection.
  function inspect(host, name, value, check) {
    const original = option(host.session, name);
    try {
      return intercept(`if [ "$1" = -u ] && [ "$2" = list-panes ] && [ "$3" = -s ]; then
        shift
        exec "$real" -u set-option -t ${host.main} @codex_hud_${name} ${encoded(value)} \\; "$@"
      fi`, check);
    } finally { set(host, name, original); }
  }
  const unknown = c.diagnostics();
  delete unknown.build.id;
  assert.match(inspect(c, 'diagnostics', unknown, () => run([...target(c), '--outdated'])), /build: unknown/);
  assert.equal(owner(c), unknown.pid);
  // An outdated observer with a conflicting publication is never eligible
  // for recovery, even when its last lookup reported a completely empty ID.
  const lost = a.diagnostics();
  lost.build.id = '0'.repeat(64);
  lost.binding = { paneId: a.main, source: 'unbound', sessionId: null, awaitingSessionId: false,
    waitingReason: 'waiting for the main thread', reliability: 'pending', lastCheckAt: Date.now() };
  const refuse = () => run([...target(a), '--outdated', '--dry-run'], 1);
  assert.match(inspect(a, 'diagnostics', lost, refuse), /No verified thread or ready prompt/);
  lost.binding.publicationPending = true;
  assert.match(inspect(a, 'diagnostics', lost, refuse), /retrying publication/);
  assert.equal(owner(a), lost.pid);
  const binding = snapshot(a.session, 'bound');
  const inspectBinding = (changes, status = 1) => inspect(a, 'bound', { ...binding, ...changes },
    () => run([...target(a), '--dry-run'], status));
  assert.match(inspectBinding({ approvalNeeded: true, label: 'new label' }, 0), /Would reload/);
  // The ID pins the session during a rename. Only publishers from before
  // the upgrade use the name as an ownership check.
  assert.equal(binding.tmuxSid, pane(a.main, '#{session_id}'));
  assert.match(inspectBinding({ tmuxSession: 'before rename' }, 0), /Would reload/);
  assert.match(inspectBinding({ tmuxSid: undefined }, 0), /Would reload/);
  for (const change of [{ ownerPid: 1 }, { namespace: 'aaaaaaaaaaaaaaaa' },
    { tmuxSid: pane(b.main, '#{session_id}') }, { tmuxSid: 'not-an-id' }, { tmuxSid: undefined, tmuxSession: b.session }]) {
    assert.match(inspectBinding(change), /Stale HUD binding/);
  }
  assert.match(inspectBinding({ sessionId: 'different' }), /published binding does not match/);
  assert.match(inspectBinding({ ownerStartedAt: 1 }), /process generation changed/);
  assert.match(inspectBinding({ codexExited: true }), /bound Codex process exited/);
  assert.deepEqual(state(), after);

  // The moved observer no longer needs its original directory. Another
  // observer still does. A failure must leave it alive and let later work run.
  const old = hosts.map(owner);
  fs.renameSync(there, there + '-gone');
  try {
    const dry = run([...all, '--dry-run'], 1);
    assert.ok(dry.includes('Missing saved working directory: ' + there));
    assert.match(dry, /2 would reload, 1 failed, 2 skipped/);
    assert.deepEqual(state(), after);
    assert.match(run(all, 1), /2 succeeded, 1 failed, 2 skipped/);
  } finally {
    fs.renameSync(there + '-gone', there);
  }
  assert.notEqual(owner(a), old[0]);
  assert.notEqual(owner(b), old[1]);
  assert.deepEqual([c, d, e].map(stable), initial.slice(2));
  assert.equal(b.observer().cwd, moved);
  assert.equal(a.diagnostics().binding.sessionId, thread);
  for (const host of hosts) host.assertIntact();

  // Missing launch metadata cannot be replaced by defaults from either
  // the caller or the tmux server. A targeted reload can supply a new PATH.
  const previous = hosts.map(owner);
  set(a, 'path', '');
  set(b, 'path', '/no-such-directory');
  set(c, 'session_start', '');
  set(d, 'root', checkout);
  for (const flags of [['--dry-run'], []]) {
    const output = run([...all, ...flags], 1);
    assert.match(output, /No saved observer PATH.*--reload --target/);
    assert.match(output, /Saved PATH cannot resolve tmux/);
    assert.match(output, /Missing saved start time/);
    assert.match(output, /Observer checkout mismatch/);
    assert.match(output, /4 failed, 1 skipped/);
    assert.deepEqual(hosts.map(owner), previous);
    assert.equal(option(a.session, 'path'), '');
  }
  assert.match(run(target(a)), /Reloaded observer/);
  assert.notEqual(owner(a), previous[0]);
  assert.equal(option(a.session, 'path'), caller.PATH);
  assert.equal(a.observer().path, caller.PATH);
  assert.equal(a.observer().CODEX_HUD_NOTIFY_CMD, caller.CODEX_HUD_NOTIFY_CMD);
  assert.equal(a.observer().isolated, true);
  assert.equal(snapshot(a.session, 'settings').CHOKIDAR_USEPOLLING, '1');
  assert.equal(a.diagnostics().binding.sessionId, thread);
  for (const host of hosts) host.assertIntact();

  // Race the final compare-and-set, after the external owner checks passed.
  // A replacement keeps the pane ID but must never receive a reload.
  const settings = option(a.session, 'settings');
  const raced = intercept(`if [ "$1" = -u ] && [ "$2" = source-file ] && [ "$3" = - ]; then
    "$real" respawn-pane -k -t ${a.main} 'exec sleep 90'
    "$real" display-message -pt ${a.main} '#{pane_pid}' > "$HOME/replacement"
  fi`, () => run(target(a), 1));
  assert.match(raced, /Pane changed while saving HUD settings/);
  const pid = fs.readFileSync(path.join(env.HOME, 'replacement'), 'utf8').trim();
  assert.equal(pane(a.main, '#{pane_pid}|#{pane_dead}'), pid + '|0');
  assert.equal(option(a.session, 'settings'), settings);
  for (const host of [b, c, d, e]) host.assertIntact();
});
console.log('test-reload-all-dirs: PASS');
