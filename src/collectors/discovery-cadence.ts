import { DEEP_IDLE_AFTER_MS } from '../utils/idle-policy.js';
import type { SessionFile } from './rollout-discovery.js';

const BASE_MS = 4_000;
const ACTIVE_CAP_MS = 12_000;

/** Schedule only full process/connection discovery. The separate lifecycle
 * poll must keep observing new log rows even at the quietest cadence. */
export class DiscoveryCadence {
  lastAt = 0;
  intervalMs = BASE_MS;
  limitMs = ACTIVE_CAP_MS;

  get quiet(): boolean { return this.limitMs > ACTIVE_CAP_MS; }

  due(now: number): boolean {
    return now < this.lastAt || now - this.lastAt >= this.intervalMs;
  }

  reset(): void {
    this.intervalMs = BASE_MS;
    this.limitMs = ACTIVE_CAP_MS;
  }

  setIdleFor(ms: number): void {
    const limit = ms >= DEEP_IDLE_AFTER_MS ? 60_000 :
      ms >= 300_000 ? 45_000 : ms >= 120_000 ? 30_000 : ms >= 30_000 ? 18_000 : ACTIVE_CAP_MS;
    if (limit > this.limitMs && this.intervalMs >= ACTIVE_CAP_MS) this.intervalMs = limit;
    this.limitMs = limit;
    this.intervalMs = Math.min(this.intervalMs, limit);
  }

  // An unresolved client may back off on repeated identical evidence, but
  // cannot inherit the idle budget of a previously established session.
  pending(stable: boolean): void {
    this.setIdleFor(0);
    this.advance(stable);
  }

  resolved(result: SessionFile | null, previousPath: string | null): SessionFile | null {
    this.advance(result !== null && result.path === previousPath);
    return result;
  }

  private advance(stable: boolean): void {
    if (stable) this.intervalMs = Math.min(this.limitMs, Math.round(this.intervalMs * 1.5));
    else this.reset();
  }
}
