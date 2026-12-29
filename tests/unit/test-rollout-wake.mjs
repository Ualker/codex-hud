import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isRootRolloutForCwd } from '../../dist/utils/rollout-wake.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-wake-'));
try {
  const file = path.join(dir, 'test.jsonl');
  const cwd = fs.realpathSync(dir);
  const accepts = payload => {
    fs.writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { cwd, ...payload } }) + '\n');
    return isRootRolloutForCwd(file, cwd);
  };
  assert.equal(await accepts({ source: 'cli' }), true);
  assert.equal(await accepts({ source: { subagent: { thread_spawn: {} } } }), false);
  assert.equal(await accepts({ source: 'cli', thread_source: 'subagent' }), false);
  const fork = { source: 'vscode', forked_from_id: '019f3333-3333-7333-8333-333333333333' };
  assert.equal(await accepts({ ...fork, thread_source: 'tui_side_chat', attached_thread: true }), false,
    'a persisted /side must not trigger a root scan');
  assert.equal(await accepts({ ...fork, thread_source: 'user' }), true, 'a normal /fork still wakes the finder');
  assert.equal(await accepts({ source: 'cli', cwd: os.homedir() }), false);
  assert.equal(await isRootRolloutForCwd(file + '.missing', cwd), false);
  fs.writeFileSync(file, '{partial');
  assert.equal(await isRootRolloutForCwd(file, cwd), false);
  console.log('test-rollout-wake: PASS');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
