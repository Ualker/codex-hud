import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installedBuild, lockedVersion, manifestName, matchesBuild } from '../../scripts/build-identity.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-version-test-'));
const root = path.join(temp, 'checkout with spaces');
const file = name => path.join(root, name);
const read = name => fs.readFileSync(file(name), 'utf8');
const write = (name, text) => fs.writeFileSync(file(name), text);
const env = { HOME: temp, TMPDIR: temp, PATH: process.env.PATH, npm_config_offline: 'true',
  npm_config_update_notifier: 'false', npm_config_cache: path.join(temp, 'cache') };
function run(program, args, success = true) {
  const { error, status, stdout, stderr } = spawnSync(program, args, { cwd: root, encoding: 'utf8', env, timeout: 30000 });
  assert.ifError(error);
  assert.equal(status === 0, success, [program, ...args, stdout, stderr].join(' '));
  return success ? stdout.trim() : stderr;
}
const info = () => JSON.parse(run('./bin/codex-hud', ['--hud-version', '--json']));
const check = (tag, ok) => run(process.execPath, ['scripts/version.mjs', 'check', tag], ok);
const bump = (level, ok) => run('npm', ['run', 'bump', '--', level], ok);

try {
  fs.mkdirSync(root);
  for (const name of ['bin', 'scripts', 'src', 'tsconfig.json', 'package.json', 'package-lock.json',
    'CLAUDE.md', 'CHANGELOG.md', 'docs', 'doc', ...fs.readdirSync(repo).filter(n => /^README.*\.md$/.test(n))]) {
    fs.cpSync(path.join(repo, name), file(name), { recursive: true });
  }
  const release = lockedVersion(root);
  const tag = 'v' + release;
  check(tag);
  assert.match(check(tag + '-old', false), /Expected tag/);
  // Does not start Codex, install dependencies, or require a Git checkout.
  assert.deepEqual(info(), { version: release, revision: null, dirty: null, buildVersion: null, buildId: null, buildPending: true });
  assert.match(run('./bin/codex-hud', ['--hud-version', '--other'], false), /Usage/);
  assert.ok(!fs.existsSync(file('node_modules')) && !fs.existsSync(file('dist')));
  fs.cpSync(path.join(repo, 'dist'), file('dist'), { recursive: true });
  const before = info();
  assert.equal(before.buildVersion, release);
  assert.equal(before.buildPending, false);
  assert.match(before.buildId, /^[a-f0-9]{64}$/);
  const manifest = 'dist/' + manifestName;
  const originalBuild = read(manifest);
  for (const hudVersion of [undefined, '999.123.456', 'not-a-version']) {
    write(manifest, JSON.stringify({ ...JSON.parse(originalBuild), hudVersion }));
    assert.equal(installedBuild(root).version, null);
    assert.equal(matchesBuild(root), false);
  }
  write(manifest, originalBuild);
  const original = read('package.json'), originalLock = read('package-lock.json');
  const archived = read('docs/PROGRESS.md');
  const language = read('README.ko.md');
  write('README.ko.md', language.replace(tag, 'v0.0.0'));
  assert.match(bump('patch', false), /README\.ko\.md/);
  assert.equal(read('package.json'), original);
  assert.equal(read('package-lock.json'), originalLock);
  write('README.ko.md', language);
  const guide = 'docs/EXAMPLE.md';
  const link = '[Codex HUD ' + tag + '](../CHANGELOG.md)';
  write(guide, '# Example\n');
  assert.match(check(tag, false), /EXAMPLE\.md/);
  write(guide, link + '\n' + link.replace(tag, 'v0.0.0'));
  assert.match(check(tag, false), /EXAMPLE\.md/);
  write(guide, '# Example\r\n\r\n' + link + '\r\n');
  check(tag);
  for (const rootEntry of [false, true]) {
    const lock = JSON.parse(originalLock);
    (rootEntry ? lock.packages[''] : lock).version = '0.0.0';
    write('package-lock.json', JSON.stringify(lock));
    assert.match(check(tag, false), /package-lock.json/);
    assert.match(run(process.execPath, ['scripts/build.mjs'], false), /package-lock.json/);
    assert.equal(read(manifest), originalBuild);
  }
  write('package-lock.json', originalLock);
  assert.match(bump('prerelease', false), /Usage/);
  const heading = '## Unreleased / 待发布';
  const changelog = read('CHANGELOG.md');
  const history = changelog.slice(changelog.indexOf('## ' + tag + '\n'));
  write('CHANGELOG.md', changelog + '\n## ' + tag + '\n');
  assert.match(check(tag, false), /CHANGELOG\.md/);
  write('CHANGELOG.md', changelog);
  // A late refusal to write a symlink must roll back all earlier changes.
  const saved = file('notes.md');
  fs.renameSync(file('CHANGELOG.md'), saved);
  fs.symlinkSync(saved, file('CHANGELOG.md'));
  assert.match(bump('patch', false), /File changed/);
  fs.unlinkSync(file('CHANGELOG.md'));
  fs.renameSync(saved, file('CHANGELOG.md'));
  assert.equal(read('package.json'), original);
  assert.equal(read('package-lock.json'), originalLock);
  check(tag);
  write('CHANGELOG.md', read('CHANGELOG.md').replace(heading, heading + '\n\n- Synthetic update'));
  const [major, minor, patch] = release.split('.').map(Number);
  const next = [major, minor, patch + 1].join('.');
  for (const [level, expected] of [['patch', next], ['minor', major + '.' + (minor + 1) + '.0'], ['major', (major + 1) + '.0.0']]) {
    bump(level);
    check('v' + expected);
    assert.equal(lockedVersion(root), expected);
    assert.deepEqual(info(), { ...before, version: expected, buildPending: true });
    assert.ok(read('README.ko.md').includes('[v' + expected + ']'));
    assert.equal(read(guide), '# Example\r\n\r\n' + link.replace(tag, 'v' + expected) + '\r\n');
    assert.equal(read('docs/PROGRESS.md'), archived);
    assert.ok(read('CHANGELOG.md').endsWith(history));
    assert.ok(read('CHANGELOG.md').includes('## v' + next + '\n\n- Synthetic update'));
    assert.equal(read(manifest), originalBuild);
  }
  assert.ok(!fs.existsSync(file('.git')));
  console.log('test-release-version: PASS (docs, lock, tag, staged releases and unbuilt checkout)');
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
