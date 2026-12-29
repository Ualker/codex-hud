import { RENDER_ACTIVE_MS } from './idle-policy.js';
import { RefreshMetrics, type RefreshReason } from './refresh-metrics.js';

/** One periodic tick plus at most one coalesced collector frame. */
export class FrameScheduler {
  readonly metrics = new RefreshMetrics();
  lastWakeMs = Date.now();
  private closed = false;
  private due = 0;
  private tick?: NodeJS.Timeout;
  private frame?: NodeJS.Timeout;

  constructor(private readonly cadence: () => void, private readonly collect: () => void) {}

  schedule(ms: number) {
    if (this.closed) return;
    clearTimeout(this.tick);
    this.due = Date.now() + ms;
    this.tick = setTimeout(() => {
      this.tick = undefined;
      this.cadence();
    }, ms);
  }

  // A keypress or file event should not wait out the three-second idle
  // tick. Repeated events must not push an already imminent frame back.
  wake = () => {
    this.lastWakeMs = Date.now();
    if (this.tick && this.due - this.lastWakeMs > RENDER_ACTIVE_MS) this.schedule(100);
  };

  request = () => {
    if (this.closed) return;
    if (this.frame) this.metrics.merge();
    else this.frame = setTimeout(this.collect, 16);
  };

  // Any synchronous paint consumes outstanding collector updates.
  begin(reason: RefreshReason) {
    this.metrics.record(reason);
    if (!this.frame) return;
    if (reason !== 'collector') this.metrics.merge();
    clearTimeout(this.frame);
    this.frame = undefined;
  }

  close() {
    this.closed = true;
    clearTimeout(this.tick);
    clearTimeout(this.frame);
    this.frame = this.tick = undefined;
  }
}
