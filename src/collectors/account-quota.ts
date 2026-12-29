import { createHash } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import type { RateLimitSnapshot } from '../types.js';
import type { FooterRequest } from '../statusline/telemetry.js';
import { parseRfc3339Ms, validRateLimits } from '../protocol/rollout-record.js';
import { AsyncSnapshotCache } from '../utils/async-snapshot-cache.js';
import { recentDiagnostic } from '../utils/diagnostics-contract.js';
import { claimSharedRefresh, publishSharedSample, readSharedSnapshot } from '../utils/shared-snapshot.js';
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

// The startup scan can discover the default account. After a switch, wait
// for evidence of the new thread's pool before consulting any account log.
type Lookup = { pool?: string };

/** Bind account lookups to the session's pool and forecasts to the displayed pool. */
export class AccountQuota {
  private lookup?: Lookup = {};
  private sessionId?: string;
  private suspended = false;
  private logPool?: string;
  private trendPool?: string;
  private trend?: QuotaTrendTracker;
  private readonly cache = new AsyncSnapshotCache<AccountRateLimits | null>(
    null, () => this.load(this.lookup), { ttlMs: 0 }
  );

  constructor(private readonly namespace: string, private readonly boundPath: () => string | undefined) {}

  bind(sessionId: string | undefined): void {
    // A temporarily missing selection can still reconnect to the same ID.
    this.suspended = !sessionId;
    if (!sessionId || sessionId === this.sessionId) return;
    if (this.sessionId) {
      this.logPool = undefined;
      this.resetLookup();
    }
    this.sessionId = sessionId;
  }

  private resetLookup(lookup?: Lookup) {
    this.lookup = lookup;
    this.cache.reset(null);
    this.trend = undefined;
    this.trendPool = undefined;
  }

  private async load(lookup?: Lookup): Promise<AccountRateLimits | null> {
    if (!lookup) return null;
    const { pool } = lookup;
    const key = `account-limits-${this.namespace}-${poolKey(pool)}`;
    // Measure from the scheduled attempt, including any wait for another
    // window and the bound-path lookup, so the next poll cannot miss its tick.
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
      if (lookup !== this.lookup) return null;
      const path = this.boundPath();
      const reading = await findLatestAccountRateLimits(path ? [path] : [], pool);
      // AsyncSnapshotCache protects the local result. Guard publication to
      // other HUDs as well, including A -> B -> A in the same named pool.
      if (lookup !== this.lookup) return null;
      if (reading === undefined) throw new Error('Unable to finish reading account quota from rollouts.');
      // Order scans by acquisition time and keep the original polling
      // window even if a slower reader finishes just before the next poll.
      const conflict = publishSharedSample(key, reading, started, 'sample');
      if (conflict) {
        const newer = readShared();
        if (newer === confirmedMiss) return null;
        if (newer || conflict === 'newer') return newer;
      }
      return reading;
    } finally {
      if (typeof release === 'function') release();
    }
  }

  refresh(force = false): Promise<AccountRateLimits | null> {
    if (this.suspended || !this.lookup) return Promise.resolve(null);
    return this.cache.refresh(force);
  }

  hasAttempted(): boolean {
    return !this.suspended && this.cache.getHealth().status !== 'pending';
  }

  read(limits?: RateLimitSnapshot | null, observedAt?: Date | null, request?: FooterRequest) {
    if (this.suspended) return { reading: undefined, projections: undefined };
    // A bare credit event can name a different pool from its windows.
    // Only an authoritative log signal sticks until the next thread. A
    // verified footer may name a pool while fresh, never contribute numbers.
    if (limits?.limit_id != null && hasRateLimitSignal(limits)) this.logPool = limits.limit_id;
    const native = request && recentDiagnostic(request.at) ? request.quota?.pool : undefined;
    const pool = this.logPool ?? (native === 'codex' ? native : undefined);
    if (pool !== undefined && pool !== this.lookup?.pool) {
      this.resetLookup({ pool });
      void this.refresh(true).catch(() => { /* The bound reading remains available. */ });
    }
    const cached = this.cache.get();
    // A pool-specific scan may also return a bare credit event. Keep that
    // event for a bound log, never use it as evidence of a native pool.
    const matchesNative = native === 'codex' && cached?.limits.limit_id === native;
    const startup = this.lookup && this.lookup.pool === undefined && !request?.quota &&
      (cached?.limits.limit_id == null || cached.limits.limit_id === 'codex');
    const account = this.logPool !== undefined || matchesNative || startup ? cached : null;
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
