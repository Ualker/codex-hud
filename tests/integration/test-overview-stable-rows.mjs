import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { OverviewCollector } from '../../dist/collectors/overview.js';
import { freezeFileRevision } from '../helpers/frozen-file-revision.mjs';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hud-overview-stable-')));
const originalOpen = fsp.open;
try {
  const when = new Date();
  const date = [String(when.getFullYear()), String(when.getMonth() + 1).padStart(2, '0'), String(when.getDate()).padStart(2, '0')];
  const home = path.join(root, 'codex');
  const sessions = path.join(home, 'sessions');
  const directory = path.join(sessions, ...date);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(root, 'tmux'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  Object.assign(process.env, { HOME: root, CODEX_HOME: home, CODEX_SESSIONS_PATH: sessions,
    PATH: root + path.delimiter + process.env.PATH, AFM_BOUNDARY_CACHE: path.join(root, 'boundaries.json') });
  const record = (type, payload) => JSON.stringify({ type, payload, timestamp: when.toISOString() }) + '\n';
  const event = type => record('event_msg', { type, turn_id: 't' });
  const padding = record('response_item', { type: 'reasoning', content: 'x'.repeat(128 * 1024) });
  const complete = event('task_complete');
  const started = event('task_started');
  const files = Array.from({ length: 36 }, (_, i) => {
    const id = i.toString(16).padStart(6, '0');
    const file = path.join(directory, `rollout-${date.join('-')}T12-00-00-${id}.jsonl`);
    fs.writeFileSync(file, record('session_meta', { id, cwd: root }) + padding + complete);
    return { id, file };
  });

  let bytes = 0, reads = 0;
  fsp.open = async (...args) => {
    const handle = await originalOpen(...args);
    if (typeof args[0] === 'string' && args[0].endsWith('.jsonl')) {
      const read = handle.read.bind(handle);
      handle.read = async (...parameters) => {
        const result = await read(...parameters);
        bytes += result.bytesRead;
        reads++;
        return result;
      };
    }
    return handle;
  };
  syncBuiltinESMExports();
  let now = when.getTime(), rows = [];
  const overview = new OverviewCollector({ shared: false, now: () => now });
  async function tick(priority = rows.slice(0, 8).map(row => row.id)) {
    now += 5001;
    rows = (await overview.refresh(priority)).sessions;
  }
  for (let i = 0; i < 24; i++) await tick();
  assert.equal(rows.length, files.length);
  assert.equal(overview.getDiagnostics().parserCount, 20);
  bytes = reads = 0;
  let refreshing = 0;
  for (let i = 0; i < 12; i++) {
    await tick();
    refreshing += rows.filter(row => row.refreshing).length;
  }
  assert.deepEqual({ reads, bytes, refreshing }, { reads: 0, bytes: 0, refreshing: 0 },
    'complete idle rows must outlive an evicted parser');
  assert.ok(rows.every(row => row.turnActivity?.phase === 'idle'));

  const { file, id } = files[0];
  const restore = freezeFileRevision(file);
  try {
    const content = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, content.slice(0, -complete.length) + started.trimEnd().padEnd(complete.length - 1) + '\n');
    await tick([id]);
    assert.equal(rows.find(row => row.id === id).turnActivity.phase, 'thinking',
      'an equal-length replacement with frozen timestamps still refreshes');
  } finally { restore(); }

  const question = record('response_item', { type: 'function_call', name: 'functions.request_user_input_async',
    call_id: 'batch', arguments: JSON.stringify({ questions: [{ title: 'Continue?' }] }) }) +
    record('response_item', { type: 'function_call_output', call_id: 'batch', output: '{"accepted":true}' });
  for (const entry of files) fs.appendFileSync(entry.file, question);
  for (let i = 0; i < 24; i++) await tick();
  assert.ok(rows.every(row => row.pendingQuestionCount === 1));
  bytes = reads = 0;
  for (let i = 0; i < 12; i++) await tick();
  assert.deepEqual({ reads, bytes }, { reads: 0, bytes: 0 }, 'unchanged receipts do not replay evicted pending logs');
  const stat = fs.statSync(file, { bigint: true });
  fs.writeFileSync(path.join(root, 'afm_codex_questions.json'), JSON.stringify({ [file]: {
    version: 4, ledger_key: file, bootstrap: false, offset: Number(stat.size),
    stamp: [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(Number),
    requests: {}, closed: { 'async:batch:0': { state: 'answered', at: now / 1000, fingerprint: 'a'.repeat(64) } },
  } }));
  await tick([id]);
  assert.equal(rows.find(row => row.id === id).pendingQuestionCount, 0,
    'an external Fleet answer survives the unchanged-file optimization');
  assert.equal(overview.getDiagnostics().parsedLastRefresh, 1, 'only the rollout with a new receipt is rechecked');
  assert.equal(rows.filter(row => row.pendingQuestionCount === 1).length, 35);
  console.log('test-overview-stable-rows: PASS');
} finally {
  fsp.open = originalOpen;
  syncBuiltinESMExports();
  fs.rmSync(root, { recursive: true, force: true });
}
