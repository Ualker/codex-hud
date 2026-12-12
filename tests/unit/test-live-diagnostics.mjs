import assert from 'node:assert/strict';
import { attentionFor, peerAttention, peerSummary, readPeerSignals } from '../../dist/utils/diagnostics.js';
import { buildState, formatRuntime, summarizeRuntime } from '../../dist/utils/runtime-summary.js';
import { renderPeerSummary } from '../../dist/render/lines/peer-summary.js';
import { visualLength } from '../../dist/render/colors.js';

const now = 1_000_000;
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64');
const owner = process.ppid;
const peer = { namespace: 'mine', at: now, id: 'peer', pid: owner, kind: 'approvals' };
const ad = (fields, prefix = '%1 %1 0 ' + owner) => prefix + ' ' + encode({ ...peer, ...fields });
const signals = readPeerSignals([
  ad({}), ad({ kind: 'issues' }), ad({ id: 'self' }),
  ad({ id: 'second', kind: 'questions' }), ad({ id: 'third', kind: 'issues' }),
  ad({ id: 'future', at: now + 1 }), ad({ id: 'expired', at: now - 30000 }),
  ad({ id: 'other', namespace: 'foreign' }), ad({ id: 'invalid', kind: '__proto__' }),
  ad({ id: 'own', pid: process.pid }, '%2 %2 0 ' + process.pid),
  ad({ id: 'dead' }, '%3 %3 1 ' + owner), ad({ id: 'replaced' }, '%4 %4 0 0'),
  ad({ id: 'wrong' }, '%4 %5 0 ' + owner), '%6 %6 0 77 bad-base64',
].join('\n'), 'mine', now);
assert.equal(signals.length, 5);
const summary = peerSummary('self', signals, now);
assert.deepEqual(summary, { approvals: 1, questions: 1, issues: 1 });
assert.deepEqual([...peerAttention('self', signals, now)], [['peer', 'approvals'], ['second', 'questions'], ['third', 'issues']]);
assert.equal(peerAttention('self', signals, now + 30000).size, 0);
assert.equal(peerSummary('self', signals, now + 30000), undefined);
assert.equal(attentionFor({ turnActivity: { phase: 'awaiting-approval' }, pendingQuestionCount: 1 }), 'approvals');
assert.equal(attentionFor({ pendingQuestionCount: 2 }), 'questions');
for (const phase of ['failed', 'aborted', 'interrupted']) {
  assert.equal(attentionFor({ turnActivity: { phase } }), 'issues');
  for (const flag of ['codexExited', 'pendingBytes', 'paneFreshSession']) {
    assert.equal(attentionFor({ [flag]: 1, turnActivity: { phase } }), undefined);
  }
}
assert.equal(renderPeerSummary({}, 150), null);
assert.match(renderPeerSummary({ peerSummary: { ...summary, approvals: 0, questions: 0 } }, 26), /1 needs attention/);
assert.match(renderPeerSummary({ peerSummary: summary }, 26), /3 need attention/);
for (let width = 1; width <= 120; width++) {
  const text = renderPeerSummary({ peerSummary: summary }, width);
  if (width >= 6) assert.ok(text);
  if (text) assert.ok(visualLength(text) <= width);
}

const first = 'a'.repeat(64), second = 'b'.repeat(64);
const sample = {
  binding: { sessionId: 'a' }, cadence: { deepIdle: true },
  build: { root: '/app', id: first, mtimeMs: 12.34 }, rollout: { pendingBytes: 21 },
  probes: { ps: { count: 2, totalMs: 30, maxMs: 20 }, psTable: { count: 1, totalMs: 20, maxMs: 20 } },
  sqlite: { statements: 20, failures: 1, overBudget: 2, maxMs: 55 },
  resources: { rssBytes: 128 * 1048576, sqliteWorker: { active: true } },
};
const live = runtime => ({ diagnosticsFresh: true, runtime });
const report = summarizeRuntime([
  live(sample), live({ build: { root: '/app', id: second, mtimeMs: 12.34 }, binding: { awaitingSessionId: true } }),
  live({ build: { root: '/other', id: second }, binding: { error: 'test' } }),
  { diagnosticsFresh: false, runtime: sample }, { diagnosticsFresh: false, runtime: null },
], '/app', second);
assert.deepEqual(report.builds, { current: 1, outdated: 1, unknown: 1 });
assert.equal(buildState(sample, '/app', first), 'current');
assert.equal(buildState(sample, '/other', first), 'unknown');
assert.equal(buildState({ build: { root: '/app', mtimeMs: 12.34 } }, '/app', first), 'unknown');
assert.equal(buildState(sample, '/app', null), 'unknown');
assert.equal(report.total, 5);
assert.equal(report.fresh, 3);
assert.equal(report.bound, 1);
assert.equal(report.ready, 1);
assert.equal(report.bindingErrors, 1);
assert.equal(report.memorySamples, 1);
assert.equal(report.pendingBytes, 21);
assert.equal(report.sqliteWorkers, 1);
assert.deepEqual(report.sqlite, sample.sqlite);
assert.deepEqual(report.probes, sample.probes);
const text = formatRuntime(report).join('\n');
assert.match(text, /128\.0 MiB/);
assert.match(text, /ps 2x 15\/20/);
assert.match(text, /--outdated --dry-run/);
assert.doesNotMatch(formatRuntime(summarizeRuntime([], '/a', second)).join('\n'), /0 MiB/);
console.log('test-live-diagnostics: PASS');
