import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { claimSharedRefresh, readSharedSnapshot, writeSharedSnapshot } from '../utils/shared-snapshot.js';
import { getCodexDataNamespace } from '../utils/codex-path.js';
import { isSqliteSleeping, querySqlite, readSqliteRevision } from './sqlite.js';

// The same predicates drive the bounded index and the full ledger read.
// A false negative here would hide /new or /resume until the next restart.
const request = `(feedback_log_body LIKE 'app_server.request{%app_server.connection_id=%'
  OR feedback_log_body LIKE 'composing running thread resume response thread_id=%')`;
const turn = `(target IN ('codex_core::session::turn', 'codex_core::session::world_state')
  AND feedback_log_body LIKE 'session_loop%codex.turn_input%')`;
const connect = "feedback_log_body LIKE 'connected app-server%'";
export const ledgerPredicateForHistory = `${request} OR ${connect}`;
export const ledgerEvidence = `${ledgerPredicateForHistory} OR ${turn}`;

export function ledgerPredicate(pid: string, managed: boolean): string {
  const owner = `process_uuid LIKE 'pid:${pid}:%'`;
  return managed ? `((${owner} AND ${request}) OR ${connect})`
    : `(${owner} AND (${request} OR ${turn}))`;
}

// One statement, one SQLite snapshot. The same answer works for every
// in-process TUI and daemon, even when their cursors are slightly apart.
// No message bodies, UUIDs, thread IDs or user strings leave SQLite.
const WIDTH = 64;
const sql = `WITH /* ledgerTail */ tip AS (SELECT COALESCE(MAX(id), 0) AS watermark FROM logs)
SELECT watermark, 'tip' FROM tip
UNION ALL
SELECT MAX(id), CASE WHEN ${connect} THEN 'connect'
  ELSE 'p' || CAST(substr(process_uuid, 5) AS INTEGER) END AS owner
FROM logs WHERE id > (SELECT watermark FROM tip) - ${WIDTH}
  AND ((${connect}) OR (process_uuid LIKE 'pid:%' AND (${request} OR ${turn})))
GROUP BY 2`;
const digest = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 20);
const counts = { scans: 0, sharedHits: 0, skipped: 0 };
export function getLedgerTailDiagnostics() { return { ...counts }; }

interface Tail { watermark: number; owners: Map<string, number> }
function parse(raw: unknown): Tail | null {
  if (typeof raw !== 'string') return null;
  const lines = raw.split('\n');
  const first = /^(\d+)\x1ftip$/.exec(lines[0]);
  if (!first || lines.length > WIDTH + 1) return null;
  const watermark = Number(first[1]);
  if (!Number.isSafeInteger(watermark)) return null;
  const owners = new Map<string, number>();
  for (const line of lines.slice(1)) {
    const match = /^(\d+)\x1f(connect|p\d+)$/.exec(line);
    if (!match) return null;
    const id = Number(match[1]);
    if (id > watermark || id <= watermark - WIDTH || owners.has(match[2])) return null;
    owners.set(match[2], id);
  }
  return { watermark, owners };
}

async function readTail(file: string, version: string): Promise<Tail | null> {
  const key = 'ledger-tail-v1-' + digest(getCodexDataNamespace() + '\n' + file);
  const checksum = (result: string) => digest(key + '\n' + version + '\n' + result);
  const shared = () => readSharedSnapshot(key, 3000, raw => {
    const saved = raw as { checksum?: string; result?: string } | null;
    return typeof saved?.result === 'string' && saved.checksum === checksum(saved.result) ? parse(saved.result) : null;
  });
  let found = shared();
  if (found) { counts.sharedHits++; return found; }
  // Prefer a sibling with a warm connection when the previous shared index
  // just expired. Still require the exact commit and use the ordinary query
  // if it changed or nobody published. Stay within the same 80ms wait.
  const yieldToPeer = isSqliteSleeping();
  if (yieldToPeer) {
    await delay(48);
    found = shared();
    if (found) { counts.sharedHits++; return found; }
  }
  const release = claimSharedRefresh(key);
  try {
    if (release === 'busy') {
      // Only wait briefly for a sibling opening its worker. A broken claim
      // must not stall an interactive switch.
      for (const ms of yieldToPeer ? [8, 24] : [8, 24, 48]) {
        await delay(ms);
        found = shared();
        if (found) { counts.sharedHits++; return found; }
        if (readSqliteRevision(file)?.version !== version) break;
      }
    }
    counts.scans++;
    const result = await querySqlite(file, [sql]);
    const tail = parse(result);
    if (result && tail && typeof release === 'function' && readSqliteRevision(file)?.version === version) {
      writeSharedSnapshot(key, { checksum: checksum(result), result });
    }
    return tail;
  } finally {
    if (typeof release === 'function') release();
  }
}

/** A short index can rule out work only for a cursor inside its coverage.
 * A cold reader, a broken index or an unreliable revision uses the ordinary scan. */
export async function ledgerWindow(
  file: string, version: string | null, cursor: number, pid: string | readonly string[], managed: boolean
): Promise<{ watermark: number; skip: boolean } | null> {
  if (cursor > 0 && version) {
    const tail = await readTail(file, version);
    if (tail) {
      const { watermark, owners } = tail;
      const pids = typeof pid === 'string' ? [pid] : pid;
      const skip = cursor <= watermark && cursor >= watermark - WIDTH &&
        pids.every(owner => (owners.get('p' + owner) ?? 0) <= cursor) &&
        (!managed || (owners.get('connect') ?? 0) <= cursor);
      if (skip) counts.skipped++;
      return { watermark, skip };
    }
  }
  const output = await querySqlite(file, ['SELECT COALESCE(MAX(id), 0) FROM logs'], 'metadata');
  if (!output || !/^\d+$/.test(output) || !Number.isSafeInteger(Number(output))) return null;
  return { watermark: Number(output), skip: false };
}
