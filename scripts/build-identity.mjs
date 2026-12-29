import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const manifestName = '.codex-hud-build.json';

export const isVersion = value => typeof value === 'string' && /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/.test(value);

export function sourceVersion(root) {
  const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  if (!isVersion(version)) throw new Error('Expected a stable X.Y.Z version in package.json.');
  return version;
}

export function lockedVersion(root) {
  const version = sourceVersion(root);
  const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
  if (lock.version !== version || lock.packages?.['']?.version !== version) {
    throw new Error('package-lock.json does not match package.json version ' + version + '.');
  }
  return version;
}

// This module lives in the checkout (or staged candidate) being verified.
// Load public entries once without starting the HUD, watchers or tmux probes.
export async function verifyRuntimeImports(root) {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  for (const name of Object.keys(manifest.dependencies ?? {})) await import(name);
}

const executable = /\.(?:[cm]?js|json)$/;
const output = /\.(?:[cm]?js|json|d\.[cm]?ts|map)$/;
const isDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function filesUnder(root, directory, include) {
  const files = [];
  function visit(dir) {
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.name !== manifestName && include.test(entry.name)) files.push(file);
    }
  }
  visit(directory);
  return files.sort();
}

// Length-prefix both fields. A path, an empty file and a file boundary are
// all significant. Absolute checkout paths, inode numbers and times are not.
function fingerprint(root, files, seed = '') {
  const hash = createHash('sha256').update(seed);
  for (const file of files) {
    const value = fs.readFileSync(path.join(root, file));
    hash.update(String(Buffer.byteLength(file)) + ':').update(file);
    hash.update(String(value.length) + ':').update(value);
  }
  return hash.digest('hex');
}

export function buildInputs(root) {
  const files = ['package.json', 'package-lock.json', 'tsconfig.json',
    'scripts/build.mjs', 'scripts/build-identity.mjs', 'scripts/build-identity.d.mts'];
  if (fs.existsSync(path.join(root, '.npmrc'))) files.push('.npmrc');
  return fingerprint(root, files.concat(filesUnder(root, 'src', /\.(?:[cm]?tsx?|json)$/)));
}

export function readManifest(root) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(root, 'dist', manifestName), 'utf8'));
    if (data?.version === 1 && Array.isArray(data.emitted) && isDigest(data.dependencies) &&
        isDigest(data.id) && isDigest(data.inputs) && isDigest(data.outputs)) return data;
  } catch { /* A legacy checkout or a build being activated. */ }
  return null;
}

export function outputFiles(root) {
  return filesUnder(root, 'dist', output);
}

// Check the installed JavaScript too. A partial copy, manual edit or tsc
// --watch can change it without updating the manifest or the entry mtime.
function runtimeId(root, dependencies, version, files = filesUnder(root, 'dist', executable)) {
  if (!files.includes('dist/index.js')) return null;
  const runtime = ['scripts/build-identity.mjs', ...files];
  for (const launcher of ['bin/codex-hud-observer', 'bin/lib/native-codex.sh']) {
    if (fs.existsSync(path.join(root, launcher))) runtime.push(launcher);
  }
  // Bind the displayed release to this build even when the checkout has
  // since advanced and its lockfile can no longer be used for comparison.
  return fingerprint(root, runtime, dependencies + (isVersion(version) ? '/v' + version + '/' : ''));
}

export function currentBuildId(root, manifest = readManifest(root)) {
  try {
    const dependencies = manifest?.dependencies ?? fingerprint(root, ['package-lock.json']);
    return runtimeId(root, dependencies, manifest?.hudVersion);
  } catch {
    // The installer swaps directories. A temporarily missing build proves
    // nothing about the renderer currently running.
    return null;
  }
}

// Never label an old dist with the version from an incoming source checkout.
// Older manifests and modified builds still have a fingerprint, but no proven release.
export function installedBuild(root) {
  const manifest = readManifest(root);
  const id = currentBuildId(root, manifest);
  const version = id && manifest?.id === id && isVersion(manifest.hudVersion) ? manifest.hudVersion : null;
  return { id, version };
}

export function buildState(runtime, root, id) {
  const build = runtime?.build;
  if (!isDigest(id) || !isDigest(build?.id) || typeof build.root !== 'string' || !path.isAbsolute(build.root)) return 'unknown';
  if (build.root !== root) {
    try {
      if (fs.realpathSync(build.root) !== fs.realpathSync(root)) return 'unknown';
    } catch { return 'unknown'; }
  }
  return build.id === id ? 'current' : 'outdated';
}

export function describeBuild(root, inputs) {
  const files = outputFiles(root);
  if (!files.includes('dist/index.js') || !files.includes('dist/namespace.js')) {
    throw new Error('The build did not produce both HUD entrypoints.');
  }
  const dependencies = fingerprint(root, ['package-lock.json']);
  const hudVersion = lockedVersion(root);
  const id = runtimeId(root, dependencies, hudVersion, files.filter(file => executable.test(file)));
  // Include declarations and maps in completeness checks only. A change
  // confined to these development files need not restart an active HUD.
  const outputs = fingerprint(root, files.filter(file => !executable.test(file)), id);
  return { version: 1, hudVersion, inputs, dependencies, outputs, id };
}

// Source and artifacts live in different checkouts during a staged install.
export function matchesBuild(source, artifacts = source) {
  try {
    const data = readManifest(artifacts);
    if (!data || data.inputs !== buildInputs(source)) return false;
    const actual = describeBuild(artifacts, data.inputs);
    return data.hudVersion === actual.hudVersion && data.dependencies === actual.dependencies &&
      data.id === actual.id && data.outputs === actual.outputs;
  } catch { return false; }
}
