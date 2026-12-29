import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../..', import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-dependency-inputs-'));
const checkout = path.join(root, 'codex-hud');
const env = { ...process.env, HOME: path.join(root, 'home'), npm_config_offline: 'true',
  npm_config_cache: path.join(root, 'cache'), npm_config_audit: 'false', npm_config_fund: 'false' };
const write = (file, value) => fs.writeFileSync(path.join(checkout, file), value);
function run(exe, args, expected = true) {
  const result = spawnSync(exe, args, { cwd: checkout, env, encoding: 'utf8', timeout: 30_000 });
  assert.equal(result.status === 0, expected, result.error?.message ?? result.stdout + result.stderr);
  return result;
}
const ensure = expected => run('./install.sh', ['--ensure-runtime'], expected);
const resolveLock = () => run('npm', ['install', '--package-lock-only', '--ignore-scripts']);
const entry = path.join(checkout, 'dist/index.js');
try {
  fs.mkdirSync(checkout);
  fs.mkdirSync(env.HOME);
  const tools = path.join(root, 'bin');
  fs.mkdirSync(tools);
  const probes = path.join(root, 'dependency-checks');
  const verificationCount = () => fs.readFileSync(probes, 'utf8').split('\n').filter(mode => mode === 'verify').length;
  env.HUD_TEST_PROBES = probes;
  env.HUD_TEST_NODE = process.execPath;
  env.PATH = tools + path.delimiter + env.PATH;
  fs.writeFileSync(path.join(tools, 'node'), '#!/bin/sh\ncase "$1" in */runtime-dependencies.mjs) echo "$3" >> "$HUD_TEST_PROBES" ;; esac\nexec "$HUD_TEST_NODE" "$@"\n', { mode: 0o755 });
  fs.mkdirSync(path.join(checkout, 'src'));
  fs.cpSync(path.join(repo, 'scripts'), path.join(checkout, 'scripts'), { recursive: true });
  fs.copyFileSync(path.join(repo, 'install.sh'), path.join(checkout, 'install.sh'));
  fs.mkdirSync(path.join(checkout, 'vendor/fixture'), { recursive: true });
  write('vendor/fixture/package.json', JSON.stringify({ name: 'fixture', version: '1.0.0', main: 'index.js' }));
  write('vendor/fixture/index.js', 'module.exports = "installed";\n');
  const manifest = { name: 'hud-deps-test', version: '1.0.0', private: true, scripts: { build: 'node build.cjs' }, dependencies: {} };
  write('package.json', JSON.stringify(manifest));
  write('build.cjs', [
    'const fs = require("node:fs");',
    'const marker = require("./package.json").dependencies.fixture ? require("fixture") : "initial";',
    'fs.mkdirSync("dist", { recursive: true });',
    'fs.writeFileSync("dist/index.js", marker); fs.writeFileSync("dist/namespace.js", "");',
  ].join('\n'));
  resolveLock();
  ensure();
  assert.equal(fs.readFileSync(entry, 'utf8'), 'initial');
  const stamp = path.join(checkout, 'node_modules/.codex-hud-inputs');
  assert.ok(fs.existsSync(stamp));
  manifest.dependencies.fixture = 'file:vendor/fixture';
  write('package.json', JSON.stringify(manifest));
  const before = fs.statSync(path.join(checkout, 'dist')).ino;
  ensure(false); // npm ci rejects the outdated lock in staging.
  assert.equal(verificationCount(), 1, 'changed package fields are checked against the old lock before reuse');
  assert.equal(fs.existsSync(path.join(checkout, '.cache/legacy-dependency-inputs')), false,
    'a changed dependency declaration must not certify the old installation');
  assert.equal(fs.statSync(path.join(checkout, 'dist')).ino, before);
  assert.equal(fs.readFileSync(entry, 'utf8'), 'initial');
  resolveLock();
  ensure();
  assert.equal(fs.readFileSync(entry, 'utf8'), 'installed');
  const dep = path.join(checkout, 'node_modules/fixture');
  fs.rmSync(dep, { recursive: true });
  ensure();
  assert.ok(fs.existsSync(path.join(dep, 'package.json')), 'a stamp cannot mask a missing installed package');
  // Upgrading from a pre-stamp checkout with a valid npm tree needs no fetch.
  const beforeLegacy = verificationCount();
  fs.rmSync(stamp, { recursive: true });
  const modules = path.join(checkout, 'node_modules');
  const installed = fs.statSync(modules).ino;
  ensure();
  ensure();
  ensure();
  assert.equal(fs.statSync(modules).ino, installed);
  assert.equal(verificationCount() - beforeLegacy, 1,
    'healthy legacy dependencies are verified only once across repeated launches');
  // A release changes the two root version fields. Reuse a verified tree
  // without hiding any change in the actual dependency graph.
  const beforeRelease = verificationCount();
  manifest.version = '1.0.1';
  write('package.json', JSON.stringify(manifest));
  resolveLock();
  ensure();
  ensure();
  assert.equal(fs.statSync(modules).ino, installed, 'release metadata alone must not reinstall dependencies');
  assert.equal(verificationCount() - beforeRelease, 1);
  // A lock-only change must invalidate even a markerless installation.
  const lock = JSON.parse(fs.readFileSync(path.join(checkout, 'package-lock.json')));
  fs.cpSync(path.join(checkout, 'vendor/fixture'), path.join(checkout, 'vendor/next'), { recursive: true });
  lock.packages['vendor/next'] = lock.packages['vendor/fixture'];
  delete lock.packages['vendor/fixture'];
  lock.packages['node_modules/fixture'].resolved = 'vendor/next';
  write('package-lock.json', JSON.stringify(lock));
  const check = run('bash', ['-c', 'source scripts/build-lock.sh; runtime_dependencies_present "$PWD"'], false);
  assert.equal(check.status, 1);
  manifest.version = lock.version = lock.packages[''].version = '1.0.2';
  write('package.json', JSON.stringify(manifest));
  write('package-lock.json', JSON.stringify(lock));
  assert.equal(run('bash', ['-c', 'source scripts/build-lock.sh; adopt_legacy_dependencies "$PWD"'], false).status, 1,
    'a release must not mask a changed dependency resolution');
  // A separately deployed production-only tree still has everything its
  // already compiled renderer needs, and must not fetch omitted dev tools.
  fs.mkdirSync(path.join(checkout, 'vendor/dev-tool'));
  write('vendor/dev-tool/package.json', JSON.stringify({ name:'dev-tool', version:'1.0.0' }));
  manifest.devDependencies = { 'dev-tool':'file:vendor/dev-tool' };
  write('package.json', JSON.stringify(manifest));
  fs.unlinkSync(path.join(checkout,'package-lock.json'));
  resolveLock();
  run('npm', ['ci','--omit=dev','--ignore-scripts']);
  ensure();
  assert.ok(!fs.existsSync(path.join(modules,'dev-tool')), 'keep a healthy offline production install');
  // Only a stale build needs dev dependencies. NODE_ENV and a configured
  // omit list must not keep the staging install from obtaining its compiler.
  env.NODE_ENV = 'production';
  env.npm_config_omit = 'dev';
  fs.appendFileSync(path.join(checkout, 'build.cjs'), '\nrequire.resolve("dev-tool/package.json");\n');
  fs.unlinkSync(entry);
  ensure();
  assert.ok(fs.existsSync(path.join(modules, 'dev-tool/package.json')));
  assert.equal(fs.readFileSync(entry, 'utf8'), 'installed');
  console.log('test-runtime-dependency-inputs: PASS');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
