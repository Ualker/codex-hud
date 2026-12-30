import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildInputs, describeBuild, lockedVersion, manifestName, matchesBuild, outputFiles, readManifest, verifyRuntimeImports } from './build-identity.mjs';

const posixPath = value => value.split(path.sep).join('/');

function compile(root) {
  const inputs = buildInputs(root);
  lockedVersion(root); // Reject a partial version bump before tsc writes to dist.
  const previous = readManifest(root);
  const tsc = path.join(root, 'node_modules/typescript/bin/tsc');
  const result = spawnSync(process.execPath, [tsc, '--noEmitOnError', '--listEmittedFiles'], {
    encoding: 'utf8', stdio: ['inherit', 'pipe', 'inherit'], maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  const emitted = new Set();
  for (const line of result.stdout.split(/\r?\n/)) {
    if (line.startsWith('TSFILE: ')) emitted.add(posixPath(path.relative(root, line.slice(8))));
    else if (line) console.log(line);
  }
  if (result.status !== 0) return result.status ?? 1;
  if (!emitted.has('dist/index.js') || !emitted.has('dist/namespace.js')) {
    throw new Error('TypeScript did not emit the HUD entrypoints.');
  }
  if (inputs !== buildInputs(root)) throw new Error('Build inputs changed during compilation. Retry the build.');

  // Direct npm builds reuse dist. Retire output of deleted sources only
  // when an earlier successful build explicitly recorded emitting it.
  const owned = new Set(previous?.emitted ?? []);
  const available = new Set(outputFiles(root));
  for (const file of emitted) {
    if (!available.has(file)) throw new Error('Missing TypeScript output: ' + file);
  }
  for (const file of available) {
    if (owned.has(file) && !emitted.has(file)) fs.unlinkSync(path.join(root, file));
  }
  const manifest = { ...describeBuild(root, inputs), emitted: [...emitted].sort() };
  const target = path.join(root, 'dist', manifestName);
  const temporary = target + '.' + process.pid + '.tmp';
  try {
    fs.writeFileSync(temporary, JSON.stringify(manifest) + '\n', { flag: 'wx' });
    fs.renameSync(temporary, target);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  return 0;
}

if (process.argv[2] === 'check') {
  const [source, target] = process.argv.slice(3);
  const namespace = target === '--namespace';
  if (!matchesBuild(source, namespace ? source : target)) {
    process.exitCode = 1;
  } else if (namespace) {
    // Share the normal startup probe. A broken transitive module must go
    // through --ensure-runtime before a new tmux session is allocated.
    try {
      await verifyRuntimeImports(source);
      if (fs.existsSync(path.join(source, 'dist/utils/codex-path.js'))) {
        const { getCodexDataNamespace } = await import('../dist/utils/codex-path.js');
        process.stdout.write(getCodexDataNamespace());
      }
    } catch (error) {
      console.error('Cannot load HUD runtime:', error.message);
      process.exitCode = 1;
    }
  }
} else if (process.argv.length === 2) {
  process.exitCode = compile(process.cwd());
} else {
  throw new Error('Usage: node scripts/build.mjs [check SOURCE [ARTIFACTS|--namespace]]');
}
