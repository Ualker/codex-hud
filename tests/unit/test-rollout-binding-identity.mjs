import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { RolloutIdentityError, RolloutParser } from '../../dist/collectors/rollout.js';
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
