import { createHash } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import type { RateLimitSnapshot } from '../types.js';
import { parseRfc3339Ms, validRateLimits } from '../protocol/rollout-record.js';
import { AsyncSnapshotCache } from '../utils/async-snapshot-cache.js';
import { claimSharedRefresh, readSharedSnapshot, writeSharedSnapshot } from '../utils/shared-snapshot.js';
import { resolveHudStateFile } from '../utils/state-dir.js';
import {
  findLatestAccountRateLimits, selectRateLimits, type AccountRateLimits,
} from './account-limits.js';
import { hasRateLimitSignal } from './rate-limit-windows.js';
import { QuotaTrendTracker } from './quota-trend.js';

export const ACCOUNT_LIMITS_INTERVAL_MS = 60_000;

const confirmedMiss = Symbol('confirmed quota miss');

function reviveReading(raw: unknown): AccountRateLimits | typeof confirmedMiss | null {
  if (raw === null) return confirmedMiss;
  if (!raw || typeof raw !== 'object') return null;
  const { limits, observedAt } = raw as Record<string, unknown>;
  if (!validRateLimits(limits) || typeof observedAt !== 'string') return null;
  const snapshot = limits as RateLimitSnapshot;
  // Older HUDs stamped retained windows with the time of the credit event.
  if (snapshot.windowsRetained && [snapshot.primary, snapshot.secondary].some(
    window => window?.used_percent != null && window.windowObservedAtMs == null
  )) return null;
  const timestamp = parseRfc3339Ms(observedAt);
  return timestamp === undefined ? null : { limits: snapshot, observedAt: new Date(timestamp) };
}

function poolKey(pool: string | undefined): string {
  return pool === undefined ? 'unscoped' : createHash('sha256').update(pool).digest('hex').slice(0, 24);
}

/** Bind account lookups to the session's pool and forecasts to the displayed pool. */
export class AccountQuota {
  private pool?: string;
  private trendPool?: string;
  private trend?: QuotaTrendTracker;
  private readonly cache = new AsyncSnapshotCache<AccountRateLimits | null>(
    null, () => this.load(this.pool), { ttlMs: 0 }
  );

  constructor(private readonly namespace: string, private readonly boundPath: () => string | undefined) {}

  private async load(pool: string | undefined): Promise<AccountRateLimits | null> {
    const key = `account-limits-${this.namespace}-${poolKey(pool)}`;
    // Use the same clock as the polling schedule. A slow read must not
    // keep the snapshot fresh through the next scheduled attempt.
    const started = Date.now();
    const readShared = () => readSharedSnapshot(key, ACCOUNT_LIMITS_INTERVAL_MS - 1, reviveReading);
    const shared = readShared();
    if (shared === confirmedMiss) return null;
    if (shared) return shared;
    const release = claimSharedRefresh(key);
    try {
      if (release === 'busy') {
        for (const delay of [20, 40, 80, 160]) {
          await pause(delay);
          const fresh = readShared();
          if (fresh === confirmedMiss) return null;
          if (fresh) return fresh;
        }
      }
      const path = this.boundPath();
      const reading = await findLatestAccountRateLimits(path ? [path] : [], pool);
      if (reading === undefined) throw new Error('Unable to finish reading account quota from rollouts.');
      writeSharedSnapshot(key, reading, started);
      return reading;
    } finally {
      if (typeof release === 'function') release();
    }
  }

  refresh(force = false): Promise<AccountRateLimits | null> {
    return this.cache.refresh(force);
  }

  hasAttempted(): boolean {
    return this.cache.getHealth().status !== 'pending';
  }

  read(limits?: RateLimitSnapshot | null, observedAt?: Date | null) {
    // A bare credit event can belong to a different pool from its windows.
    // During /new or rebind transitions where rollout limits are briefly absent,
    // keep the last known pool instead of resetting the account quota cache twice.
    const nextPool = limits && hasRateLimitSignal(limits) ? limits.limit_id ?? undefined : undefined;
    if (nextPool !== undefined && nextPool !== this.pool) {
      this.pool = nextPool;
      this.cache.reset(null);
      void this.refresh(true).catch(() => { /* The bound reading remains available. */ });
    }
    const account = this.cache.get();
    const reading = selectRateLimits(limits, observedAt, account);
    if (!reading) return { reading, projections: undefined };

    const displayedPool = reading.limits.limit_id ?? undefined;
    if (!this.trend || this.trendPool !== displayedPool) {
      this.trendPool = displayedPool;
      this.trend = new QuotaTrendTracker({
        stateFilePath: resolveHudStateFile(`quota-trend-${this.namespace}-${poolKey(displayedPool)}.json`),
        asyncPersist: true,
      });
    }
    if (limits && (limits.limit_id ?? undefined) === displayedPool) this.trend.observe(limits, observedAt);
    if (account && (account.limits.limit_id ?? undefined) === displayedPool) {
      this.trend.observe(account.limits, account.observedAt);
    }
    return { reading, projections: this.trend.projectAll(reading.limits) ?? undefined };
  }
}
