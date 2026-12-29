import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { AccountQuota, ACCOUNT_LIMITS_INTERVAL_MS } from '../../dist/collectors/account-quota.js';
import { findLatestAccountRateLimits } from '../../dist/collectors/account-limits.js';
import { writeSharedSnapshot } from '../../dist/utils/shared-snapshot.js';
import { canonicalSessionMeta, writeRolloutFile } from '../helpers/agent-rollout-fixture.mjs';

// The collector resolves symlinks such as /tmp -> /private/tmp on macOS.
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hud-quota-empty-')));
process.env.HOME = root;
process.env.CODEX_HOME = path.join(root, '.codex');
process.env.XDG_STATE_HOME = path.join(root, 'state');
delete process.env.CODEX_SESSIONS_PATH;
delete process.env.TMUX;
const now = new Date();
const dateDirectory = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('/');
const padding = { type: 'response_item', timestamp: now.toISOString(), payload: { type: 'reasoning', encrypted_content: 'x'.repeat(8200) } };
const open = fsp.open;
let tailBytes = 0;
let boundaryBytes = 0;
let appendOffset;
let unreadable;
try {
  const files = Array.from({ length: 24 }, (_, i) => {
    const id = `12000000-0000-7000-8000-${String(i).padStart(12, '0')}`;
    return writeRolloutFile(process.env.CODEX_HOME, { sessionId: id, relativeDir: dateDirectory,
      records: [canonicalSessionMeta({ id }), ...Array(40).fill(padding)] });
  });
  fsp.open = async (file, ...args) => {
    if (path.basename(file) === unreadable) throw new Error('temporarily unreadable test tail');
    const handle = await open(file, ...args);
    if (file.endsWith('.jsonl')) {
      const read = handle.read.bind(handle);
      const boundary = (file === files[0] && appendOffset !== undefined
        ? appendOffset : (await handle.stat()).size - 256 * 1024) - 1;
      handle.read = async (...params) => {
        const result = await read(...params);
        // The single preceding byte proves whether the tail starts on a line.
        if (params[3] === boundary && params[2] === 1) boundaryBytes += result.bytesRead;
        else tailBytes += result.bytesRead;
        return result;
      };
    }
    return handle;
  };
  syncBuiltinESMExports();

  const firstHud = new AccountQuota('empty', () => files[0]);
  assert.equal(await firstHud.refresh(), null);
  assert.equal(tailBytes, 24 * 256 * 1024);
  assert.equal(boundaryBytes, 24, 'one alignment byte per file, outside the 256 KiB content budget');
  tailBytes = boundaryBytes = 0;
  assert.equal(await findLatestAccountRateLimits(files), null);
  assert.equal(tailBytes, 0, 'an unscoped scan reuses verified file versions even after the shared result expires');

  assert.equal(boundaryBytes, 0, 'cache hits do not read the alignment byte');

  const module = new URL('../../dist/collectors/account-quota.js', import.meta.url).href;
  const peer = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import fsp from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import { AccountQuota } from ${JSON.stringify(module)};
    const open = fsp.open;
    let tails = 0;
    fsp.open = (...args) => { if (args[0].endsWith('.jsonl')) tails++; return open(...args); };
    syncBuiltinESMExports();
    const reading = await new AccountQuota('empty', () => undefined).refresh();
    process.stdout.write(JSON.stringify({ reading, tails }));
  `], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(peer), { reading: null, tails: 0 }, 'a new process shares the confirmed miss');

  appendOffset = fs.statSync(files[0]).size;
  const appended = JSON.stringify({ timestamp: now.toISOString(), type: 'event_msg', payload: {
    type: 'rate_limit', rate_limits: { limit_id: 'codex', primary: { used_percent: 99 } },
  } }) + '\n';
  fs.appendFileSync(files[0], appended);
  writeSharedSnapshot('account-limits-empty-unscoped', null, Date.now() - ACCOUNT_LIMITS_INTERVAL_MS - 1);
  unreadable = path.basename(files[0]);
  await assert.rejects(firstHud.refresh(true), /Unable to finish reading account quota/);
  unreadable = undefined;
  const recovered = await new AccountQuota('empty', () => files[0]).refresh();
  assert.equal(recovered.limits.primary.used_percent, 99, 'another HUD retries after a read error at the same file version');
  assert.equal(tailBytes, Buffer.byteLength(appended), 'only the appended record is read after recovery');
  assert.equal(boundaryBytes, 1, 'only the changed file requires a fresh alignment check');
  console.log('test-account-quota-empty-scan: PASS');
} finally {
  fsp.open = open;
  syncBuiltinESMExports();
  fs.rmSync(root, { recursive: true, force: true });
}
