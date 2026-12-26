import { readTextSync } from '../utils/regular-file.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { asRecord } from '../protocol/rollout-record.js';
import type { SessionInfo } from '../types.js';
import { sameFileVersion } from '../utils/file-version.js';
import { logHudError } from '../utils/hud-log.js';
import type { PendingQuestions } from './async-questions.js';

interface VerifiedCursor {
  ledgerKey: string;
  stamp: number[];
  closedAt: Map<string, number>;
  revision: symbol;
}

// Fleet checks durable receipts against question fingerprints before publishing
// this cursor. A receipt can coexist with a new, still-open item of the same ID.
function readCursor(value: unknown, previous?: VerifiedCursor): VerifiedCursor | undefined {
  const cursor = asRecord(value);
  const open = asRecord(cursor?.requests);
  const closed = asRecord(cursor?.closed);
  const stamp = cursor?.stamp;
  if (!cursor || cursor.version !== 4 || !open || !closed || typeof cursor.ledger_key !== 'string' ||
      cursor.bootstrap || cursor.partial_eof || cursor.hook_deferred || cursor.issues ||
      !Array.isArray(stamp) || stamp.length !== 5 || !stamp.every(Number.isFinite) || cursor.offset !== stamp[2]) return;
  const closedAt = new Map<string, number>();
  for (const [id, value] of Object.entries(closed)) {
    const receipt = asRecord(value);
    if (!receipt || Object.hasOwn(open, id) || receipt.invalid ||
        !['answered', 'cancelled', 'superseded'].includes(String(receipt.state)) ||
        typeof receipt.fingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(receipt.fingerprint) ||
        typeof receipt.at !== 'number' || !Number.isFinite(receipt.at)) continue;
    closedAt.set(id, receipt.at * 1000);
  }
  if (!closedAt.size) return;
  if (previous?.ledgerKey === cursor.ledger_key && stamp.every((value, i) => value === previous.stamp[i]) &&
      previous.closedAt.size === closedAt.size && [...closedAt].every(([id, at]) => previous.closedAt.get(id) === at)) {
    return previous;
  }
  return { ledgerKey: cursor.ledger_key, stamp, closedAt, revision: Symbol() };
}

let cached: { file: string; stat: fs.Stats; cursors: Map<string, VerifiedCursor> } | undefined;

function fleetCursors(): Map<string, VerifiedCursor> | undefined {
  const override = process.env.AFM_BOUNDARY_CACHE;
  const directory = override ? path.dirname(override) : process.platform === 'darwin'
    ? path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), '.agent-fleet')
    : path.join(os.homedir(), '.cache', 'agent-fleet');
  const file = path.join(directory, 'afm_codex_questions.json');
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile()) return;
  if (cached?.file === file && sameFileVersion(cached.stat, stat)) return cached.cursors;

  const cursors = new Map<string, VerifiedCursor>();
  try {
    const entries = asRecord(JSON.parse(readTextSync(file)));
    for (const [rollout, value] of Object.entries(entries ?? {})) {
      const cursor = readCursor(value, cached?.file === file ? cached.cursors.get(rollout) : undefined);
      if (cursor) cursors.set(rollout, cursor);
    }
    cached = { file, stat, cursors };
    return cursors;
  } catch {
    // JSON errors can contain excerpts of private prompts. Log no file content.
    // Do not poison the cache with an empty map on a transient half-written file.
    logHudError('fleet-questions', 'Unable to read the optional Agent Fleet question cache.');
    return cached?.file === file ? cached.cursors : undefined;
  }
}

/** Positive receipts can settle questions; absence supplies no new evidence. */
export function fleetQuestionRevisions(rollouts: readonly string[]): Map<string, symbol> {
  const revisions = new Map<string, symbol>();
  if (!rollouts.length) return revisions;
  let cursors: Map<string, VerifiedCursor> | undefined;
  try { cursors = fleetCursors(); } catch { return revisions; }
  if (!cursors?.size) return revisions;
  for (const rollout of rollouts) {
    let cursor = cursors.get(rollout);
    if (!cursor) {
      try { cursor = cursors.get(fs.realpathSync(rollout)); } catch { continue; }
    }
    if (cursor) revisions.set(rollout, cursor.revision);
  }
  return revisions;
}

function belongsToSession(key: string, rollout: string, id: string): boolean {
  if (key === rollout) return true; // Fleet also supports path-scoped rollouts.
  if (!key.startsWith('session:')) return false;
  const scope: unknown = JSON.parse(key.slice('session:'.length));
  if (!Array.isArray(scope) || scope.length !== 2 || typeof scope[0] !== 'string' || scope[1] !== id) return false;
  let baseDir = scope[0];
  try { baseDir = fs.realpathSync(baseDir); } catch { /* Fall back to raw scope path. */ }
  const root = path.relative(baseDir, rollout).split(path.sep)[0];
  return root === 'sessions' || root === 'archived_sessions';
}

function verifiedClosures(session: SessionInfo): Map<string, number> | undefined {
  try {
    const cursors = fleetCursors();
    if (!cursors?.size) return;
    const rollout = fs.realpathSync(session.rolloutPath);
    const cursor = cursors.get(rollout);
    if (!cursor || !belongsToSession(cursor.ledgerKey, rollout, session.id)) return;
    const stat = fs.statSync(rollout, { bigint: true });
    const stamp = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs];
    if (stamp.every((value, i) => Number(value) === cursor.stamp[i])) return cursor.closedAt;
  } catch {
    // Missing files, unreadable snapshots and invalid scope keys supply no evidence.
  }
}

export function reconcilePendingQuestions(
  questions: PendingQuestions,
  session: SessionInfo | null,
  asOf = Infinity,
): number {
  const count = questions.count();
  if (!count || !session) return count;
  const closures = verifiedClosures(session);
  if (!closures) return count;
  questions.settle((call, index, askedAt) => {
    const closedAt = closures.get(`async:${call}:${index}`);
    return closedAt !== undefined && askedAt > 0 && askedAt <= closedAt && closedAt <= asOf;
  });
  return questions.count();
}
