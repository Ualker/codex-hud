import { createHash } from 'node:crypto';
import type { RateLimitSnapshot } from '../types.js';
import { validRateLimits } from '../protocol/rollout-record.js';
import { AsyncSnapshotCache } from '../utils/async-snapshot-cache.js';
import { readSharedSnapshot, writeSharedSnapshot } from '../utils/shared-snapshot.js';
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
  const date = new Date(observedAt);
  return Number.isFinite(date.getTime()) ? { limits: snapshot, observedAt: date } : null;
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
    null, () => this.load(this.pool), { ttlMs: ACCOUNT_LIMITS_INTERVAL_MS }
  );

  constructor(private readonly namespace: string, private readonly boundPath: () => string | undefined) {}

  private async load(pool: string | undefined): Promise<AccountRateLimits | null> {
    const key = `account-limits-${this.namespace}-${poolKey(pool)}`;
    const shared = readSharedSnapshot(key, ACCOUNT_LIMITS_INTERVAL_MS, reviveReading);
    if (shared === confirmedMiss) return null;
    if (shared) return shared;
    const path = this.boundPath();
    const reading = await findLatestAccountRateLimits(path ? [path] : [], pool);
    if (reading === undefined) throw new Error('Unable to finish reading account quota from rollouts.');
    writeSharedSnapshot(key, reading);
    return reading;
  }

  refresh(force = false): Promise<AccountRateLimits | null> {
    return this.cache.refresh(force);
  }

  read(limits?: RateLimitSnapshot | null, observedAt?: Date | null) {
    // A bare credit event can belong to a different pool from its windows.
    const pool = limits && hasRateLimitSignal(limits) ? limits.limit_id ?? undefined : undefined;
    if (pool !== this.pool) {
      this.pool = pool;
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
      });
    }
    if (limits && (limits.limit_id ?? undefined) === displayedPool) this.trend.observe(limits, observedAt);
    if (account && (account.limits.limit_id ?? undefined) === displayedPool) {
      this.trend.observe(account.limits, account.observedAt);
    }
    return { reading, projections: this.trend.projectAll(reading.limits) ?? undefined };
  }
}
