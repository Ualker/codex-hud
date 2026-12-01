import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RolloutParser } from '../../dist/collectors/rollout.js';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hud-question-closures-')));
const home = path.join(root, 'codex');
const sessionDir = path.join(home, 'sessions');
fs.mkdirSync(sessionDir, { recursive: true });
const file = path.join(sessionDir, 'rollout-test.jsonl');
const cache = path.join(root, 'afm_codex_questions.json');
process.env.AFM_BOUNDARY_CACHE = path.join(root, 'afm_codex_boundaries.json');
process.env.CODEX_HUD_LOG_FILE = path.join(root, 'hud.log');
const timestamp = '2026-11-16T12:54:03.407Z';
const time = Date.parse(timestamp) / 1000;
const record = (type, payload) => JSON.stringify({ timestamp, type, payload }) + '\n';
const request = (call, titles) => record('response_item', {
  type: 'function_call', name: 'functions.request_user_input_async', call_id: call,
  arguments: JSON.stringify({ questions: titles.map(title => ({ title })) }),
}) + record('response_item', {
  type: 'function_call_output', call_id: call, output: '{"accepted":true}',
});
const closedItem = 'async:batch:1';
const sibling = 'async:batch:0';
const receipt = { state: 'superseded', at: time + 60, fingerprint: 'a'.repeat(64) };
const sessionKey = 'session:[' + JSON.stringify(home) + ', "thread"]';

function cursor() {
  const s = fs.statSync(file, { bigint: true });
  return {
    version: 4, ledger_key: sessionKey, offset: Number(s.size), bootstrap: false,
    stamp: [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].map(Number),
    requests: {}, closed: { [closedItem]: receipt },
  };
}
function publish(entry) {
  fs.writeFileSync(cache + '.new', JSON.stringify({ [file]: entry }));
  fs.renameSync(cache + '.new', cache);
}
function parser() {
  const p = new RolloutParser();
  p.setRolloutPath(file);
  return p;
}

try {
  const header = record('session_meta', { id: 'thread', cwd: root, timestamp });
  fs.writeFileSync(file, header + request('batch', ['First?', 'Second?']));
  const live = parser();
  assert.equal((await live.parse()).pendingQuestionCount, 2);
  for (const mutation of [
    { ledger_key: sessionKey.replace('thread', 'another-thread') },
    { ledger_key: sessionKey.replace(home, home + '-other') },
    { offset: 1 }, { bootstrap: true }, { partial_eof: true },
    { stamp: [0, 0, 0, 0, 0] },
    { requests: { [closedItem]: { accepted: true } } }, // Fleet retained a request with a different fingerprint.
    { closed: {} }, // Absence from Fleet's pending list alone proves nothing.
    { closed: { [closedItem]: { ...receipt, state: 'pending' } } },
    { closed: { [closedItem]: { ...receipt, fingerprint: '' } } },
    { closed: { [closedItem]: { ...receipt, at: time - 1 } } },
  ]) {
    publish({ ...cursor(), ...mutation });
    assert.equal((await live.parse()).pendingQuestionCount, 2);
  }
  fs.writeFileSync(cache, '{');
  assert.equal((await live.parse()).pendingQuestionCount, 2);
  publish(cursor());
  assert.equal((await live.parse()).pendingQuestionCount, 1, 'external settlement on an idle rollout');
  assert.equal((await parser().parse()).pendingQuestionCount, 1, 'fresh renderer reads the same settlement');
  fs.appendFileSync(file, request('new', ['Third?']));
  assert.equal((await live.parse()).pendingQuestionCount, 2, 'append preserves the settlement and adds the new question');
  publish({ ...cursor(), closed: { [closedItem]: receipt, [sibling]: { ...receipt, state: 'cancelled' } } });
  assert.equal((await live.parse()).pendingQuestionCount, 1, 'only the two exact items were closed');
  fs.renameSync(file, file + '.old');
  fs.writeFileSync(file, header + request('batch', ['First?', 'Replacement?']));
  assert.equal((await live.parse()).pendingQuestionCount, 2, 'a replaced rollout cannot inherit the old cursor');

  const answer = JSON.stringify({ type: 'response_item', timestamp: new Date((time + 5) * 1000).toISOString(),
    payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '> Same title?\n\nYes.' }] } });
  fs.writeFileSync(file, header + request('batch', ['Same title?', 'Same title?']) + answer + '\n');
  publish({ ...cursor(), closed: { [sibling]: { ...receipt, at: time + 10 } } });
  assert.equal((await parser().parse()).pendingQuestionCount, 1, 'a later closure cannot disambiguate an earlier quote');
  publish({ ...cursor(), closed: { [sibling]: { ...receipt, at: time + 1 } } });
  assert.equal((await parser().parse()).pendingQuestionCount, 0, 'one title was unique by the time the user answered');
  console.log('test-fleet-question-closures: PASS');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
