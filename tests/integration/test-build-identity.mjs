import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildState, currentBuildId, manifestName, matchesBuild, readManifest } from '../../scripts/build-identity.mjs';

const repo = fileURLToPath(new URL('../..', import.meta.url));
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hud-build-')));
const candidate = path.join(root, 'candidate'), active = path.join(root, 'active');
const env = { ...process.env, HOME: path.join(root, 'home'), npm_config_offline: 'true',
  npm_config_update_notifier: 'false', npm_config_cache: path.join(root, 'cache') };
const run = (cwd, command, ...args) => execFileSync(command, args, { cwd, env, encoding: 'utf8', timeout: 30000 });
const file = name => path.join(active, name);
const build = cwd => run(cwd, 'npm', 'run', 'build');
const required = () => run(active, 'bash', '-c',
  'source scripts/build-lock.sh; if runtime_needs_build "$PWD"; then echo pending; else echo current; fi').trim();
function modifyPreservingTime(name, verify) {
  const target = file(name);
  const before = fs.readFileSync(target);
  const time = new Date(1700000000000);
  fs.utimesSync(target, time, time);
  fs.appendFileSync(target, ' ');
  fs.utimesSync(target, time, time);
  assert.equal(fs.statSync(target).mtimeMs, time.getTime());
  assert.equal(required(), 'pending', name + ' content changed without an mtime change');
  verify();
  fs.writeFileSync(target, before);
  assert.equal(required(), 'current', name + ' restored with another timestamp');
}

try {
  fs.mkdirSync(env.HOME);
  fs.mkdirSync(candidate);
  fs.mkdirSync(path.join(candidate, 'src'));
  for (const name of ['scripts', 'package.json', 'package-lock.json', 'tsconfig.json', 'install.sh']) {
    fs.cpSync(path.join(repo, name), path.join(candidate, name), { recursive: true });
  }
  fs.symlinkSync(path.join(repo, 'node_modules'), path.join(candidate, 'node_modules'), 'dir');
  fs.writeFileSync(path.join(candidate, 'src/index.ts'), "export { value } from './value.js';\n");
  fs.writeFileSync(path.join(candidate, 'src/namespace.ts'), "console.log('0123456789abcdef');\n");
  fs.writeFileSync(path.join(candidate, 'src/value.ts'), 'export const value = 123;\n');
  build(candidate);
  const original = currentBuildId(candidate);
  assert.match(original, /^[a-f0-9]{64}$/);
  assert.equal(readManifest(candidate).id, original);
  // Simulate the installer's prebuilt worktree followed by a fast-forward.
  // Every source file in the live checkout now has a later mtime.
  fs.cpSync(candidate, active, { recursive: true, verbatimSymlinks: true });
  const future = new Date(Date.now() + 60000);
  for (const source of fs.readdirSync(file('src'))) fs.utimesSync(file('src/' + source), future, future);
  assert.ok(matchesBuild(active, candidate));
  assert.equal(required(), 'current');
  const runtime = { build: { root: active, id: original } };
  assert.equal(buildState(runtime, active, currentBuildId(active)), 'current');
  assert.equal(buildState(runtime, candidate, original), 'unknown', 'never mark a different installation');
  build(active);
  assert.equal(currentBuildId(active), original, 'recompiling unchanged bytes is not a renderer update');
  for (const name of ['src/value.ts', 'tsconfig.json', 'package.json', 'package-lock.json']) {
    modifyPreservingTime(name, () => {
      assert.equal(matchesBuild(active, candidate), false, 'staging rejects changed input ' + name);
      assert.equal(currentBuildId(active), original, 'editing source cannot update running code');
    });
  }
  modifyPreservingTime('dist/value.js', () => {
    assert.equal(buildState(runtime, active, currentBuildId(active)), 'outdated');
  });
  for (const name of ['dist/value.js', 'dist/value.js.map', 'dist/value.d.ts', 'dist/value.d.ts.map']) {
    fs.renameSync(file(name), file('held'));
    assert.equal(required(), 'pending', 'missing output ' + name);
    fs.renameSync(file('held'), file(name));
  }
  fs.renameSync(file('dist'), file('held'));
  assert.equal(currentBuildId(active), null, 'a checkout mid-activation cannot report a usable build');
  fs.renameSync(file('held'), file('dist'));

  fs.writeFileSync(file('src/added.ts'), 'export const more = 456;\n');
  assert.equal(required(), 'pending', 'detect added sources');
  build(active);
  assert.notEqual(currentBuildId(active), original);
  fs.unlinkSync(file('src/added.ts'));
  assert.equal(required(), 'pending', 'detect deleted sources');
  fs.writeFileSync(file('dist/notes.txt'), 'user-owned');
  build(active);
  assert.equal(currentBuildId(active), original, 'direct builds retire output from deleted sources');
  assert.equal(fs.existsSync(file('dist/added.js')), false);
  assert.equal(fs.readFileSync(file('dist/notes.txt'), 'utf8'), 'user-owned');

  const manifest = file('dist/' + manifestName);
  const previous = fs.readFileSync(manifest, 'utf8');
  fs.writeFileSync(file('src/value.ts'), 'export const value: string = 123;\n');
  const failure = spawnSync('npm', ['run', 'build'], { cwd: active, env, timeout: 30000, encoding: 'utf8' });
  assert.notEqual(failure.status, 0);
  assert.match(failure.stdout, /TS2322/);
  assert.equal(fs.readFileSync(manifest, 'utf8'), previous);
  assert.equal(currentBuildId(active), original, 'failed compilation keeps the prior runtime intact');
  fs.writeFileSync(file('src/value.ts'), 'export const value = 123;\n');
  fs.unlinkSync(manifest);
  assert.equal(required(), 'pending', 'legacy source checkout needs one build to establish its inputs');
  assert.equal(buildState({ build: { root: active, mtimeMs: 123 } }, active, original), 'unknown');
  fs.writeFileSync(manifest, '{invalid');
  assert.equal(required(), 'pending');
  build(active);
  assert.equal(required(), 'current');
  console.log('test-build-identity: PASS');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
