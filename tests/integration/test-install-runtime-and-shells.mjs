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
  ...process.env, HOME: home, ZDOTDIR: home, XDG_CONFIG_HOME: path.join(home, '.config'), SHELL: '/bin/bash',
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
  // A build-script-only update must not require a full npm ci for a
  // previously stamped dependency tree, including with an empty npm cache.
  success('bash', ['-c', 'source scripts/build-lock.sh; record_dependency_inputs "$PWD"'], { cwd: a });
  const installedStamp = path.join(a, 'node_modules/.codex-hud-inputs/package.json');
  const prior = JSON.parse(fs.readFileSync(installedStamp, 'utf8'));
  prior.scripts.build = 'tsc';
  fs.writeFileSync(installedStamp, JSON.stringify(prior));
  const ids = () => ['dist', 'node_modules'].map(dir => fs.statSync(path.join(a, dir)).ino);
  const before = ids();
  success(path.join(a, 'install.sh'), ['--ensure-runtime']);
  const verified = path.join(a, '.cache/legacy-dependency-inputs/package.json');
  assert.equal(fs.readFileSync(verified, 'utf8'), fs.readFileSync(path.join(a, 'package.json'), 'utf8'));
  assert.equal(fs.readFileSync(installedStamp, 'utf8'), JSON.stringify(prior), 'never overwrite the installed stamp');
  const checked = fs.statSync(verified).ino;
  success(path.join(a, 'install.sh'), ['--ensure-runtime']);
  assert.equal(fs.statSync(verified).ino, checked, 'the verified dependency tree is reused');
  assert.deepEqual(ids(), before);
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
  offline.HUD_TEST_MODULES = fs.realpathSync(path.join(repo, 'node_modules'));
  script('npm', [
    'case "$*" in',
    '  --version) echo test ;;',
    '  "ci --include=dev") cp -R "$HUD_TEST_MODULES" node_modules ;;',
    '  "run build") mkdir -p dist; touch dist/index.js dist/namespace.js ;;',
    '  *) exit 2 ;;', 'esac',
  ].join('\n'));
  const profile = path.join(home, '.profile');
  const bashProfile = path.join(home, '.bash_profile');
  const bashrc = path.join(home, '.bashrc');
  const backup = path.join(home, '.codex-hud-backup-aliases.d');
  fs.writeFileSync(profile, 'export HUD_LOGIN_PROBE=profile\n');
  const originalBash = ['export HUD_BEFORE_ALIAS=before', "alias codex='printf original-alias",
    ":'", 'export HUD_AFTER_ALIAS=after', ''].join('\n');
  fs.writeFileSync(bashrc, originalBash);
  const shellFiles = [
    { shell: 'zsh', flags: ['-f'], rc: path.join(home, 'custom-zsh/.zshrc'),
      original: "export USER_SETTING=before\nalias codex='printf zsh-before\n:'\nexport USER_SETTING=after" },
    { shell: 'fish', flags: ['--no-config'], rc: path.join(home, 'custom-xdg/fish/config.fish'),
      original: "set -gx USER_SETTING before\nalias codex 'printf fish-before\ntrue'\nset -gx USER_SETTING after\n" },
  ];
  function evaluate(file) {
    return success(file.shell, [...file.flags, '-c', 'source "$HUD_TEST_RC"\neval codex; printf " %s" "$USER_SETTING"'],
      { env: { ...offline, HUD_TEST_RC: file.rc } });
  }
  offline.ZDOTDIR = path.join(home, 'custom-zsh');
  offline.XDG_CONFIG_HOME = path.join(home, 'custom-xdg');
  for (const file of shellFiles) {
    fs.mkdirSync(path.dirname(file.rc), { recursive: true });
    fs.writeFileSync(file.rc, file.original);
    file.available = run(file.shell, ['--version']).status === 0;
    if (file.available) assert.equal(evaluate(file), file.shell + '-before after');
  }
  assert.equal(login('echo "$HUD_LOGIN_PROBE"'), 'profile');
  const welcome = success(installA, []);
  assert.match(welcome, /CODEX_HUD_ICONS=ascii/);
  assert.doesNotMatch(welcome, /CODEX_HUD_POSITION|CODEX_HUD_HEIGHT/);
  const missingEntry = path.join(a, 'node_modules/chokidar/index.js');
  fs.unlinkSync(missingEntry);
  success(path.join(a, 'install.sh'), ['--ensure-runtime']);
  assert.ok(fs.existsSync(missingEntry), 'repair deleted entrypoint even with current input stamp');
  assert.ok(!fs.existsSync(bashProfile));
  assert.equal(login('echo "$HUD_LOGIN_PROBE"'), 'profile');
  assert.match(login('alias codex-hud'), /A\/bin\/codex-hud/);
  assert.ok(fs.readFileSync(bashrc, 'utf8').startsWith(originalBash), 'multiline alias and neighboring commands stay in place');
  success('/bin/bash', ['-n', bashrc]);
  assert.ok(!fs.existsSync(backup), 'fresh installs leave user aliases in their original RC');
  for (const file of shellFiles) {
    assert.ok(fs.readFileSync(file.rc, 'utf8').startsWith(file.original));
    if (file.available) success(file.shell, [...file.flags, '-n', file.rc]);
  }
  // A record from an older installer pre-dates owners and contains a
  // complete alias removed from this file. The next installer claims it.
  const oldRecord = path.join(backup, 'rc.legacy');
  fs.mkdirSync(oldRecord, { recursive: true });
  fs.writeFileSync(path.join(oldRecord, 'path'), bashrc + '\n');
  fs.writeFileSync(path.join(oldRecord, 'aliases'), "alias cx='past-cx'\n");
  success(installB, []);
  delete offline.ZDOTDIR;
  delete offline.XDG_CONFIG_HOME;
  const activeCustom = shellFiles.map(file => fs.readFileSync(file.rc, 'utf8'));
  const previewA = success(uninstallA, ['--dry-run']);
  assert.doesNotMatch(previewA, /custom-zsh|custom-xdg/);
  const activeAliases = fs.readFileSync(bashrc, 'utf8');
  assert.equal(activeAliases.split('# codex-hud alias').length - 1, 8);
  success(uninstallA, []);
  assert.deepEqual(shellFiles.map(file => fs.readFileSync(file.rc, 'utf8')), activeCustom,
    'a recorded path cannot authorize removing another checkout’s aliases');
  assert.equal(fs.readFileSync(bashrc, 'utf8'), activeAliases, 'an old checkout cannot remove the active aliases');
  assert.ok(fs.existsSync(backup), 'original aliases stay with the active installer');
  assert.match(login('alias codex-hud'), /checkout\/bin\/codex-hud/);
  success(uninstallB, []);
  for (const file of shellFiles) {
    assert.equal(fs.readFileSync(file.rc, 'utf8'), file.original, 'restore exact bytes including original EOF');
    if (file.available) assert.equal(evaluate(file), file.shell + '-before after');
  }
  const restoredBash = fs.readFileSync(bashrc, 'utf8');
  assert.ok(restoredBash.startsWith(originalBash));
  assert.match(restoredBash, /^alias cx='past-cx'$/m);
  assert.equal(success('/bin/bash', ['-O', 'expand_aliases', '-c',
    'source "$HOME/.bashrc"\neval codex; printf " %s/%s" "$HUD_BEFORE_ALIAS" "$HUD_AFTER_ALIAS"']), 'original-alias before/after');
  assert.equal(fs.readFileSync(profile, 'utf8'), 'export HUD_LOGIN_PROBE=profile\n');
  assert.ok(!fs.existsSync(backup));
  assert.ok(!fs.existsSync(path.join(home, '.codex-hud-backup-aliases.paths')));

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
