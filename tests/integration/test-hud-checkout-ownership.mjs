import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { publishDiagnostics, useControlClient } from '../helpers/attached-wrapper.mjs';

const repo = fileURLToPath(new URL('../..', import.meta.url));
const root = fs.realpathSync(fs.mkdtempSync('/tmp/hud-owners-'));
const home = path.join(root, 'home'), tools = path.join(root, 'tools'), project = path.join(root, 'project');
const socket = path.join(root, 'tmux');
for (const dir of [home, tools, project, socket]) fs.mkdirSync(dir, { mode: 0o700 });
const realTmux = execFileSync('which', ['tmux'], { encoding: 'utf8' }).trim();
const env = { HOME: home, SHELL: '/bin/sh', TMPDIR: root, TMUX_TMPDIR: socket, LANG: 'C', TERM: 'xterm-256color',
  PATH: tools + path.delimiter + process.env.PATH };
const tmux = (...args) => execFileSync(realTmux, args, { cwd: project, env: { ...env, LC_ALL:'C.UTF-8' }, encoding: 'utf8', stdio: ['ignore','pipe','pipe'] }).trim();
const option = (s, key) => tmux('show-option', '-qv', '-t', s, '@codex_hud_' + key);
const clients = [];
const pause = () => new Promise(resolve => setTimeout(resolve, 40));
async function waitFor(check, message) {
  for (let n=0; n<200; n++) { if (check()) return; await pause(); }
  assert.fail(message);
}
function checkout(name) {
  const dir = path.join(root, name, 'codex-hud');
  fs.mkdirSync(dir, { recursive: true });
  for (const file of ['bin','scripts','install.sh','uninstall.sh']) fs.cpSync(path.join(repo,file), path.join(dir,file), { recursive:true });
  for (const name of ['src','dist','node_modules/.codex-hud-inputs']) fs.mkdirSync(path.join(dir,name),{recursive:true});
  for (const name of ['package.json','package-lock.json']) {
    fs.copyFileSync(path.join(repo,name),path.join(dir,name));
    fs.copyFileSync(path.join(repo,name),path.join(dir,'node_modules/.codex-hud-inputs',name));
  }
  fs.writeFileSync(path.join(dir,'node_modules/.codex-hud-inputs/required'),'');
  fs.writeFileSync(path.join(dir,'dist/namespace.js'), "console.log('0123456789abcdef');\n");
  fs.mkdirSync(path.join(dir, 'dist/utils'));
  fs.copyFileSync(path.join(repo, 'dist/utils/diagnostics-contract.js'), path.join(dir, 'dist/utils/diagnostics-contract.js'));
  fs.writeFileSync(path.join(dir,'dist/index.js'), publishDiagnostics + 'setInterval(() => {}, 1000);\n');
  return dir;
}
function launch(dir, ...args) {
  const client = spawn(path.join(dir,'bin/codex-hud'), args, { cwd:project, env, stdio:['pipe','pipe','pipe'] });
  client.stdout.resume(); client.stderr.resume(); clients.push(client);
}
function control(dir, command, ...args) {
  return execFileSync(path.join(dir,'bin',command), args, { cwd:project, env, encoding:'utf8', stdio:['pipe','pipe','pipe'] });
}
const list = () => tmux('list-sessions','-F','#{session_name}').split('\n').filter(s => s.startsWith('codex-hud-'));
const attached = name => Number(tmux('display','-p','-t',name+':','#{session_attached}'));
const hooks = (name, hook) => tmux('show-hooks','-t',name,hook).split('\n').filter(s => s.includes('codex-hud-resize'));
try {
  const a = checkout("original's checkout 中文 $literal"), b = checkout('second 副本');
  fs.writeFileSync(path.join(tools,'codex'), '#!/bin/sh\nexec sleep 90\n', { mode:0o755 });
  useControlClient(tools);
  tmux('-f','/dev/null','new-session','-d','-s','bootstrap','exec sleep 120');
  const toggle = () => tmux('list-keys', '-T', 'prefix').split('\n')
    .find(row => /^bind-key\s+(?:-r\s+)?-T\s+prefix\s+H\s/.test(row));
  launch(a,'--new-session');
  await waitFor(() => list().length === 1 && attached(list()[0])===1, 'original HUD attaches');
  const name=list()[0], hud=option(name,'pane'), main=option(name,'main_pane');
  const mainPid=tmux('display','-pt',main,'#{pane_pid}');
  assert.match(toggle(), /codex_hud_pane/);
  const firstCommand=tmux('display','-pt',hud,'#{pane_start_command}');
  assert.match(firstCommand, /^bash -c "cd /, 'the quoted command must run with Bash even when the server uses /bin/sh');
  assert.equal(tmux('display','-pt',hud,'#{pane_dead}'), '0');
  await waitFor(() => Boolean(option(name, 'diagnostics')), 'the original renderer started in the non-ASCII checkout');
  const hook=hooks(name,'client-resized')[0];
  assert.ok(hook);
  tmux('set-hook','-t',name,'client-resized[23]','display-message user-hook');
  tmux('detach-client','-s','='+name);
  await waitFor(()=>!attached(name),'detach original');
  // An older cross-checkout attach left an incorrect root and one extra hook.
  tmux('set-option','-t',name,'@codex_hud_root',b);
  const stale = execFileSync('bash',['-c','source "$1"; resize_hook_command "$2/bin/codex-hud-resize" "$3" client-resized','test',
     path.join(repo,'bin/lib/tmux-session.sh'),b,name],{env,encoding:'utf8'});
  tmux('set-hook','-t',name,'client-resized[17]',stale);
  launch(b,'--attach');
  await waitFor(()=>attached(name)===1,'other checkout attaches the original session');
  assert.equal(option(name,'root'),a);
  assert.equal(tmux('display','-pt',hud,'#{pane_start_command}'),firstCommand);
  assert.deepEqual(hooks(name,'client-resized'),[hook]);
  assert.match(tmux('show-hooks','-t',name,'client-resized'),/user-hook/);
  tmux('detach-client','-s','='+name);
  await waitFor(()=>!attached(name),'detach second client');
  const rendererPid=tmux('display','-pt',hud,'#{pane_pid}');
  control(b,'codex-hud','--reload','--target',name);
  assert.notEqual(tmux('display','-pt',hud,'#{pane_pid}'),rendererPid);
  assert.equal(tmux('display','-pt',hud,'#{pane_start_command}'),firstCommand);
  control(b,'codex-hud-uninstall');
  assert.equal(option(name,'pane'),hud);
  assert.match(toggle(), /codex_hud_pane/, 'a remaining HUD still uses the toggle');
  control(a,'codex-hud-uninstall');
  assert.equal(option(name,'pane'),'');
  assert.equal(option(name,'unmanaged'),'1');
  for (const key of ['main_pane','root','namespace','cwd','bound','diagnostics']) assert.equal(option(name,key),'');
  assert.doesNotMatch(control(a,'codex-hud','--list'), /HUD: missing/);
  assert.throws(() => control(a, 'codex-hud', '--kill', '--target', name), /No exact codex-hud/);
  control(a,'codex-hud','--kill','--all');
  assert.equal(toggle(), undefined, 'removing the last HUD removes its own key');
  assert.equal(hooks(name,'client-resized').length,0);
  assert.equal(hooks(name,'after-resize-pane').length,0);
  assert.match(tmux('show-hooks','-t',name,'client-resized'),/user-hook/);
  assert.equal(tmux('display','-pt',main,'#{pane_pid}'),mainPid);

  // A reused pane keeps its original %ID, checkout and session metadata.
  tmux('bind-key', '-T', 'prefix', 'H', 'display-message', 'my key #{@codex_hud_pane}');
  const userKey = toggle();
  assert.match(userKey, /my key/);
  launch(a,'--attach');
  await waitFor(() => list().length === 2 && list().some(s => s !== name && attached(s) === 1), 'new attached session');
  assert.equal(attached(name), 0, 'do not reclaim the retired Codex session');
  const reused = list().find(s => s !== name), pane = option(reused, 'pane');
  assert.equal(toggle(), userKey, 'auto install must not replace a custom binding that mentions the HUD');
  assert.equal(option(reused, 'toggle_key'), '', 'no misleading keyboard hint');
  tmux('respawn-pane', '-k', '-t', pane, 'exec sleep 90');
  const userPid = tmux('display', '-pt', pane, '#{pane_pid}');
  for (const checkout of [a, b]) {
    assert.throws(() => control(checkout, 'codex-hud', '--reload', '--target', reused),
      error => error.status !== 0 && error.stderr.includes('Cannot verify the HUD entrypoint'));
    assert.equal(tmux('display', '-pt', pane, '#{pane_pid}'), userPid);
    assert.equal(tmux('display', '-pt', pane, '#{pane_dead}'), '0');
  }
  const app = path.join(project, 'dist', 'index.js');
  fs.mkdirSync(path.dirname(app));
  fs.writeFileSync(app, 'setInterval(() => {}, 1000);');
  tmux('respawn-pane', '-k', '-t', pane, 'node', app);
  const appPid = tmux('display', '-pt', pane, '#{pane_pid}');
  for (const action of ['--toggle-mode', '--cycle-details']) {
    assert.throws(() => control(a, 'codex-hud', action, '--target', reused),
      error => error.status !== 0 && error.stderr.includes('No signal sent'));
    assert.equal(tmux('display', '-pt', pane, '#{pane_pid}'), appPid);
    assert.equal(tmux('display', '-pt', pane, '#{pane_dead}'), '0');
  }
  const userMain = option(reused, 'main_pane');
  const userMainPid = tmux('display', '-pt', userMain, '#{pane_pid}');
  for (const flags of [['--target', reused], ['--all']]) {
    assert.throws(() => control(a, 'codex-hud', '--kill', ...flags), /Cannot verify the registered HUD/);
    assert.equal(tmux('display', '-pt', pane, '#{pane_pid}'), appPid);
  }
  control(b, 'codex-hud-uninstall');
  assert.equal(option(reused, 'pane'), pane, 'a foreign uninstaller must not retire this registration');
  control(a, 'codex-hud-uninstall');
  assert.equal(option(reused, 'unmanaged'), '1');
  for (const key of ['main_pane', 'pane', 'root', 'namespace', 'cwd', 'bound', 'diagnostics']) {
    assert.equal(option(reused, key), '');
  }
  assert.equal(hooks(reused, 'after-resize-pane').length, 0);
  assert.ok(!control(a, 'codex-hud', '--list').includes(reused));
  assert.throws(() => control(a, 'codex-hud', '--kill', '--target', reused), /No exact codex-hud/);
  control(a, 'codex-hud', '--kill', '--all');
  assert.equal(tmux('display', '-pt', pane, '#{pane_pid}'), appPid);
  assert.equal(tmux('display', '-pt', userMain, '#{pane_pid}'), userMainPid);
  tmux('kill-session', '-t', reused);
  const closed = 'codex-hud-closed';
  const kept = tmux('new-session', '-d', '-s', closed, '-P', '-F', '#{pane_id}', 'sleep 90');
  const missing = tmux('split-window', '-d', '-t', kept, '-P', '-F', '#{pane_id}', 'sleep 90');
  for (const [key, value] of Object.entries({ root: a, pane: missing, main_pane: kept, previous: 'old' })) {
    tmux('set-option', '-t', closed, '@codex_hud_' + key, value);
  }
  tmux('kill-pane', '-t', missing);
  control(a, 'codex-hud-uninstall');
  assert.equal(option(closed, 'unmanaged'), '1');
  assert.equal(option(closed, 'previous'), '');
  assert.equal(tmux('display', '-pt', kept, '#{pane_dead}'), '0');
  assert.equal(toggle(), userKey, 'uninstall must leave the custom binding intact');
  console.log('test-hud-checkout-ownership: PASS');
} finally {
  try { tmux('kill-server'); } catch {}
  for (const client of clients) if (client.exitCode===null) client.kill();
  fs.rmSync(root,{recursive:true,force:true});
}
