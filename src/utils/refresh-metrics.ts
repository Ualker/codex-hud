/** Renderer-local counters. Reuse the collector clock instead of waking idle panes. */
export const REFRESH_REASONS = ['cadence', 'collector', 'interaction', 'resize', 'binding', 'detector'] as const;
export type RefreshReason = typeof REFRESH_REASONS[number];
export const COLLECTOR_TICK_MS = 1000;
// Reading idle counters must not import the full terminal renderer.
export const frameStats = { skippedFrames: 0, paintedRows: 0 };
export function getRenderStats() { return { ...frameStats }; }

// A one-tick job runs on every tick. Measuring it against Date.now() again
// would skip a whole second when the timer fires just before the boundary.
export function collectorDue(now: number, last: number, interval: number): boolean {
  return interval <= COLLECTOR_TICK_MS || now < last || now - last >= interval;
}

export class RefreshMetrics {
  private readonly reasons = { cadence: 0, collector: 0, interaction: 0, resize: 0, binding: 0, detector: 0 };
  private coalesced = 0;
  private lastTick = performance.now();
  private ticks: { at: number; delay: number }[] = [];

  record(reason: RefreshReason): void { this.reasons[reason]++; }
  merge(): void { this.coalesced++; }

  tick(at = performance.now()): void {
    const delay = Math.max(0, Math.round(at - this.lastTick - COLLECTOR_TICK_MS));
    this.lastTick = at;
    this.ticks.push({ at, delay });
    this.expire(at);
  }

  private expire(at: number): void {
    while (this.ticks.length && at - this.ticks[0].at >= 60_000) this.ticks.shift();
  }

  snapshot(at = performance.now()) {
    this.expire(at);
    return {
      ...this.reasons, coalesced: this.coalesced,
      maxTickDelayMs: this.ticks.length ? Math.max(...this.ticks.map(tick => tick.delay)) : undefined,
    };
  }
}
