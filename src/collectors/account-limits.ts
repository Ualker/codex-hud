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
 * look wrong: it withholds the warning entirely. So the newest snapshot any
 * session on this machine wrote is read directly and preferred whenever it is
 * newer than the bound session's own.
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
import { retainRateLimitWindows } from './rate-limit-windows.js';
import { readCompleteJsonl } from '../utils/jsonl-tail.js';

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
 * Hard cap on tail reads in one scan. Only reached when many consecutive
 * rollouts carry no informative snapshot; each costs one bounded tail read.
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
  if (
    limits.primary?.used_percent !== undefined ||
    limits.secondary?.used_percent !== undefined
  ) {
    return true;
  }
  return (
    Boolean(limits.rate_limit_reached_type) ||
    limits.spend_control_reached === true
  );
}

/** The last rate-limit snapshot in one rollout's tail, if it has one. */
async function readTailSnapshot(
  rolloutPath: string,
  size: number
): Promise<AccountRateLimits | null> {
  let records: RolloutRecord[];
  try {
    const batch = await readCompleteJsonl<RolloutRecord>(
      rolloutPath,
      Math.max(0, size - TAIL_BYTES),
      { skipMalformed: true, alignToLineStart: size > TAIL_BYTES, toOffset: size }
    );
    records = batch.records;
  } catch {
    return null;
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
  size: number;
  mtimeMs: number;
}

async function quotaCandidates(activePaths: readonly string[], now: number): Promise<QuotaCandidate[]> {
  const root = getSessionsDir();
  const rootPrefix = root.endsWith(path.sep) ? root : root + path.sep;
  const since = now - LOOKBACK_MS;
  const paths = new Set<string>();
  const days = Array.from({ length: LOOKBACK_DAYS + 1 }, async (_, daysAgo) => {
    const date = new Date(now);
    date.setDate(date.getDate() - daysAgo);
    try {
      const dir = await fs.realpath(dateDirectory(root, date));
      if (dir.startsWith(rootPrefix)) await addDirectoryFiles(dir, paths);
    } catch { /* Missing or unreadable date directories contribute no snapshots. */ }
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
    } catch { /* The rollout may have been archived since the index was read. */ }
  }));

  const files = [...paths];
  const candidates: QuotaCandidate[] = [];
  for (let start = 0; start < files.length; start += 32) {
    await Promise.all(files.slice(start, start + 32).map(async file => {
      try {
        const stat = await fs.lstat(file);
        if (stat.isFile() && stat.mtimeMs >= since) candidates.push({ file, size: stat.size, mtimeMs: stat.mtimeMs });
      } catch { /* Files may disappear between listing and stat. */ }
    }));
  }
  return candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || a.file.localeCompare(b.file));
}

/** The newest rate-limit snapshot written by any session in this namespace. */
export async function findLatestAccountRateLimits(activePaths: readonly string[] = []): Promise<AccountRateLimits | null> {
  let candidates: QuotaCandidate[];
  try {
    candidates = await quotaCandidates(activePaths, Date.now());
  } catch {
    return null;
  }

  let newest: AccountRateLimits | null = null;
  let newestWindowless: AccountRateLimits | null = null;
  let opened = 0;
  for (let start = 0; start < candidates.length && opened < MAX_FILES_SEARCHED;) {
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
    const batch = candidates.slice(start, start + Math.min(SCAN_BATCH_FILES, MAX_FILES_SEARCHED - opened));
    start += batch.length;
    const valid = batch.filter(({ file }) => {
      const id = peekRolloutMetadata(file)?.sessionId;
      const expected = parseRolloutFilename(path.basename(file))?.sessionId;
      return id && (!expected || expected === id);
    });
    if (!valid.length) {
      await yieldToEventLoop();
      continue;
    }
    opened += valid.length;
    const snapshots = await Promise.all(valid.map(({ file, size }) => readTailSnapshot(file, size)));
    for (const snapshot of snapshots) {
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
  }
  if (newestWindowless && (!newest || newestWindowless.observedAt > newest.observedAt)) {
    return {
      limits: retainRateLimitWindows(newest?.limits, newestWindowless.limits, newestWindowless.observedAt.getTime()),
      observedAt: newestWindowless.observedAt,
    };
  }
  return newest;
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
  if (session.limits.limit_id !== undefined && account.limits.limit_id !== undefined &&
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
