import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { useControlClient } from '../helpers/attached-wrapper.mjs';

const repo = fileURLToPath(new URL('../..', import.meta.url));
const root = fs.realpathSync(fs.mkdtempSync('/tmp/hud-reload-'));
const directory = name => fs.mkdirSync(path.join(root, name), { recursive: true, mode: 0o700 });
const tools = directory('tools'), here = directory('here'), there = directory('other 项目');
const projectTools = directory("saved-private '路径"), callerTools = directory('caller-private');
const env = {
  HOME: directory('home'), SHELL: '/bin/sh', TMPDIR: root, TMUX_TMPDIR: directory('socket'),
  PATH: tools + path.delimiter + process.env.PATH, TERM: 'xterm-256color', LANG: 'C.UTF-8',
};
const opts = { env, encoding: 'utf8', cwd: here, stdio: ['ignore', 'pipe', 'pipe'] };
const tmux = (...args) => execFileSync('tmux', args, opts).trim();
const option = (name, key) => tmux('show-option', '-qv', '-t', name, '@codex_hud_' + key);
const set = (name, key, value) => tmux('set-option', '-q', '-t', name, '@codex_hud_' + key, value);
const pane = (id, format) => tmux('display-message', '-pt', id, '#{' + format + '}');
const pid = id => pane(id, 'pane_pid');
const decode = data => JSON.parse(Buffer.from(data, 'base64').toString('utf8'));
const clients = [];
function checkout(name) {
  const dir = directory(name);
  for (const item of ['bin', 'scripts']) fs.cpSync(path.join(repo, item), path.join(dir, item), { recursive: true });
  for (const item of ['src', 'dist', 'node_modules/.codex-hud-inputs']) fs.mkdirSync(path.join(dir, item), { recursive: true });
  const stamp = path.join(dir, 'node_modules/.codex-hud-inputs');
  for (const item of ['package.json', 'package-lock.json']) {
    fs.copyFileSync(path.join(repo, item), path.join(dir, item));
    fs.copyFileSync(path.join(repo, item), path.join(stamp, item));
  }
  fs.writeFileSync(path.join(stamp, 'required'), '');
  fs.writeFileSync(path.join(dir, 'dist/namespace.js'), "console.log('0123456789abcdef')\n");
  fs.mkdirSync(path.join(dir, 'dist/utils'));
  fs.copyFileSync(path.join(repo, 'dist/utils/diagnostics-contract.js'), path.join(dir, 'dist/utils/diagnostics-contract.js'));
  fs.writeFileSync(path.join(dir, 'dist/index.js'), `
    import { execFileSync } from 'node:child_process';
    const session = process.env.CODEX_HUD_TMUX_SESSION;
    process.env.HUD_TEST_THREAD_ID = session + '-original-thread';
    const forbidden = ['CMUX_SOCKET_CAPABILITY', 'CMUX_SOCKET_PASSWORD', 'CMUX_SESSION_OUTER_ZSH', 'CMUX_SESSION_PLAN'];
    execFileSync('tmux', ['set-option', '-t', session, '@codex_hud_isolated',
      forbidden.some(name => name in process.env) ? 'no' : 'yes']);
    execFileSync('tmux', ['set-option', '-t', session, '@codex_hud_test', JSON.stringify([
      process.cwd(), process.env.CODEX_HUD_CWD, process.env.CODEX_HUD_NOTIFY_CMD,
      execFileSync('project-tool', [], { encoding: 'utf8' }).trim(),
    ])]);
    await import(${JSON.stringify(new URL('../helpers/fixture-diagnostics.mjs', import.meta.url).href)});
    setInterval(() => {}, 1000);
  `);
  return dir;
}
const local = checkout("local's HUD 中文"), foreign = checkout('foreign');
const wrapper = (dir = local) => path.join(dir, 'bin/codex-hud');
function run(args, expected = 0, overrides = {}) {
  const result = spawnSync(wrapper(), args, {
    ...opts, env: { ...env, PATH: callerTools + ':' + env.PATH,
      CODEX_HUD_NOTIFY_CMD: 'caller-secret', CODEX_HUD_HEIGHT: '9', ...overrides }, timeout: 30000,
  });
  const output = result.stdout + result.stderr;
  assert.equal(result.status, expected, args.join(' ') + '\n' + output);
  assert.doesNotMatch(output, /caller-secret|project-secret|original-thread|saved-private|caller-private/);
  return output;
}
async function launch(dir, cwd) {
  const names = () => tmux('list-sessions', '-F', '#{session_name}').split('\n');
  const before = names();
  const child = spawn(wrapper(dir), ['--new-session'], {
    cwd, env: { ...env, PATH: projectTools + ':' + env.PATH, CODEX_HUD_NOTIFY_CMD: 'project-secret' },
    stdio: ['pipe', 'ignore', 'pipe'],
  });
  clients.push(child);
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  for (let i = 0; i < 250; i++) {
    const name = names().find(n => !before.includes(n));
    if (name && option(name, 'diagnostics') && tmux('display-message', '-pt', name + ':', '#{session_attached}') === '1') {
      const hud = option(name, 'pane'), main = option(name, 'main_pane');
      return { name, hud, main, mainPid: pid(main), hudPid: pid(hud), command: pane(hud, 'pane_start_command') };
    }
    if (child.exitCode !== null) break;
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  assert.fail('HUD failed to start: ' + stderr);
}
try {
  fs.writeFileSync(path.join(tools, 'codex'), '#!/bin/sh\nexec sleep 180\n', { mode: 0o755 });
  for (const [dir, name] of [[projectTools, 'project'], [callerTools, 'caller'], [tools, 'server']]) {
    fs.writeFileSync(path.join(dir, 'project-tool'), '#!/bin/sh\necho ' + name + '\n', { mode: 0o755 });
  }
  useControlClient(tools);
  tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'bootstrap', 'exec sleep 180');
  for (const args of [['--kill', '--all-dirs'], ['--kill', '--outdated'], ['--toggle-mode', '--dry-run'],
    ['--reload', '--all', '--all-dirs'], ['--reload', '--target', 'bootstrap', '--all-dirs']]) run(args, 1);

  const a = await launch(local, here), b = await launch(local, there);
  tmux('detach-client', '-s', '=' + b.name);
  // Reinstalling the same code is a no-op. Then change a non-entry module
  // while leaving the entry untouched and the module timestamp unchanged.
  const entry = path.join(local, 'dist/index.js');
  const mtime = fs.statSync(entry).mtimeMs / 1000 + 10;
  fs.utimesSync(entry, mtime, mtime);
  const all = ['--reload', '--all-dirs'], filtered = [...all, '--outdated'];
  assert.match(run([...filtered, '--dry-run']), /0 would reload, 0 failed, 2 skipped/);
  const module = path.join(local, 'dist/namespace.js');
  const original = fs.statSync(module);
  fs.appendFileSync(module, '// changed build\n');
  fs.utimesSync(module, original.atime, original.mtime);
  const c = await launch(local, there), d = await launch(foreign, there);
  const sessions = [a, b, c, d];
  const snapshot = () => sessions.map(s => [pid(s.main), pid(s.hud), pane(s.hud, 'pane_start_command'),
    option(s.name, 'root'), option(s.name, 'height'), option(s.name, 'bound')]);
  const initial = snapshot();
  const binding = decode(option(a.name, 'bound'));
  const inspect = changes => spawnSync(process.execPath, [path.join(local, 'bin/lib/reload-check.mjs'), '--inspect',
    a.name, a.hud, a.main, a.mainPid, a.hudPid, String(binding.ownerPid),
    Buffer.from(JSON.stringify({ ...binding, ...changes })).toString('base64'), '0', local, binding.namespace], opts);
  assert.equal(inspect({ approvalNeeded: true, activeAgentCount: 3, label: 'new label' }).status, 0,
    'ordinary activity does not change ownership');
  for (const change of [{ sessionId: 'different' }, { ownerPid: 1 }, { ownerStartedAt: 1 },
    { tmuxSession: b.name }, { namespace: 'aaaaaaaaaaaaaaaa' }, { codexExited: true }]) {
    assert.match(inspect(change).stderr, /HUD changed during reload preparation/);
  }
  assert.equal(run(['--list']).match(/HUD: outdated/g)?.length, 2, 'the live list agrees with selective reload');
  const preview = run([...filtered, '--dry-run']);
  assert.match(preview, /main %\d+ \| HUD %\d+ \(\d+ rows\) \| running [a-f0-9]{12} -> disk [a-f0-9]{12}/);
  assert.match(preview, /replay command .*height preserved .*notifications on/);
  assert.match(preview, /Node v[\d.]+ \(preflight, unchanged\) \| PATH saved \(saved differs from caller\) \| preferences defaults \+ launch settings/);
  const targeted = run(['--reload', '--target', a.name, '--dry-run'], 0,
    { CODEX_HUD_HIDE_TITLES: '1', CODEX_HUD_LABEL: 'sensitive-name' });
  assert.match(targeted, /rebuild command .*titles visible -> hidden .*height fixed 9/);
  assert.match(targeted, /PATH caller .*preferences defaults \+ caller settings/);
  assert.doesNotMatch(targeted, /sensitive-name/);
  assert.match(preview, /2 would reload, 0 failed, 2 skipped/);
  for (const s of [a, b]) assert.ok(preview.includes('Would reload ' + s.name + ' (build: outdated)'));
  assert.ok(preview.includes('Skipped ' + c.name + ' (build: current)'));
  assert.ok(preview.includes('Skipped ' + d.name));
  assert.ok(preview.includes(there));
  assert.match(run(['--reload', '--all', '--dry-run']), /1 would reload, 0 failed, 0 skipped/);
  const source = path.join(local, 'src/index.ts');
  fs.writeFileSync(source, '// pending');
  assert.match(run([...filtered, '--dry-run']), /Build pending/);
  fs.unlinkSync(source);
  assert.deepEqual(snapshot(), initial, 'preview does not mutate sessions or delegate to a foreign checkout');

  const moved = directory('after resume');
  set(b.name, 'cwd', moved);
  assert.match(run(filtered), /2 succeeded, 0 failed, 2 skipped/);
  for (const s of [a, b]) {
    assert.notEqual(pid(s.hud), s.hudPid);
    assert.equal(pane(s.hud, 'pane_start_command'), s.command);
    const cwd = s === a ? here : moved;
    assert.deepEqual(JSON.parse(option(s.name, 'test')), [cwd, cwd, 'project-secret', 'project']);
    const bound = decode(option(s.name, 'bound'));
    assert.equal(bound.sessionId, s.name + '-original-thread');
    assert.equal(bound.ownerPid, decode(option(s.name, 'diagnostics')).pid);
  }
  for (const s of [c, d]) assert.equal(pid(s.hud), s.hudPid);
  const after = snapshot();
  assert.doesNotMatch(run(['--list']), /HUD: outdated/);
  assert.match(run(filtered), /0 succeeded, 0 failed, 4 skipped/);
  assert.deepEqual(snapshot(), after);

  // A batch replay must first cd to the original path, even after /resume.
  // If it vanished, report the failure before replacing the live HUD.
  fs.renameSync(there, there + '-gone');
  assert.match(run([...all, '--dry-run'], 1), /1 would reload, 2 failed, 1 skipped/);
  fs.renameSync(there + '-gone', there);
  assert.deepEqual(snapshot(), after);

  const unknown = decode(option(c.name, 'diagnostics'));
  delete unknown.build.id;
  set(c.name, 'diagnostics', Buffer.from(JSON.stringify(unknown)).toString('base64'));
  assert.match(run(['--reload', '--outdated', '--target', c.name]), /build: unknown/);
  assert.equal(pid(c.hud), c.hudPid);
  set(c.name, 'namespace', 'aaaaaaaaaaaaaaaa');
  // A dead renderer has no running build. A filtered command leaves it
  // alone, while an explicit unfiltered batch can still revive it.
  tmux('send-keys', '-t', a.hud, 'C-c');
  for (let i = 0; i < 200 && pane(a.hud, 'pane_dead') !== '1'; i++) {
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  assert.equal(pane(a.hud, 'pane_dead'), '1');
  assert.match(run(['--reload', '--outdated', '--target', a.name]), /build: unknown/);
  assert.equal(pane(a.hud, 'pane_dead'), '1');
  // A stale marker alone must not authorize the foreign renderer.
  set(d.name, 'root', local);
  tmux('respawn-pane', '-k', '-t', b.hud, 'exec sleep 180');
  const userPid = pid(b.hud), previous = pid(a.hud);
  const partial = run(all, 1);
  assert.match(partial, /1 succeeded, 2 failed, 1 skipped/);
  assert.equal(pane(a.hud, 'pane_dead'), '0');
  assert.notEqual(pid(a.hud), previous);
  assert.equal(pid(b.hud), userPid, 'do not replace a repurposed pane');
  assert.equal(pid(c.hud), c.hudPid, 'do not replace another namespace');
  assert.equal(pid(d.hud), d.hudPid, 'do not replace another installation');
  for (const s of sessions) assert.equal(pid(s.main), s.mainPid);

  // A pre-isolation supervisor command has no env -u prefix. A batch reuses
  // that command, so the supervisor must clean the child on every replay.
  for (const other of [b, c, d]) tmux('kill-session', '-t', other.name);
  // A legacy worker never recorded its PATH. Neither the server nor caller
  // environment is evidence of what that worker used.
  const savedPath = option(a.name, 'path'), unchanged = pid(a.hud);
  tmux('set-option', '-u', '-t', a.name, '@codex_hud_path');
  for (const flags of [['--dry-run'], []]) {
    assert.match(run([...all, ...flags]), /No saved renderer PATH.*--reload --target/);
    assert.equal(pid(a.hud), unchanged);
    assert.equal(option(a.name, 'path'), '');
  }
  set(a.name, 'path', '/no-such-directory');
  assert.match(run([...all, '--dry-run'], 1), /Saved PATH cannot resolve tmux/);
  assert.equal(pid(a.hud), unchanged);
  set(a.name, 'path', savedPath);
  for (const key of ['CMUX_SOCKET_CAPABILITY', 'CMUX_SOCKET_PASSWORD', 'CMUX_SESSION_OUTER_ZSH', 'CMUX_SESSION_PLAN']) {
    tmux('set-environment', '-t', a.name, key, 'synthetic');
  }
  const oldRoot = path.join(root, 'old-launcher');
  fs.symlinkSync(local, oldRoot);
  async function startLegacy(runtime, entry) {
    const previous = option(a.name, 'diagnostics');
    const command = `cd ${here} && exec env CODEX_HUD_MAIN_PANE=${a.main} CODEX_HUD_TMUX_SESSION=${a.name} ${runtime} ${oldRoot}/${entry}`;
    tmux('respawn-pane', '-k', '-t', a.hud, 'bash', '-c', command);
    for (let i = 0; i < 150; i++) {
      if (option(a.name, 'diagnostics') !== previous) return;
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    assert.fail('legacy renderer did not publish new diagnostics');
  }
  await startLegacy('bash', 'bin/codex-hud-renderer');
  const legacyPid = pid(a.hud);
  const legacyCmd = pane(a.hud, 'pane_start_command');
  assert.doesNotMatch(legacyCmd, /-u CMUX_/);
  assert.match(run(all), /1 succeeded, 0 failed/);
  assert.notEqual(pid(a.hud), legacyPid);
  assert.equal(pane(a.hud, 'pane_start_command'), legacyCmd);
  assert.equal(option(a.name, 'isolated'), 'yes');

  const start = option(a.name, 'session_start'), beforePrivacy = pid(a.hud);
  tmux('set-option', '-u', '-t', a.name, '@codex_hud_session_start');
  for (const flags of [[], ['--dry-run']]) {
    const refusal = run(['--reload', '--target', a.name, ...flags], 1, { CODEX_HUD_HIDE_TITLES: '1' });
    assert.match(refusal, /Cannot change title privacy/);
    assert.equal(pid(a.hud), beforePrivacy);
    assert.equal(option(a.name, 'hide_titles'), '0');
  }
  set(a.name, 'session_start', start);

  // An even older direct Node command has no such isolation point. It can
  // only be upgraded by a targeted reload using the saved launch metadata.
  await startLegacy('node', 'dist/index.js');
  const directPid = pid(a.hud);
  assert.equal(option(a.name, 'isolated'), 'no');
  assert.match(run(all, 1), /Cannot verify the HUD entrypoint/);
  assert.equal(pid(a.hud), directPid);
  run(['--reload', '--target', a.name]);
  assert.equal(option(a.name, 'path'), callerTools + ':' + env.PATH, 'targeted reload updates the saved PATH');
  assert.equal(JSON.parse(option(a.name, 'test'))[3], 'caller');
  assert.match(run([...all, '--dry-run']), /PATH saved \(saved matches caller\)/);
  assert.equal(option(a.name, 'isolated'), 'yes');
  assert.match(pane(a.hud, 'pane_start_command'), /bin\/codex-hud-renderer/);
  const peer = await launch(local, here);
  const [short, tall] = [a, peer].sort((left, right) => left.name < right.name ? -1 : 1);
  tmux('resize-window', '-t', short.name + ':', '-y', '7');
  tmux('resize-window', '-t', tall.name + ':', '-y', '40');
  assert.match(run(['--reload', '--all']), /2 succeeded/);
  assert.equal(option(short.name, 'base_height'), '5');
  assert.equal(option(tall.name, 'base_height'), '9', 'the first window cannot clip another session’s fixed height');
  assert.equal(pane(tall.hud, 'pane_height'), '9');
  // Reuse the same %ID after external PID checks, immediately before the
  // server evaluates the final guarded respawn. Never kill this occupant.
  const realTmux = execFileSync('which', ['tmux'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(tools, 'tmux'), `#!/bin/sh
if [ "$1" = if-shell ] && [ "$4" = "${tall.hud}" ]; then
  case "$6" in *'respawn-pane -k '*)
    "${realTmux}" respawn-pane -k -t "$4" 'exec sleep 90'
    "${realTmux}" display-message -pt "$4" '#{pane_pid}' > "$HOME/user-pid" ;;
  esac
fi
exec "${realTmux}" "$@"
`);
  assert.match(run(['--reload', '--target', tall.name], 1), /No pane was replaced/);
  const replacement = fs.readFileSync(path.join(env.HOME, 'user-pid'), 'utf8').trim();
  assert.equal(pid(tall.hud), replacement);
  assert.equal(pid(tall.main), tall.mainPid);
  console.log('test-reload-all-dirs: PASS');
} finally {
  spawnSync('tmux', ['kill-server'], opts);
  for (const client of clients) client.stdin.destroy();
  fs.rmSync(root, { recursive: true, force: true });
}
