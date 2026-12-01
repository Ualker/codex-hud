import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../..', import.meta.url));
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hud-install-contracts-')));
const home = path.join(root, 'home');
const tools = path.join(root, 'bin');
const offline = {
  ...process.env, HOME: home, ZDOTDIR: home, SHELL: '/bin/bash',
  PATH: tools + path.delimiter + process.env.PATH,
  npm_config_cache: path.join(root, 'empty-npm-cache'), npm_config_offline: 'true',
  npm_config_audit: 'false', npm_config_fund: 'false',
};
delete offline.TMUX;
delete offline.TMUX_PANE;

function script(name, contents) {
  fs.writeFileSync(path.join(tools, name), '#!/bin/sh\n' + contents + '\n', { mode: 0o755 });
}
function run(command, args, options = {}) {
  return spawnSync(command, args, { env: offline, encoding: 'utf8', timeout: 30_000, ...options });
}
function success(command, args, options) {
  const result = run(command, args, options);
  assert.equal(result.status, 0, result.error?.message ?? result.stdout + result.stderr);
  return result.stdout;
}
function checkout(name) {
  const target = path.join(root, name);
  fs.mkdirSync(target);
  for (const item of ['bin', 'scripts', 'package.json', 'package-lock.json', 'install.sh', 'uninstall.sh']) {
    fs.cpSync(path.join(repo, item), path.join(target, item), { recursive: true });
  }
  return target;
}
function login(command) {
  return success('/bin/bash', ['-lc', command]).trim();
}

try {
  fs.mkdirSync(home);
  fs.mkdirSync(tools);
  script('tmux', '[ "$1" != -V ] || echo "tmux test"; exit 0');
  script('codex', 'exit 0');
  const a = checkout('A');
  const b = checkout("B's checkout");
  const installA = path.join(a, 'bin/codex-hud-install');
  const installB = path.join(b, 'bin/codex-hud-sync');
  const uninstallA = path.join(a, 'bin/codex-hud-uninstall');
  const uninstallB = path.join(b, 'bin/codex-hud-uninstall');

  // Use a real, working dependency tree and a deliberately empty npm cache.
  // The real npm ci removes dependencies before it discovers the missing tarballs.
  fs.cpSync(fs.realpathSync(path.join(repo, 'node_modules')), path.join(a, 'node_modules'),
    { recursive: true, verbatimSymlinks: true });
  fs.mkdirSync(path.join(a, 'src'));
  fs.mkdirSync(path.join(a, 'dist'));
  fs.writeFileSync(path.join(a, 'dist/namespace.js'), '');
  const entry = path.join(a, 'dist/index.js');
  fs.writeFileSync(entry, 'import "@iarna/toml"; import "chokidar"; console.log("old build ready");\n');
  const ids = () => ['dist', 'node_modules'].map(dir => fs.statSync(path.join(a, dir)).ino);
  const before = ids();
  for (const command of [installA, path.join(a, 'bin/codex-hud-sync')]) {
    const failure = run(command, []);
    assert.notEqual(failure.status, 0);
    assert.match(failure.stderr, /ENOTCACHED|only-if-cached/);
    assert.deepEqual(ids(), before, 'offline ci must not replace either active directory');
    assert.equal(success(process.execPath, [entry]).trim(), 'old build ready');
    success(path.join(a, 'install.sh'), ['--ensure-runtime']);
    assert.ok(!fs.existsSync(path.join(home, '.bashrc')));
    assert.ok(!fs.readdirSync(path.join(a, '.cache')).some(n => n.startsWith('.codex-hud-update-')));
  }

  // Keep the remaining tests about shell ownership and actual Bash startup.
  // npm produces both required staged artifacts without network or a compiler.
  script('npm', [
    'case "$*" in',
    '  --version) echo test ;;',
    '  ci) mkdir -p node_modules; touch node_modules/.package-lock.json ;;',
    '  "run build") mkdir -p dist; touch dist/index.js dist/namespace.js ;;',
    '  *) exit 2 ;;', 'esac',
  ].join('\n'));
  const profile = path.join(home, '.profile');
  const bashProfile = path.join(home, '.bash_profile');
  const bashrc = path.join(home, '.bashrc');
  const backup = path.join(home, '.codex-hud-backup-aliases.d');
  fs.writeFileSync(profile, 'export HUD_LOGIN_PROBE=profile\n');
  fs.writeFileSync(bashrc, "alias codex='before-hud'\n");
  assert.equal(login('echo "$HUD_LOGIN_PROBE"'), 'profile');
  success(installA, []);
  assert.ok(!fs.existsSync(bashProfile));
  assert.equal(login('echo "$HUD_LOGIN_PROBE"'), 'profile');
  assert.match(login('alias codex-hud'), /A\/bin\/codex-hud/);
  // Simulate a backup produced by a version predating checkout ownership.
  for (const dir of fs.readdirSync(backup)) fs.unlinkSync(path.join(backup, dir, 'owner'));
  success(installB, []);
  const activeAliases = fs.readFileSync(bashrc, 'utf8');
  assert.equal(activeAliases.split('# codex-hud alias').length - 1, 8);
  success(uninstallA, []);
  assert.equal(fs.readFileSync(bashrc, 'utf8'), activeAliases, 'an old checkout cannot remove the active aliases');
  assert.ok(fs.existsSync(backup), 'original aliases stay with the active installer');
  assert.match(login('alias codex-hud'), /checkout\/bin\/codex-hud/);
  success(uninstallB, []);
  assert.equal(fs.readFileSync(bashrc, 'utf8').trim(), "alias codex='before-hud'");
  assert.equal(fs.readFileSync(profile, 'utf8'), 'export HUD_LOGIN_PROBE=profile\n');
  assert.ok(!fs.existsSync(backup));

  fs.writeFileSync(bashrc, 'export HUD_RC_COUNT=$(( ${HUD_RC_COUNT:-0} + 1 ))\n');
  fs.writeFileSync(bashProfile, '. "$HOME/.bashrc"\n');
  assert.equal(login('echo "$HUD_RC_COUNT"'), '1');
  success(installA, []);
  assert.equal(login('echo "$HUD_RC_COUNT"'), '1');
  success(uninstallA, []);
  assert.equal(login('echo "$HUD_RC_COUNT"'), '1');
  assert.equal(fs.readFileSync(bashProfile, 'utf8'), '. "$HOME/.bashrc"\n');

  // Recover an older, generated-only .bash_profile which hides .bash_login.
  const lower = path.join(home, '.bash_login');
  fs.writeFileSync(lower, 'export HUD_LOGIN_PROBE=bash-login\n');
  const loader = '# codex-hud: load bashrc\nif [ -f "' + bashrc + '" ]; then\n  . "' + bashrc + '"\nfi\n';
  fs.writeFileSync(bashProfile, loader + "alias codex='" + a + "/bin/codex-hud'  # codex-hud alias\n");
  success(installB, []);
  assert.ok(!fs.existsSync(bashProfile), 'purely managed legacy profile must stop shadowing the active login file');
  assert.equal(login('echo "$HUD_LOGIN_PROBE"'), 'bash-login');
  success(uninstallB, []);
  assert.equal(login('echo "$HUD_LOGIN_PROBE"'), 'bash-login');
  console.log('test-install-runtime-and-shells: PASS');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
