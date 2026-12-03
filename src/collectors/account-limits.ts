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
import { validRateLimits } from '../protocol/rollout-record.js';
import { retainRateLimitWindows, statesRateLimitWindow } from './rate-limit-windows.js';
import { readCompleteJsonl } from '../utils/jsonl-tail.js';
import { sameFileVersion, type FileVersion } from '../utils/file-version.js';

/**
 * How far back to look for a snapshot. The primary window Codex reports is
 * weekly, so a snapshot older than that describes a window that has already
 * reset and is worthless; scanning further back only costs I/O.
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
 * several. A file whose tail holds none simply does not contribute.
 */
const TAIL_BYTES = 256 * 1024;

export interface AccountRateLimits {
  limits: RateLimitSnapshot;
  /** When the session that wrote this snapshot observed it. */
  observedAt: Date;
}

interface RolloutRecord {
  timestamp?: string;
  type?: string;
  payload?: {
    type?: string;
    rate_limits?: RateLimitSnapshot;
  };
}

function parseTimestamp(raw: string | undefined): Date | null {
  if (!raw) {
    return null;
  }
  const parsed = new Date(raw);
  return Number.isFinite(parsed.getTime()) ? parsed : null;
}

/**
 * Whether a snapshot states anything the quota row could render.
 *
 * Codex 0.147 can write a degenerate snapshot: observed live, the first turn
 * after the weekly window was exhausted recorded `limit_id:"premium"` with
 * both windows null and zero credits. It was the newest snapshot on the
 * machine, so "newest wins" put it in front of every informative reading and
 * the quota row went dark at 100% used — the one moment it matters most.
 * A snapshot with no window percentages and no reached flag must never shadow
 * one that has them.
 */
export function hasRateLimitSignal(limits: RateLimitSnapshot): boolean {
  return statesRateLimitWindow(limits) ||
    Boolean(limits.rate_limit_reached_type) ||
    limits.spend_control_reached === true;
}

/** Latest compatible reading, including a credit-only event after its windows. */
async function readTailSnapshot(
  rolloutPath: string,
  size: number,
  pool: string | undefined
): Promise<AccountRateLimits | null | undefined> {
  let records: RolloutRecord[];
  try {
    const batch = await readCompleteJsonl<RolloutRecord>(
      rolloutPath,
      Math.max(0, size - TAIL_BYTES),
      { skipMalformed: true, alignToLineStart: size > TAIL_BYTES, toOffset: size }
    );
    records = batch.records;
  } catch {
    return undefined;
  }

  // Walk backwards: the last snapshot in the file is the newest one it has.
  // Degenerate snapshots keep the walk going — behind the windowless record a
  // turn writes once a limit is spent sits the reading that said so — and the
  // newest of them is kept: it is the exhaustion itself, and the informative
  // reading behind it supplies the windows (and the reset time) it lacks.
  let newestWindowless: AccountRateLimits | null = null;
  for (let index = records.length - 1; index >= 0; index--) {
    const record = records[index];
    const payload = record?.payload;
    if (!payload?.rate_limits || !validRateLimits(payload.rate_limits)) {
      continue;
    }
    if (payload.type !== 'token_count' && payload.type !== 'rate_limit') {
      continue;
    }
    const observedAt = parseTimestamp(record.timestamp);
    if (!observedAt) {
      continue;
    }
    if (!hasRateLimitSignal(payload.rate_limits)) {
      newestWindowless ??= { limits: payload.rate_limits, observedAt };
      continue;
    }
    const id = payload.rate_limits.limit_id;
    if (pool !== undefined && id != null && id !== pool) continue;
    if (newestWindowless) {
      return {
        limits: retainRateLimitWindows(
          payload.rate_limits,
          newestWindowless.limits,
          newestWindowless.observedAt.getTime()
        ),
        observedAt: newestWindowless.observedAt,
      };
    }
    return { limits: payload.rate_limits, observedAt };
  }
  return newestWindowless;
}

interface QuotaCandidate {
  file: string;
  mtimeMs: number;
}

type RolloutMetadata = NonNullable<ReturnType<typeof peekRolloutMetadata>>;
// The discovery cache owns the metadata lifetime. A successful lookup with
// no matching record is reusable for the same pool (including no pool).
const pooledTails = new WeakMap<RolloutMetadata, {
  pool?: string; version: FileVersion; reading: AccountRateLimits | null;
}>();

async function readCandidateTail(file: string, metadata: RolloutMetadata, pool?: string) {
  const version = metadata.version;
  const cached = pooledTails.get(metadata);
  if (cached && cached.pool === pool && sameFileVersion(cached.version, version)) return cached.reading;
  const reading = await readTailSnapshot(file, version.size, pool);
  if (reading !== undefined) pooledTails.set(metadata, { pool, version, reading });
  return reading;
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
  const extra = new Set([...activePaths, ...bindings.map(b => b.rolloutPath), ...(indexed ?? [])]);
  await Promise.all([...extra].slice(0, 192).map(async file => {
    if (!file || paths.has(file)) return;
    try {
      const canonical = await fs.realpath(file);
      if (canonical.startsWith(rootPrefix)) paths.add(canonical);
    } catch (error) { recordError(error); }
  }));

  const files = [...paths];
  const candidates: QuotaCandidate[] = [];
  for (let start = 0; start < files.length; start += 32) {
    await Promise.all(files.slice(start, start + 32).map(async file => {
      try {
        const stat = await fs.lstat(file);
        if (stat.isFile() && stat.mtimeMs >= since) candidates.push({ file, mtimeMs: stat.mtimeMs });
      } catch (error) { recordError(error); }
    }));
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || a.file.localeCompare(b.file));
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
  let newestWindowless: AccountRateLimits | null = null;
  const budget = pool === undefined ? MAX_FILES_SEARCHED : candidates.length;
  let opened = 0;
  for (let start = 0; start < candidates.length && opened < budget;) {
    // Candidates are mtime-descending and a record cannot be newer than its
    // file's mtime, so once the snapshot in hand outdates every remaining
    // file, no further read can improve on it. In the common case the newest
    // file holds the newest reading and the scan still stops after one batch.
    if (
      newest &&
      candidates[start].mtimeMs <= newest.observedAt.getTime()
    ) {
      break;
    }
    const batch = candidates.slice(start, start + Math.min(SCAN_BATCH_FILES, budget - opened));
    start += batch.length;
    const reads = [];
    for (const { file } of batch) {
      const metadata = peekRolloutMetadata(file);
      const expected = parseRolloutFilename(path.basename(file))?.sessionId;
      if (!metadata) complete = false;
      if (metadata?.sessionId && (!expected || expected === metadata.sessionId)) {
        reads.push(readCandidateTail(file, metadata, pool));
      }
    }
    opened += reads.length;
    const snapshots = await Promise.all(reads);
    for (const snapshot of snapshots) {
      if (snapshot === undefined) complete = false;
      if (!snapshot) {
        continue;
      }
      if (!hasRateLimitSignal(snapshot.limits)) {
        if (!newestWindowless || snapshot.observedAt > newestWindowless.observedAt) {
          newestWindowless = snapshot;
        }
        continue;
      }
      if (
        !newest ||
        snapshot.observedAt.getTime() > newest.observedAt.getTime()
      ) {
        newest = snapshot;
      }
    }
    // Even a fully cached batch samples small synchronous version guards.
    if (start < candidates.length) await yieldToEventLoop();
  }
  if (newestWindowless && (!newest || newestWindowless.observedAt > newest.observedAt)) {
    return {
      limits: retainRateLimitWindows(newest?.limits, newestWindowless.limits, newestWindowless.observedAt.getTime()),
      observedAt: newestWindowless.observedAt,
    };
  }
  return newest ?? (complete ? null : undefined);
}

/**
 * Choose between the bound session's snapshot and the account-wide one.
 *
 * Newest wins, with two guards. A snapshot from a different `limit_id` never
 * substitutes for the bound session's — but only when both actually carry a
 * reading: one account writes several limit_ids (observed live: "codex" for
 * the weekly window, "premium" for the credit pool), so the id separates
 * pools, not accounts, and a windowless snapshot has nothing the informative
 * one could contradict. And when both name the same window, the account-wide
 * reading is used even if it is only marginally newer, because `used_percent`
 * within one window only ever grows: the newer reading is never the more
 * optimistic mistake.
 */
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

  const newerAccount = account.observedAt.getTime() >= (session.observedAt?.getTime() ?? 0);
  if (hasRateLimitSignal(session.limits) !== hasRateLimitSignal(account.limits)) {
    const newest = newerAccount ? accountReading : session;
    const older = newerAccount ? session : accountReading;
    return { ...newest, limits: retainRateLimitWindows(older.limits, newest.limits, newest.observedAt?.getTime() ?? 0) };
  }
  if (session.limits.limit_id != null && account.limits.limit_id != null &&
      session.limits.limit_id !== account.limits.limit_id) return session;
  return newerAccount ? accountReading : session;
}

export function preferFreshestRateLimits(
  sessionLimits: RateLimitSnapshot | null | undefined,
  sessionObservedAt: Date | null | undefined,
  account: AccountRateLimits | null | undefined
): RateLimitSnapshot | undefined {
  return selectRateLimits(sessionLimits, sessionObservedAt, account)?.limits;
}
