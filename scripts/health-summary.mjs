#!/usr/bin/env node
// Read snapshots locally. Only the caller's aliases, build prefixes and
// allowlisted counters can reach either output format.
import { createReadStream, statSync } from 'node:fs';

const maxInputMiB = 32;
const usage = `node scripts/health-summary.mjs [--json] name=FILE [name=FILE ...]
Use one report per environment. Use - once for stdin. Each input may contain up to ${maxInputMiB} MiB.
Public names start with a letter or digit and may include dots, dashes and underscores (32 characters max).
Prefer codex-hud --doctor --share. Full --doctor --json reports also work.
  codex-hud --doctor --share | node scripts/health-summary.mjs local=- other=other.json
Missing measurements appear as n/a (null in JSON). Build comparisons use 12 hex digits.`;

function check(condition) {
  if (!condition) throw new Error('Invalid report');
}

function count(value) {
  check(Number.isSafeInteger(value) && value >= 0);
  return value;
}

function builds(value, expected) {
  const current = count(value.current), outdated = count(value.outdated), unknown = count(value.unknown);
  check(current + outdated + unknown === expected);
  return { current, outdated, unknown };
}

const states = ['native', 'classic', 'failed', 'unknown'];
function footerCounts(value, fresh) {
  const visible = Object.fromEntries(states.map(key => [key, count(value[key])]));
  const checked = Object.values(visible).reduce((a, b) => a + b);
  const migrated = count(value.migrated);
  const compact = value.compact === undefined ? null : count(value.compact);
  // Compact fallback can be visible alongside the classic Codex footer.
  check(checked <= fresh && migrated <= checked && (compact === null || compact <= checked));
  return { checked, ...visible, migrated, compact, builds: builds(value.builds, checked) };
}

// An older full report can have observations but no aggregate. A missing
// observation is distinct from a screen that was checked and was ambiguous.
function paneFooters(panes) {
  const rows = panes.filter(p => p.footer !== undefined).map(p => p.footer);
  if (!rows.length) return null;
  const versions = ['current', 'outdated', 'unknown'];
  check(rows.every(row => states.includes(row.visible) && versions.includes(row.requestBuild) &&
    (row.compact === undefined || typeof row.compact === 'boolean')));
  const tally = (key, values) => Object.fromEntries(values.map(v => [v, rows.filter(r => r[key] === v).length]));
  return { ...tally('visible', states), migrated: rows.filter(r => r.launch === 'migrated').length,
    compact: rows.every(r => r.compact !== undefined) ? rows.filter(r => r.compact).length : undefined,
    builds: tally('requestBuild', versions) };
}

function project(report, name) {
  const shared = report.sessions !== undefined;
  check(report.schemaVersion === 1 && shared !== (report.summary !== undefined));
  const generatedAt = report.generatedAt ?? null;
  if (generatedAt !== null) check(typeof generatedAt === 'string' && new Date(generatedAt).toISOString() === generatedAt);
  const stats = shared ? report.sessions : report.summary;
  const build = shared ? report.build : report.hud.buildId;
  check(build == null || (typeof build === 'string' && (shared ? /^[a-f0-9]{12}$/ : /^[a-f0-9]{64}$/).test(build)));
  const buildPending = shared ? report.buildPending : report.hud.buildPending;
  check(typeof buildPending === 'boolean');
  const total = count(stats.total), fresh = count(stats.fresh);
  const bound = count(stats.bound), ready = count(stats.ready), bindingErrors = count(stats.bindingErrors);
  check(fresh <= total && bound + ready + bindingErrors <= fresh);
  let errorCount, observers = stats.observers, footers = stats.footers;
  if (shared) {
    errorCount = count(report.errorCount);
  } else {
    check(Array.isArray(report.errors) && Array.isArray(report.panes) && report.panes.length === total);
    check(report.panes.every(p => typeof p.diagnosticsFresh === 'boolean'));
    if (report.strict !== undefined) check(Array.isArray(report.strict.issues) && report.strict.issues.length >= report.errors.length);
    errorCount = report.strict?.issues.length ?? report.errors.length;
    const live = report.panes.filter(p => p.diagnosticsFresh === true);
    check(live.length === fresh);
    if (observers === undefined) observers = live.filter(p => p.runtime?.role === 'observer').length;
    if (footers === undefined) footers = paneFooters(live);
  }
  if (observers !== undefined) check(count(observers) <= fresh);
  return { name, generatedAt, build: build?.slice(0, 12) ?? null, buildPending, errorCount,
    sessions: { total, fresh, observers: observers ?? null, bound, ready, bindingErrors,
      builds: builds(stats.builds, fresh), footers: footers == null ? null : footerCounts(footers, fresh) } };
}

// Sum only the projected numeric tree. A partial measurement must never
// become a deceptively complete zero in the combined snapshot.
function sum(values) {
  if (values.includes(null)) return null;
  if (typeof values[0] === 'number') return count(values.reduce((a, b) => a + b));
  return Object.fromEntries(Object.keys(values[0]).map(key => [key, sum(values.map(row => row[key]))]));
}

function summarize(environments) {
  const ids = environments.map(row => row.build).filter(Boolean);
  const buildConsistency = new Set(ids).size > 1 ? 'mixed' :
    ids.length === environments.length ? 'consistent' : 'unknown';
  const totals = { environments: environments.length, knownBuilds: ids.length,
    pendingBuilds: environments.filter(row => row.buildPending).length,
    errorCount: sum(environments.map(row => row.errorCount)), sessions: sum(environments.map(row => row.sessions)) };
  return { schemaVersion: 1, buildConsistency, environments, totals };
}

function format({ environments, buildConsistency, totals }) {
  const buildLine = b => `${b.current} current / ${b.outdated} outdated / ${b.unknown} unknown`;
  const group = (title, { errorCount, sessions: s }) => {
    const f = s.footers;
    return [
      title,
      `  Fresh ${s.fresh}/${s.total} · observers ${s.observers ?? 'n/a'} · bound ${s.bound} · ready ${s.ready} · binding errors ${s.bindingErrors} · doctor errors ${errorCount}`,
      '  HUD builds ' + buildLine(s.builds),
      ...(f ? [
        `  Footer ${f.checked}/${s.total} checked · ${f.native} native / ${f.classic} classic / ${f.failed} failed / ${f.unknown} unknown · migrated ${f.migrated} · compact ${f.compact ?? 'n/a'}`,
        '  Provider builds ' + buildLine(f.builds),
      ] : ['  Footer n/a']),
    ].join('\n');
  };
  const rows = environments.map(row => group([row.name, row.build ?? 'unknown build',
    row.buildPending && 'build pending', row.generatedAt].filter(Boolean).join(' · '), row));
  const title = `Total · ${totals.environments} environments · build prefixes ${buildConsistency} (${totals.knownBuilds} known, ${totals.pendingBuilds} pending)`;
  if (rows.length > 1) rows.push(group(title, totals));
  return rows.join('\n\n');
}

async function read(file) {
  const limit = maxInputMiB * 1024 * 1024;
  if (file !== '-') {
    const stat = statSync(file);
    check(stat.isFile() && stat.size <= limit);
  }
  const stream = file === '-' ? process.stdin : createReadStream(file);
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    check(size <= limit);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function main(args) {
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) return console.log(usage);
  const json = args[0] === '--json';
  if (json) args.shift();
  const inputs = [], names = new Set();
  for (const arg of args) {
    const split = arg.indexOf('='), name = arg.slice(0, split), file = arg.slice(split + 1);
    if (split <= 0 || !file || !/^[\p{L}\p{N}][\p{L}\p{N}_.-]{0,31}$/u.test(name) || names.has(name) ||
        (file === '-' && inputs.some(item => item.file === '-'))) throw new Error(usage);
    names.add(name);
    inputs.push({ name, file });
  }
  if (!inputs.length) throw new Error(usage);
  const environments = [];
  for (const { name, file } of inputs) {
    // Never forward filesystem errors, parser snippets, stderr or stack traces.
    const index = environments.length + 1;
    let text;
    try { text = await read(file); }
    catch { throw new Error(`Cannot read input ${index} (expected a file or stdin, up to ${maxInputMiB} MiB).`); }
    try { environments.push(project(JSON.parse(text), name)); }
    catch { throw new Error(`Invalid doctor report at input ${index} (expected schema version 1 and consistent counters).`); }
  }
  const result = summarize(environments);
  console.log(json ? JSON.stringify(result, null, 2) : format(result));
}

main(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
