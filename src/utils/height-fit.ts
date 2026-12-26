/**
 * Pane height that follows the content.
 *
 * The wrapper seeds the pane from the terminal size. The policy then asks
 * tmux for the rows the active layout wants. Grow immediately when an
 * additional row is needed. Only a stable, smaller target can shrink the
 * pane, so short-lived tools cannot make it oscillate.
 *
 * Pure decision logic; the tmux calls are injected.
 */

const DEFAULT_MIN_ROWS = { standard: 4, coexist: 2, overview: 5 } as const;
type Layout = keyof typeof DEFAULT_MIN_ROWS;

export interface HeightFitOptions {
  /** An explicit floor replaces the per-layout defaults. */
  minRows?: number;
  maxRows: number;
  /** Last program height, for detecting a drag before the first observation. */
  initialRows?: number;
  /** A manual override left by the wrapper, including across HUD reloads. */
  manualRows?: number;
  /** How long the same layout must need the same smaller height. */
  shrinkAfterMs?: number;
}

export const DEFAULT_SHRINK_AFTER_MS = 120_000;

export class HeightFitPolicy {
  private readonly minRows?: number;
  private readonly maxRows: number;
  private readonly shrinkAfterMs: number;
  private expectedRows?: number;
  private retryAfterMs = 0;
  private manual = false;
  private manualTarget?: number;
  private shrink?: { rows: number; layout: Layout; since: number };
  private clippedTarget?: number;
  private pendingResize?: { fromRows: number; toRows: number; untilMs: number };

  constructor(options: HeightFitOptions) {
    if (options.minRows !== undefined) this.minRows = Math.max(1, Math.floor(options.minRows));
    this.maxRows = Math.max(this.minRows ?? 1, Math.floor(options.maxRows));
    this.shrinkAfterMs = options.shrinkAfterMs ?? DEFAULT_SHRINK_AFTER_MS;
    if (options.initialRows !== undefined && Number.isInteger(options.initialRows) && options.initialRows > 0) {
      this.expectedRows = options.initialRows;
    }
    if (options.manualRows !== undefined && Number.isInteger(options.manualRows) && options.manualRows > 0) {
      this.manual = true;
    }
  }

  /**
   * Rows to request now, or null to leave the pane alone.
   *
   * @param wantedRows rows the unclipped layout renders
   * @param currentRows the pane's height as the terminal reports it
   */
  observe(
    wantedRows: number,
    currentRows: number,
    nowMs: number,
    layout: Layout = 'standard'
  ): number | null {
    if (
      !Number.isFinite(wantedRows) ||
      !Number.isFinite(currentRows) ||
      currentRows <= 0
    ) {
      return null;
    }
    const target = Math.min(
      this.maxRows,
      Math.max(this.minRows ?? DEFAULT_MIN_ROWS[layout], Math.ceil(wantedRows))
    );
    // A tmux resize-pane call can finish before PTY SIGWINCH updates
    // process.stdout.rows. Ignore the stale pre-resize height briefly so our
    // own resize is never misclassified as a manual user drag.
    if (this.pendingResize) {
      if (currentRows === this.pendingResize.toRows || nowMs >= this.pendingResize.untilMs || nowMs < this.pendingResize.untilMs - 5000) {
        this.pendingResize = undefined;
      } else if (currentRows === this.pendingResize.fromRows) {
        return null;
      } else {
        this.pendingResize = undefined;
      }
    }
    // A short window can never reach this target. The client-resized hook
    // retains the original goal and reapplies it when space comes back.
    if (this.clippedTarget !== undefined) {
      if (target === this.clippedTarget && currentRows === this.expectedRows) return null;
      if (currentRows === this.clippedTarget) this.expectedRows = currentRows;
      this.clippedTarget = undefined;
    }
    // A drag becomes the baseline for the next drag, even when the second
    // one happens to restore a previously requested program height.
    if (this.expectedRows !== undefined && currentRows !== this.expectedRows) {
      this.manual = true;
      this.manualTarget = target;
      this.shrink = undefined;
    }
    this.expectedRows = currentRows;
    if (this.manual) {
      this.manualTarget ??= target;
      if (target === this.manualTarget) return null;
      this.manual = false;
    }
    if (target < currentRows) {
      if (this.shrink?.rows !== target || this.shrink.layout !== layout || nowMs < this.shrink.since) {
        this.shrink = { rows: target, layout, since: nowMs };
      }
      if (nowMs - this.shrink.since < this.shrinkAfterMs) return null;
    } else {
      this.shrink = undefined;
    }
    if (this.retryAfterMs > 0 && nowMs < this.retryAfterMs - 10_000) {
      this.retryAfterMs = 0;
    }
    return target === currentRows || nowMs < this.retryAfterMs ? null : target;
  }

  /** An unsuccessful guard or command didn't move the pane. Keep the
   * observed height and the elapsed quiet period, then retry at most every
   * two seconds. A real drag still changes the observed height. */
  resizeCompleted(rows: number, applied: boolean, nowMs: number, actualRows?: number): void {
    this.retryAfterMs = applied ? 0 : nowMs + 2000;
    if (applied) {
      const fromRows = this.expectedRows;
      const effectiveRows = actualRows !== undefined && Number.isInteger(actualRows) && actualRows > 0
        ? actualRows
        : rows;
      this.shrink = undefined;
      this.expectedRows = effectiveRows;
      this.clippedTarget = effectiveRows < rows ? rows : undefined;
      this.pendingResize = fromRows !== undefined && fromRows !== effectiveRows
        ? { fromRows, toRows: effectiveRows, untilMs: nowMs + 500 }
        : undefined;
    }
  }
}
