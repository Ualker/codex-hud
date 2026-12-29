import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { RolloutIdentityError, RolloutParser } from '../../dist/collectors/rollout.js';
import { peekRolloutMetadata } from '../../dist/collectors/rollout-discovery.js';
import { canonicalSessionMeta, makeAgentTestRoot, cleanupAgentTestRoot } from '../helpers/agent-rollout-fixture.mjs';

const root = makeAgentTestRoot();
const file = path.join(root, 'rollout.jsonl');
const replace = id => {
  const next = file + '.next';
  fs.writeFileSync(next, JSON.stringify(canonicalSessionMeta({ id })) + '\n');
  fs.renameSync(next, file);
};
try {
  const parser = new RolloutParser();
  replace('original');
  parser.setRolloutPath(file, 'original');
  assert.equal((await parser.parse()).session.id, 'original');
  // A truncation withdraws the old identity immediately. Until the first
  // newline there is neither confirmation nor a conflicting committed ID.
  const header = JSON.stringify(canonicalSessionMeta({ id: 'original' }));
  const generation = parser.getDiagnostics().generation;
  for (const text of ['', header.slice(0, 70), header]) {
    fs.writeFileSync(file, text);
    assert.equal(peekRolloutMetadata(file).sessionId, null);
    assert.equal((await parser.parse()).session, null);
    assert.equal(parser.getDiagnostics().generation, generation);
    assert.equal(parser.getDiagnostics().pendingBytes, Buffer.byteLength(text));
  }
  fs.appendFileSync(file, '\n');
  assert.equal((await parser.parse()).session.id, 'original');
  assert.equal(peekRolloutMetadata(file).sessionId, 'original');
  fs.writeFileSync(file, '{bad header}\n');
  await assert.rejects(parser.parse(), RolloutIdentityError);
  replace('intruder');
  await assert.rejects(parser.parse(), RolloutIdentityError);
  assert.equal(parser.getCached(), null, 'a rotation invalidates the prior snapshot too');
  await assert.rejects(parser.parse(), RolloutIdentityError, 'no implicit adoption on retry');
  replace('original');
  assert.equal((await parser.parse()).session.id, 'original');
  parser.setRolloutPath(file, 'replacement');
  assert.equal(parser.getCached(), null, 'a new expected identity resets the same path');
  await assert.rejects(parser.parse(), RolloutIdentityError);
  replace('replacement');
  assert.equal((await parser.parse()).session.id, 'replacement');
} finally {
  cleanupAgentTestRoot(root);
}
console.log('test-rollout-binding-identity: PASS');
