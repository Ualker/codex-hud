import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readCodexConfigStrict, readCodexConfigStrictAsync } from '../../dist/collectors/codex-config.js';
import { collectCodexAssetBreakdown } from '../../dist/collectors/codex-assets.js';
import { peekRolloutMetadata } from '../../dist/collectors/rollout-discovery.js';
import { readFileVersion } from '../../dist/utils/file-version.js';
import { InvalidJsonlRecord, jsonlLineIdentity, readCompleteJsonl, scanCompleteJsonl } from '../../dist/utils/jsonl-tail.js';
import { isRootRolloutForCwd } from '../../dist/utils/rollout-wake.js';
import { canonicalSessionMeta } from '../helpers/agent-rollout-fixture.mjs';

async function exerciseReaders(root) {
  const config = path.join(root, 'config.toml');
  const rollout = path.join(root, 'sample.jsonl');
  const skill = path.join(root, 'skills', 'test', 'SKILL.md');
  fs.mkdirSync(path.dirname(skill), { recursive: true });
  fs.mkdirSync(path.join(root, '.git'));
  assert.deepEqual(readCodexConfigStrict(), {});
  assert.deepEqual(await readCodexConfigStrictAsync(), {});
  execFileSync('mkfifo', [rollout, skill]);
  fs.symlinkSync(rollout, config);
  const invalid = /not a regular file/;
  assert.throws(readCodexConfigStrict, invalid);
  await assert.rejects(readCodexConfigStrictAsync(), invalid);
  assert.throws(() => readFileVersion(rollout), invalid);
  assert.equal(peekRolloutMetadata(rollout), null);
  assert.equal(await isRootRolloutForCwd(rollout, root), false);
  await assert.rejects(readCompleteJsonl(rollout, 0), invalid);
  await assert.rejects(scanCompleteJsonl(rollout, 0, () => {}), invalid);
  const record = new InvalidJsonlRecord(rollout, jsonlLineIdentity(0, Buffer.from('x')), new Error());
  await assert.rejects(record.stillPresent(), invalid);
  assert.equal((await collectCodexAssetBreakdown(root)).codexSkillsCount, 0);
  assert.ok(fs.lstatSync(rollout).isFIFO());
  assert.ok(fs.lstatSync(skill).isFIFO());

  // Dotfile symlinks and rollouts under a symlinked sessions root are supported.
  fs.unlinkSync(rollout);
  fs.writeFileSync(rollout, 'model = "test-model"\n');
  assert.equal(readCodexConfigStrict().model, 'test-model');
  assert.equal((await readCodexConfigStrictAsync()).model, 'test-model');
  const alias = path.join(root, 'alias.jsonl');
  fs.symlinkSync(rollout, alias);
  fs.writeFileSync(rollout, JSON.stringify(canonicalSessionMeta({ cwd: root })) + '\n');
  assert.equal(peekRolloutMetadata(alias).cwd, root);
  assert.equal(await isRootRolloutForCwd(alias, root), true);
  assert.equal((await readCompleteJsonl(alias, 0)).records.length, 1);
}

if (process.argv[2] === '--probe') {
  await exerciseReaders(process.env.CODEX_HOME);
} else {
  // A synchronous open on a pipe prevents timers in that process from firing.
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hud-regular-file-')));
  try {
    const probe = spawnSync(process.execPath, [process.argv[1], '--probe'], {
      env: { ...process.env, HOME: root, CODEX_HOME: root, CODEX_ADMIN_SKILLS_DIR: path.join(root, 'admin') },
      timeout: 5000, encoding: 'utf8', killSignal: 'SIGKILL',
    });
    assert.ifError(probe.error);
    assert.equal(probe.status, 0, probe.stderr);
    console.log('test-regular-file: PASS');
  } finally {
    fs.rmSync(root, { recursive: true });
  }
}
