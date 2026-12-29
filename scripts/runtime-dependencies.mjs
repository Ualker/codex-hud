import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';
import { lockedVersion, verifyRuntimeImports } from './build-identity.mjs';

const [root, mode, prior] = process.argv.slice(2);
const read = file => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
const require = createRequire(path.join(root, 'package.json'));

// Emit the paths a later launch can check with shell builtins, without starting
// Node. On first use of an old install, also prove it matches the current lock.
function requiredFiles() {
  const manifest = read('package.json');
  const lock = read('package-lock.json');
  const { packages } = lock;
  const lockedRoot = packages?.[''];
  if (!lockedRoot) throw new Error('Missing npm root package in lockfile.');
  const verifying = mode === 'verify';
  if (verifying) {
    if (prior) {
      const version = lockedVersion(root);
      lockedVersion(prior);
      const previous = JSON.parse(fs.readFileSync(path.join(prior, 'package-lock.json'), 'utf8'));
      previous.version = previous.packages[''].version = version;
      if (!isDeepStrictEqual(previous, lock)) throw new Error('Dependency lock changed.');
    }
    for (const key of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
      if (!isDeepStrictEqual(manifest[key] ?? {}, lockedRoot[key] ?? {})) throw new Error('Dependency declarations changed.');
    }
  }
  const hidden = 'node_modules/.package-lock.json';
  const installed = verifying && fs.existsSync(path.join(root, hidden)) ? read(hidden).packages : null;
  const required = [];
  for (const [name, spec] of Object.entries(packages)) {
    if (!name.startsWith('node_modules/')) continue;
    const dir = path.join(root, name);
    const pkg = name + '/package.json';
    const present = fs.existsSync(path.join(root, pkg));
    // npm stores a local link's dev/optional flags on its source entry.
    const metadata = spec.link ? (packages[spec.resolved] ?? spec) : spec;
    // npm may deliberately omit optional or dev-only packages in a deployed
    // runtime. A package listed by the installed lock must still exist.
    if (!present && (metadata.optional || (metadata.dev && mode !== 'build')) && !installed?.[name]) continue;
    if (mode === 'build' && name === 'node_modules/typescript' && !fs.existsSync(path.join(dir, 'bin/tsc'))) {
      throw new Error('Missing TypeScript compiler');
    }
    required.push(pkg);
    if (!present) throw new Error('Missing ' + pkg);
    if (verifying) {
      if (installed && ['version', 'resolved', 'integrity', 'link'].some(k => installed[name]?.[k] !== spec[k])) {
        throw new Error('Installed npm lock differs for ' + name);
      }
      if (spec.link) {
        if (fs.realpathSync(dir) !== fs.realpathSync(path.join(root, spec.resolved))) throw new Error('Different linked package ' + name);
      } else if (read(pkg).version !== spec.version) throw new Error('Different installed version for ' + name);
    }
    if (!metadata.dev) {
      // Resolve the package directory so nested dependencies use their own
      // entrypoint. Type-only and exports-only packages may have no main.
      try {
        const entry = path.relative(fs.realpathSync(dir), require.resolve(dir));
        if (!entry.startsWith('..' + path.sep)) required.push(path.join(name, entry));
      } catch (error) {
        if (read(pkg).main) throw error;
      }
    }
  }
  return required;
}

try {
  const paths = mode === 'imports' ? [] : requiredFiles();
  if (mode === 'imports' || mode === 'verify') await verifyRuntimeImports(root);
  if (paths.length && mode !== 'build') process.stdout.write(paths.join('\0') + '\0');
} catch (error) {
  if (mode === 'imports') process.stderr.write('Cannot load HUD dependencies. Run codex-hud-sync to repair the installation. ' + error.message + '\n');
  else if (mode === 'record') process.stderr.write('Cannot record installed dependencies: ' + error.message + '\n');
  process.exitCode = 1;
}
