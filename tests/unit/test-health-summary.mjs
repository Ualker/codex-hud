import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../../scripts/health-summary.mjs', import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'health-summary-'));
const privateText = 'PRIVATE_内容_\u001b[2J';
const file = path.join(root, 'private report=one.json');
const generatedAt = '2026-01-01T02:03:04.000Z';
const build = 'a'.repeat(12);
const counts = (current, outdated, unknown) => ({ current, outdated, unknown });
const sessions = {
  total: 4, fresh: 3, observers: 3, ready: 1, bound: 1, bindingErrors: 1, builds: counts(1, 1, 1),
  footers: { native: 1, classic: 1, failed: 0, unknown: 1, builds: counts(2, 0, 1) },
};
const share = {
  schemaVersion: 1, generatedAt, build, buildPending: false, errorCount: 0,
  sessions: { ...sessions, unexpected: privateText, footers: { ...sessions.footers, text: privateText } },
  platform: privateText, probes: { any: privateText },
};
const pane = { tmuxSession: 'codex-hud-private-session', pane: '%999', diagnosticsFresh: true,
  runtime: { role: 'observer', binding: { sessionId: privateText }, directory: root } };
const full = {
  schemaVersion: 1, generatedAt, hud: { root, buildId: build + 'b'.repeat(52), buildPending: true },
  errors: [privateText], strict: { issues: [{ message: privateText }, { message: privateText }] },
  summary: { total: 1, fresh: 1, bound: 1, ready: 0, bindingErrors: 0, observers: 1, builds: counts(1, 0, 0),
    footers: { native: 0, classic: 0, failed: 1, unknown: 0, builds: counts(0, 1, 0) } },
  panes: [{ ...pane, footer: { launch: 'override', visible: 'failed', requestBuild: 'outdated' } }],
};

function run(args, input = '', status = 0) {
  const result = spawnSync(process.execPath, [script, ...args], {
    input: typeof input === 'string' ? input : JSON.stringify(input),
    cwd: root, encoding: 'utf8', timeout: 5000, env: { HOME: root, PATH: '' },
  });
  if (result.error) throw result.error;
  const output = result.stdout + result.stderr;
  for (const forbidden of [root, 'private report', 'missing-file', 'PRIVATE_', 'codex-hud-private-session',
    '%999', 'tmuxSession', 'sessionId', '\u001b', 'b'.repeat(52)]) {
    assert.ok(!output.includes(forbidden), 'private diagnostic or path was exposed');
  }
  assert.equal(result.status, status, output);
  if (status) {
    assert.equal(result.stdout, '', 'no partial or misleading summary on failure');
    assert.ok(result.stderr.length > 0);
    return result.stderr;
  }
  assert.equal(result.stderr, '');
  return result.stdout;
}

try {
  fs.writeFileSync(file, JSON.stringify(share));
  const both = ['本机=' + file, 'remote-2=-'];
  const report = JSON.parse(run(['--json', ...both], full));
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.buildConsistency, 'consistent');
  assert.deepEqual(report.environments[0], { name: '本机', generatedAt, build, buildPending: false, errorCount: 0,
    sessions: { ...sessions, footers: { ...sessions.footers, checked: 3 } } });
  assert.equal(report.environments[1].build, build);
  assert.deepEqual(report.totals, {
    environments: 2, knownBuilds: 2, pendingBuilds: 1, errorCount: 2,
    sessions: { total: 5, fresh: 4, observers: 4, bound: 2, ready: 1, bindingErrors: 1, builds: counts(2, 1, 1),
      footers: { checked: 4, native: 1, classic: 1, failed: 1, unknown: 1, builds: counts(2, 1, 1) } },
  });
  const text = run(both, { ...share, build: 'c'.repeat(12) });
  assert.match(text, /build prefixes mixed/);
  assert.match(text, /Footer 6\/8 checked.*2 native.*2 classic.*2 unknown/);
  assert.match(text, /Fresh 6\/8.*observers 6.*binding errors 2/);
  assert.match(run(['test=-'], { ...share, version: '2.3.1', buildVersion: '2.3.1' }), /test · HUD v2\.3\.1 · a{12}/);
  const staged = { ...full, hud: { ...full.hud, version: '2.3.2', buildVersion: '2.3.1' } };
  assert.match(run(['test=-'], staged), /source v2\.3\.2 · HUD v2\.3\.1 · a{12} · build pending/);
  assert.equal(run(['test=-'], { ...share, version: privateText, buildVersion: privateText }), run(['test=-'], share));

  // Legacy --share lacks pane observations. Never turn absent data into zero.
  const older = { ...share, build: undefined, sessions: { ...sessions, observers: undefined, footers: undefined } };
  const legacy = JSON.parse(run(['--json', ...both], older));
  assert.equal(legacy.buildConsistency, 'unknown');
  assert.equal(legacy.totals.sessions.footers, null);
  assert.equal(legacy.totals.sessions.observers, null);
  assert.match(run(['local=-'], older), /Footer n\/a/);
  const raw = { ...full, summary: { ...full.summary, observers: undefined, footers: undefined } };
  const fallback = JSON.parse(run(['--json', 'local=-'], raw)).totals.sessions;
  assert.equal(fallback.observers, 1);
  assert.equal(fallback.footers.failed, 1);
  assert.deepEqual(fallback.footers, { ...full.summary.footers, checked: 1 });
  // Readers can ingest older snapshots without perpetuating retired counters.
  const historical = { ...raw, panes: [{ ...pane, footer: { ...full.panes[0].footer, compact: true } }] };
  assert.deepEqual(JSON.parse(run(['--json', 'local=-'], historical)).totals.sessions, fallback);

  for (const input of [
    '', '{"secret":"PRIVATE_', [], { ...share, schemaVersion: 2 }, { ...share, build: privateText },
    { ...share, sessions: { ...sessions, bound: 2 } }, { ...share, errorCount: -1 },
    { ...share, sessions: { ...sessions, builds: counts(0, 0, 0) } },
    { ...share, sessions: { ...sessions, footers: { ...sessions.footers, unknown: 0.5 } } },
    { ...full, panes: [] }, { ...raw, panes: [{ ...pane, footer: { visible: privateText } }] },
  ]) assert.match(run(both, input, 1), /input 2/);
  for (const args of [[], ['--unknown'], ['bad/name=-'], ['name='], ['a=-', 'b=-'], ['a=-', 'a=' + file],
    ['local=' + root], ['local=' + path.join(root, 'missing-file')]]) run(args, share, 1);
  fs.truncateSync(file, 32 * 1024 * 1024 + 1);
  assert.match(run(['local=' + file], '', 1), /32 MiB/);
  assert.match(run(['--help']), /--doctor --share/);
  console.log('test-health-summary: PASS');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
