/**
 * Account-level rate limits.
 *
 * Rate limits belong to the account, but they only reach the HUD through the
 * bound rollout's last `token_count` record. A HUD bound to a session that has
 * been idle for hours therefore reports whatever that session last happened to
 * see. Measured live on one account: two open sessions carried 9% and 84%
 * while the freshest snapshot on the machine said 27% — and every one of those
 * three records named the same window (`resets_at` 2026-08-18), so they were
 * three readings of one number, not three different limits.
 *
 * Because the display threshold is 70%, a stale low reading does not merely
 * look wrong: it withholds the warning entirely. The newest compatible
 * reading for the bound session's quota pool can come from another rollout.
 */

import { promises as fs } from 'node:fs';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import * as path from 'node:path';

import type { RateLimitSnapshot } from '../types.js';
import { addDirectoryFiles, dateDirectory, parseRolloutFilename, peekRolloutMetadata } from './rollout-discovery.js';
import { recentIndexedRolloutPaths } from './state-databases.js';
import { listOpenHudBindings } from './open-huds.js';
import { getSessionsDir } from '../utils/codex-path.js';
import { normalizeRolloutRecord } from '../protocol/rollout-record.js';
import {
  differentQuotaPools, hasRateLimitSignal, retainRateLimitWindows, windowObservedAtMs,
} from './rate-limit-windows.js';
import { readCompleteJsonl } from '../utils/jsonl-tail.js';
import { sameFileVersion, type FileVersion } from '../utils/file-version.js';

/**
 * The longest reported window is weekly. Include a day of slack for the
 * date directories on either side of the reset.
 */
const LOOKBACK_DAYS = 8;
const LOOKBACK_MS = LOOKBACK_DAYS * 24 * 60 * 60 * 1000;

/**
 * Rollouts to open per batch, newest first. Rate limits are rewritten on
 * every turn, so the newest few files usually hold every snapshot worth
 * having — but "usually" broke during a real exhaustion window: once the
 * weekly limit is spent, every new session's first turn writes only a
 * degenerate snapshot (no windows, zero credits), and each of those files is
 * newer than the last informative reading. A fixed six-file budget would have
 * pushed the one snapshot that still stated `resets_at` out of reach after
 * six new sessions; three had accumulated within two days when this was
 * measured. The walk therefore continues past a batch that said nothing.
 */
const SCAN_BATCH_FILES = 6;

/**
 * Budget for a scan with no known pool. A named pool can be hidden behind
 * any number of unrelated files, so its scans reuse per-file results instead.
 */
const MAX_FILES_SEARCHED = 24;

/**
 * Bytes to read from the end of each rollout. `token_count` records are small
 * and arrive at the end of every turn, so the tail almost always contains
 * several. A large output can fill an entire page; only a hot file gets
 * one additional page in that case.
 */
const TAIL_BYTES = 256 * 1024;

export interface AccountRateLimits {
  limits: RateLimitSnapshot;
  /** When the session that wrote this snapshot observed it. */
  observedAt: Date;
}

interface RolloutRecord {
  type?: string;
  payload?: {
    type?: string;
    rate_limits?: RateLimitSnapshot;
  };
}

/** Merge independent window updates without changing the latest event time. */
function mergeReadings(
  a: AccountRateLimits | null, b: AccountRateLimits
): AccountRateLimits {
  const [older, newer] = a && a.observedAt > b.observedAt ? [b, a] : [a, b];
  const limits = retainRateLimitWindows(
    older?.limits, newer.limits, newer.observedAt.getTime(), older?.observedAt.getTime()
  );
  return { limits, observedAt: newer.observedAt };
}

/** A credit event or even a full pair of windows says nothing about a
 * separately recorded spending control. Stop only once each clock is known. */
function scanCutoff(reading: AccountRateLimits, pool?: string): number {
  const { limits, observedAt } = reading;
  const primary = windowObservedAtMs(limits.primary, observedAt);
  const secondary = windowObservedAtMs(limits.secondary, observedAt);
  if (primary == null) return -Infinity;
  // The unscoped startup probe can still finish on a single-slot record.
  // A bound pool may have complementary evidence in any earlier file.
  if (pool === undefined && !Object.hasOwn(limits, 'secondary')) return primary;
  if (secondary == null || limits.spend_control_reached == null) return -Infinity;
  return Math.min(primary, secondary, limits.spendControlObservedAtMs ?? observedAt.getTime());
}

interface TailSnapshot {
  nextOffset: number;
  reading: AccountRateLimits | null;
  lookbackPending: boolean;
}

/** Only consume committed lines not already represented in the prior
 * reading. An append with no quota events cannot re-date or erase it. */
async function readTailSnapshot(
  rolloutPath: string,
  size: number,
  pool: string | undefined,
  hot: boolean,
  previous?: TailSnapshot
): Promise<TailSnapshot | undefined> {
  const cursor = previous?.nextOffset ?? 0;
  const start = Math.max(cursor, size - TAIL_BYTES);
  const read = (from: number, toOffset: number) => readCompleteJsonl<RolloutRecord>(
    rolloutPath, from, { skipMalformed: true, alignToLineStart: from > 0, toOffset }
  );
  let records: RolloutRecord[];
  let nextOffset: number;
  let lookbackPending = false;
  try {
    const batch = await read(start, size);
    if (batch.truncated || batch.nextOffset + (batch.pendingBytes ?? 0) < size) return;
    // No newline means nextOffset is the arbitrary page start, not a
    // committed record boundary. Keep the earlier cursor in that case.
    nextOffset = batch.nextOffset > start ? batch.nextOffset : cursor;
    records = batch.records;
    // A tail starting inside a giant tool output can carry no complete
    // quota line. Read the preceding page without decoding the giant line.
    const obscured = start > cursor && (!records.length || batch.recordsStartOffset - start >= TAIL_BYTES / 2);
    if (obscured && hot) {
      const previousStart = Math.max(cursor, start - TAIL_BYTES);
      const prior = await read(previousStart, start);
      if (prior.truncated) return;
      if (prior.nextOffset > previousStart) nextOffset = Math.max(nextOffset, prior.nextOffset);
      records = prior.records.concat(records);
    } else if (obscured) {
      // A previously cold file can become active without changing its size.
      lookbackPending = true;
      nextOffset = cursor;
    }
  } catch {
    return undefined;
  }

  let newest = previous?.reading ?? null;
  for (const record of records) {
    const payload = record?.payload;
    if (record?.type !== 'event_msg' || (payload?.type !== 'token_count' && payload?.type !== 'rate_limit')) continue;
    const limits = payload.rate_limits;
    // An account scan must not reintroduce a malformed event discarded by the bound parser.
    if (!limits) continue;
    const entry = normalizeRolloutRecord(record);
    if (!entry) continue;
    if (pool !== undefined && limits.limit_id != null && limits.limit_id !== pool && hasRateLimitSignal(limits)) continue;
    newest = mergeReadings(newest, { limits, observedAt: new Date(entry.timestamp) });
  }
  return { reading: newest, nextOffset, lookbackPending };
}

interface QuotaCandidate {
  file: string;
  stat: FileVersion;
  active: boolean;
}

type RolloutMetadata = NonNullable<ReturnType<typeof peekRolloutMetadata>>;
// One metadata generation, a small number of independent pool cursors.
// Include negative results so switching back does not reopen every file.
const MAX_CACHED_POOLS = 4;
type CachedTail = TailSnapshot & { version: FileVersion };
const pooledTails = new WeakMap<RolloutMetadata, Map<string | undefined, CachedTail>>();

async function readCandidateTail(file: string, metadata: RolloutMetadata, hot: boolean, pool?: string) {
  const version = metadata.version;
  const pools = pooledTails.get(metadata) ?? new Map<string | undefined, CachedTail>();
  pooledTails.set(metadata, pools);
  const previous = pools.get(pool);
  if (previous && !(hot && previous.lookbackPending) && sameFileVersion(previous.version, version)) {
    return previous.reading;
  }
  // Discovery reuses the metadata object only across verified appends.
  // Replacement, truncation and pool changes cannot inherit a cursor.
  const tail = await readTailSnapshot(file, version.size, pool, hot, previous);
  if (!tail) return;
  if (previous && peekRolloutMetadata(file) !== metadata) return;
  if (pools.get(pool) === previous) {
    pools.set(pool, { version, ...tail });
    if (pools.size > MAX_CACHED_POOLS) pools.delete(pools.keys().next().value);
  }
  return tail.reading;
}

async function quotaCandidates(activePaths: readonly string[], now: number) {
  const root = getSessionsDir();
  const rootPrefix = root.endsWith(path.sep) ? root : root + path.sep;
  const since = now - LOOKBACK_MS;
  const paths = new Set<string>();
  let complete = true;
  const recordError = (error: unknown): void => {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') complete = false;
  };
  const days = Array.from({ length: LOOKBACK_DAYS + 1 }, async (_, daysAgo) => {
    const date = new Date(now);
    date.setDate(date.getDate() - daysAgo);
    try {
      const dir = await fs.realpath(dateDirectory(root, date));
      if (dir.startsWith(rootPrefix)) await addDirectoryFiles(dir, paths);
    } catch (error) { recordError(error); }
  });
  const [bindings, indexed] = await Promise.all([
    process.env.TMUX ? listOpenHudBindings() : [],
    recentIndexedRolloutPaths(since, 96),
    Promise.all(days),
  ]);
  // A resumed thread can still live in its original, much older directory.
  const active = new Set([...activePaths, ...bindings.map(b => b.rolloutPath)]);
  const extra = new Set([...active, ...(indexed ?? [])]);
  await Promise.all([...extra].slice(0, 192).map(async file => {
    if (!file || paths.has(file)) return;
    try {
      const canonical = await fs.realpath(file);
      if (canonical.startsWith(rootPrefix)) {
        paths.add(canonical);
        if (active.has(file)) active.add(canonical);
      }
    } catch (error) { recordError(error); }
  }));

  const files = [...paths];
  const candidates: QuotaCandidate[] = [];
  for (let start = 0; start < files.length; start += 32) {
    await Promise.all(files.slice(start, start + 32).map(async file => {
      try {
        const stat = await fs.lstat(file);
        if (stat.isFile() && stat.mtimeMs >= since) candidates.push({ file, stat, active: active.has(file) });
      } catch (error) { recordError(error); }
    }));
  }
  candidates.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs || a.file.localeCompare(b.file));
  return { candidates, complete };
}

/** Null is a confirmed miss within the scan budget. Undefined means a read failed. */
export async function findLatestAccountRateLimits(
  activePaths: readonly string[] = [],
  pool?: string
): Promise<AccountRateLimits | null | undefined> {
  let candidates: QuotaCandidate[];
  let complete: boolean;
  try {
    ({ candidates, complete } = await quotaCandidates(activePaths, Date.now()));
  } catch {
    return undefined;
  }

  let newest: AccountRateLimits | null = null;
  const budget = pool === undefined ? MAX_FILES_SEARCHED : candidates.length;
  let opened = 0;
  for (let start = 0; start < candidates.length && opened < budget;) {
    // Candidates are mtime-descending and a record cannot be newer than its
    // file's mtime, so once the snapshot in hand outdates every remaining
    // file, no further read can improve on it. In the common case the newest
    // file holds the newest reading and the scan still stops after one batch.
    if (
      newest &&
      candidates[start].stat.mtimeMs <= scanCutoff(newest, pool)
    ) {
      break;
    }
    const batch = candidates.slice(start, start + Math.min(SCAN_BATCH_FILES, budget - opened));
    start += batch.length;
    const reads = [];
    for (const { file, stat, active } of batch) {
      const hot = active || start <= SCAN_BATCH_FILES;
      const metadata = peekRolloutMetadata(file, hot ? undefined : stat);
      const expected = parseRolloutFilename(path.basename(file))?.sessionId;
      if (!metadata) complete = false;
      if (metadata?.sessionId && (!expected || expected === metadata.sessionId)) {
        reads.push(readCandidateTail(file, metadata, hot, pool));
      }
    }
    opened += reads.length;
    const snapshots = await Promise.all(reads);
    for (const snapshot of snapshots) {
      if (snapshot === undefined) complete = false;
      if (!snapshot) {
        continue;
      }
      newest = mergeReadings(newest, snapshot);
    }
    // Yield between batches even when most reads are cached.
    if (start < candidates.length) await yieldToEventLoop();
  }
  return newest ?? (complete ? null : undefined);
}

/** Keep the bound pool, taking the latest event and latest compatible slots independently. */
export function selectRateLimits(
  sessionLimits: RateLimitSnapshot | null | undefined,
  sessionObservedAt: Date | null | undefined,
  account: AccountRateLimits | null | undefined
): { limits: RateLimitSnapshot; source: 'session log' | 'account logs'; observedAt?: Date } | undefined {
  const session = sessionLimits
    ? { limits: sessionLimits, source: 'session log' as const, observedAt: sessionObservedAt ?? undefined }
    : undefined;
  if (!account) return session;
  const accountReading = { ...account, source: 'account logs' as const };
  if (!session) return accountReading;

  if (differentQuotaPools(session.limits, account.limits)) return session;
  const newerAccount = account.observedAt.getTime() >= (session.observedAt?.getTime() ?? 0);
  const newest = newerAccount ? accountReading : session;
  const older = newerAccount ? session : accountReading;
  return {
    ...newest,
    limits: retainRateLimitWindows(
      older.limits, newest.limits, newest.observedAt?.getTime() ?? 0, older.observedAt?.getTime()
    ),
  };
}

export function preferFreshestRateLimits(
  sessionLimits: RateLimitSnapshot | null | undefined,
  sessionObservedAt: Date | null | undefined,
  account: AccountRateLimits | null | undefined
): RateLimitSnapshot | undefined {
  return selectRateLimits(sessionLimits, sessionObservedAt, account)?.limits;
}
