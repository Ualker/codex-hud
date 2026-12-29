import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { publishDiagnostics } from '../../dist/utils/diagnostics.js';

// Hold a real child process in the first write. A second /resume and a
// style change and the first turn must publish without waiting for the 10s heartbeat.
const home = mkdtempSync(join(tmpdir(), 'hud-diagnostic-'));
const before = process.env.PATH;
const file = join(home, 'frames'), release = join(home, 'release');
const frames = () => !existsSync(file) ? [] : readFileSync(file, 'utf8').trim().split('\n')
  .map(line => JSON.parse(Buffer.from(line, 'base64').toString()));
const publish = (id, settingsId, awaitingFirstTurn = false, deepIdle = false) => publishDiagnostics('fixture', {
  namespace: 'private', startedAt: new Date(0),
  binding: { sessionId: id, lastCheckAt: 1, reliability: 'verified', awaitingFirstTurn },
  settingsId, panelOpen: false, sample: () => ({ observed: id }),
}, false, () => {}, deepIdle);
async function expect(count) {
  for (let n = 0; n < 100 && frames().length < count; n++) await delay(20);
  assert.equal(frames().length, count);
}
try {
  process.env.PATH = home + ':' + before;
  writeFileSync(join(home, 'tmux'), '#!/bin/sh\n' +
    'printf "%s\\n" "$5" >> "$(dirname "$0")/frames"\n' +
    'while [ ! -e "$(dirname "$0")/release" ]; do sleep 0.02; done\n', { mode: 0o700 });
  publish('a', 'old');
  await expect(1);
  publish('b', 'old');
  publish('c', 'old', true);
  writeFileSync(release, 'ok');
  await expect(2);
  publish('c', 'new', true);
  await expect(3);
  publish('c', 'new');
  await expect(4);
  publish('c', 'new');
  await delay(120);
  assert.deepEqual(frames().map(d => [d.binding.sessionId, d.observed, d.settingsId, d.binding.awaitingFirstTurn]), [
    ['a', 'a', 'old', false], ['c', 'c', 'old', true], ['c', 'c', 'new', true], ['c', 'c', 'new', false],
  ]);
  const previous = Date.parse(frames().at(-1).updatedAt);
  const clock = Date.now;
  try {
    Date.now = () => previous + 19_999;
    publish('c', 'new', false, true);
    await delay(80);
    assert.equal(frames().length, 4);
    Date.now = () => previous + 20_000;
    publish('c', 'new', false, true);
    await expect(5);
    assert.equal(Date.parse(frames().at(-1).updatedAt), previous + 20_000);
  } finally { Date.now = clock; }
} finally {
  process.env.PATH = before;
  rmSync(home, { recursive: true, force: true });
}
console.log('test-diagnostic-handoff: PASS');
