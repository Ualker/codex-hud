import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { executeSql } from '../helpers/sqlite.mjs';
import { ledgerWindow, getLedgerTailDiagnostics } from '../../dist/collectors/ledger-tail.js';
import { readSqliteRevision, releaseIdleSqliteWorker } from '../../dist/collectors/sqlite.js';
import { resolveHudStateFile } from '../../dist/utils/state-dir.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-log-window-'));
Object.assign(process.env, { HOME: home, CODEX_HOME: home, XDG_STATE_HOME: path.join(home, 'state') });
delete process.env.CODEX_SESSIONS_PATH;
const file = path.join(home, 'logs.sqlite');
const version = () => readSqliteRevision(file).version;
const window = (cursor, pid, managed = true) => ledgerWindow(file, version(), cursor, pid, managed);
try {
  executeSql(file, `CREATE TABLE logs(id INTEGER PRIMARY KEY, process_uuid TEXT, target TEXT, feedback_log_body TEXT);
    INSERT INTO logs VALUES
    (1, 'pid:23:PRIVATE', '', 'unrelated'),
    (2, 'pid:27:PRIVATE', '', 'connected app-server platform'),
    (3, 'pid:28:PRIVATE', '', 'app_server.request{app_server.connection_id=1}: PRIVATE'),
    (4, 'pid:29:PRIVATE', 'codex_core::session::world_state', 'session_loop{PRIVATE}:codex.turn_input'),
    (5, 'pid:30:PRIVATE', '', 'composing running thread resume response thread_id=PRIVATE'),
    (6, 'pid:31:PRIVATE', '', 'unrelated PRIVATE');`);
  assert.deepEqual(await window(2, '23'), { watermark: 6, skip: true });
  const state = path.dirname(resolveHudStateFile('probe'));
  const name = fs.readdirSync(state).find(name => name.startsWith('shared-ledger-tail-v1-'));
  assert.ok(name, 'verified window published');
  const snapshot = path.join(state, name);
  const saved = fs.readFileSync(snapshot, 'utf8');
  assert.doesNotMatch(saved, /PRIVATE|app_server|session_loop|logs.sqlite/);
  // A different PID and cursor use the same evidence, without starting a worker.
  const child = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { ledgerWindow, getLedgerTailDiagnostics } from '${new URL('../../dist/collectors/ledger-tail.js', import.meta.url)}';
    import { getSqliteWorkerResources, readSqliteRevision } from '${new URL('../../dist/collectors/sqlite.js', import.meta.url)}';
    const db = process.argv[1];
    const result = await ledgerWindow(db, readSqliteRevision(db).version, 3, '30', false);
    console.log(JSON.stringify([result.skip, getLedgerTailDiagnostics().sharedHits, getSqliteWorkerResources().starts]));
  `, file], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(child), [false, 1, 0]);
  assert.equal((await window(1, '23')).skip, false, 'managed daemon needs all new TUI connect lines');
  assert.equal((await window(1, '23', false)).skip, true);
  assert.equal((await window(2, '28')).skip, false);
  assert.equal((await window(3, '28')).skip, true);
  assert.equal((await window(3, '29', false)).skip, false);
  assert.equal((await window(4, '30')).skip, false);
  assert.equal((await window(7, '23')).skip, false, 'rewind must run the normal recovery logic');
  assert.equal((await ledgerWindow(file, null, 4, '23', true)).skip, false);
  const damaged = JSON.parse(saved);
  damaged.value.result = '6\x1ftip';
  fs.writeFileSync(snapshot, JSON.stringify(damaged));
  const baseline = getLedgerTailDiagnostics().scans;
  assert.equal((await window(2, '28')).skip, false);
  assert.equal(getLedgerTailDiagnostics().scans, baseline + 1, 'discard altered coverage');
  executeSql(file, "INSERT INTO logs VALUES (7,'pid:23:new','','app_server.request{app_server.connection_id=1}: fresh');");
  assert.equal((await window(6, '23')).skip, false, 'new revision cannot reuse stale negative evidence');
  executeSql(file, "INSERT INTO logs VALUES (72,'pid:31:busy','','other');");
  assert.equal((await window(7, '31')).skip, false, 'older cursor exceeds the 64-ID coverage');
  assert.equal((await window(8, '31')).skip, true);
  console.log('test-ledger-tail: PASS');
} finally {
  await releaseIdleSqliteWorker();
  fs.rmSync(home, { recursive: true, force: true });
}
