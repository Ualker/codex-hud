// Compare only numeric results from the same offline fixture. No checkout paths.
import fs from 'node:fs';

const [before, after] = process.argv.slice(2).map(file => JSON.parse(fs.readFileSync(file, 'utf8')));
for (const key of ['schemaVersion', 'iterations', 'node', 'fileMiB']) {
  if (before[key] !== after[key]) throw new Error('Benchmark inputs differ: ' + key);
}
console.log('### Offline benchmark vs first parent\n');
console.log('| Sample | Parent | Current | Change |\n|---|---:|---:|---:|');
function compare(name, a, b) {
  if (![a, b].every(n => Number.isFinite(n) && n >= 0)) throw new Error('Invalid metric ' + name);
  const change = a > 0 ? ((b - a) / a * 100).toFixed(1) + '%' : '—';
  console.log(`| ${name} | ${a} | ${b} | ${change} |`);
}
for (const row of after.native ?? []) {
  const prior = before.native.find(p => p.mode === row.mode && p.width === row.width);
  if (!prior || !['working', 'ready'].includes(row.mode) || !Number.isInteger(row.width)) throw new Error('Unknown native sample');
  compare(`Native ${row.mode} / ${row.width} columns, ms per response tree`, prior.msPerFrame, row.msPerFrame);
}
for (const row of after.render) {
  const prior = before.render.find(p => p.mode === row.mode && p.rows === row.rows && p.width === row.width);
  if (!prior || !['single', 'overview'].includes(row.mode) || !Number.isInteger(row.rows)) throw new Error('Unknown render sample');
  compare(`${row.mode} / ${row.rows} rows, ms per frame`, prior.msPerFrame, row.msPerFrame);
}
for (const section of ['logs', 'agents']) {
  for (const key of ['coldMs', 'unchangedMs', 'cpuMs', 'eventLoopMaxMs']) {
    compare(`${section} / ${key}`, before[section][key], after[section][key]);
  }
}
compare('Subprocesses', before.subprocesses, after.subprocesses);
console.log('\nSingle-run results depend on runner load. Timing changes are informational.');
