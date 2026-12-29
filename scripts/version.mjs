import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installedBuild, lockedVersion, matchesBuild, sourceVersion } from './build-identity.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const file = name => path.join(root, name);
const read = name => fs.readFileSync(file(name), 'utf8');

function show(json) {
  const version = sourceVersion(root);
  const { id: buildId, version: buildVersion } = installedBuild(root);
  const buildPending = !matchesBuild(root);
  let revision = null, dirty = null;
  // An archive extracted inside another repository must not claim its commit.
  if (fs.existsSync(file('.git'))) {
    const git = (...args) => execFileSync('git', ['--no-optional-locks', ...args],
      { cwd: root, encoding: 'utf8', stdio: 'pipe', timeout: 3000 }).trim();
    try {
      revision = git('rev-parse', '--verify', 'HEAD');
      dirty = !!git('status', '--porcelain');
    } catch { /* Git is optional. Report unavailable evidence as unknown. */ }
  }
  if (json) return console.log(JSON.stringify({ version, revision, dirty, buildVersion, buildId, buildPending }));
  const rev = revision ? revision.slice(0, 7) + (dirty == null ? '?' : dirty ? '-dirty' : '') : 'unknown';
  const release = buildVersion === version ? '' : buildVersion ? 'v' + buildVersion + ' ' : 'version unknown ';
  const build = buildId ? release + buildId.slice(0, 12) : 'missing';
  console.log('codex-hud ' + version + ' (' + rev + ') · build ' + build + (buildPending ? ' · rebuild pending' : ''));
}

// The version link is the only managed text in each guide. Leave CLI versions,
// dependency floors, benchmark results and historical release notes alone.
function guides(version) {
  const links = new Map();
  for (const name of fs.readdirSync(root).filter(n => /^README(?:\.[\w-]+)?\.md$/.test(n))) {
    links.set(name, '# Codex HUD [v' + version + '](./CHANGELOG.md)');
  }
  links.set('CLAUDE.md', '[Codex HUD v' + version + '](./CHANGELOG.md)');
  for (const dir of ['doc', 'docs']) {
    for (const name of fs.readdirSync(file(dir))) {
      if (!name.endsWith('.md') || dir + '/' + name === 'docs/PROGRESS.md') continue;
      links.set(dir + '/' + name, '[Codex HUD v' + version + '](../CHANGELOG.md)');
    }
  }
  return links;
}

const changelog = 'CHANGELOG.md';
const upcoming = '## Unreleased / 待发布';
function check(tag) {
  const version = lockedVersion(root);
  if (tag !== undefined && tag !== 'v' + version) throw new Error('Expected tag v' + version + ', got ' + tag);
  const links = guides(version);
  for (const required of ['README.md', 'README.zh.md', 'README.ja.md', 'README.ko.md', 'doc/README.md',
    'docs/CONFIGURATION.md', 'docs/DEVELOPMENT.md', 'docs/PERFORMANCE.md', 'docs/RUNTIME.md', 'docs/TROUBLESHOOTING.md']) {
    if (!links.has(required)) throw new Error('Missing ' + required);
  }
  for (const [name, link] of links) {
    const lines = read(name).split(/\r?\n/);
    const labels = lines.filter(line => /^(?:# Codex HUD \[v|\[Codex HUD v)/.test(line));
    if (!lines.slice(0, 12).includes(link) || labels.length !== 1) {
      throw new Error(name + ' must include one version link near the top: ' + link);
    }
  }
  const headings = read(changelog).split(/\r?\n/).filter(line => line.startsWith('## '));
  const releases = headings.filter(line => line === upcoming || line.startsWith('## v'));
  if (headings[0] !== upcoming || headings[1] !== '## v' + version || new Set(releases).size !== releases.length) {
    throw new Error('Expected ' + upcoming + ' followed by ## v' + version + ' in ' + changelog);
  }
  return version;
}

function bump(level) {
  if (!['patch', 'minor', 'major'].includes(level)) throw new Error('Usage: npm run bump -- patch|minor|major');
  const previous = check();
  const links = guides(previous);
  const packages = ['package.json', 'package-lock.json'];
  const originals = new Map([...packages, ...links.keys(), changelog].map(name => [name, read(name)]));
  const updates = new Map();
  // Run npm on private copies. A failed npm command cannot partially update the checkout.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-version-'));
  try {
    for (const name of packages) fs.writeFileSync(path.join(dir, name), originals.get(name));
    execFileSync('npm', ['version', level, '--no-git-tag-version', '--ignore-scripts'], { cwd: dir, stdio: 'pipe' });
    const next = lockedVersion(dir);
    for (const name of packages) updates.set(name, fs.readFileSync(path.join(dir, name), 'utf8'));
    for (const [name, link] of links) updates.set(name, originals.get(name).replace(link, link.replace(previous, next)));
    const notes = originals.get(changelog);
    const newline = notes.includes('\r\n') ? '\r\n' : '\n';
    updates.set(changelog, notes.replace(new RegExp('^' + upcoming + '$', 'm'), upcoming + newline + newline + '## v' + next));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const written = [];
  try {
    for (const [name, content] of updates) {
      if (!fs.lstatSync(file(name)).isFile() || read(name) !== originals.get(name)) throw new Error('File changed: ' + name);
      fs.writeFileSync(file(name), content);
      written.push(name);
    }
    console.log('Codex HUD v' + check() + ' · Review ' + changelog + ' before publishing.');
  } catch (error) {
    for (const name of written) if (read(name) === updates.get(name)) fs.writeFileSync(file(name), originals.get(name));
    throw error;
  }
}

const [action, value, ...rest] = process.argv.slice(2);
try {
  if (rest.length) throw new Error('Unexpected version arguments.');
  if (action === 'show' && (value === undefined || value === '--json')) show(value === '--json');
  else if (action === 'check') console.log('Codex HUD v' + check(value) + ' · versions match');
  else if (action === 'bump') bump(value);
  else throw new Error('Expected show [--json], check [vX.Y.Z] or bump patch|minor|major.');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
