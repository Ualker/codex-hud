import type { OverviewCollector } from '../collectors/overview.js';
import type { SessionOverview } from '../types.js';
import { AsyncSnapshotCache } from '../utils/async-snapshot-cache.js';
import { PANEL_RETENTION_MS, type CadencePlan } from '../utils/idle-policy.js';
import { collectorDue } from '../utils/refresh-metrics.js';

const empty = (): SessionOverview => ({ sessions: [], updatedAt: new Date(0) });

/** The inventory, file watches, cursors and decorated rows are one view's
 * working set. Read receipts and preferences have a longer lifetime. */
export class PanelOverview {
  private lastRefresh = 0;
  private releaseAt?: number;
  private wake?: NodeJS.Timeout;
  private generation = 0;
  collector?: OverviewCollector;
  readonly cache = new AsyncSnapshotCache(empty(), () => this.load(), {
    ttlMs: 5000, staleAfterMs: 45_000,
  });

  constructor(private readonly view: {
    visible(): boolean;
    priority(): (string | undefined)[];
    watch(paths: string[]): void;
    releaseRows(): void;
    render(): void;
  }) {}

  private async load(): Promise<SessionOverview> {
    this.lastRefresh = Date.now();
    this.releaseAt = undefined;
    const generation = this.generation;
    if (!this.collector) {
      const { OverviewCollector } = await import('../collectors/overview.js');
      if (generation !== this.generation) return this.cache.get();
      this.collector ??= new OverviewCollector();
    }
    const snapshot = await this.collector.refresh([
      ...this.view.priority(), ...this.cache.get().sessions.slice(0, 8).map(row => row.id),
    ].filter((id): id is string => Boolean(id)));
    if (generation === this.generation && this.view.visible()) {
      this.view.watch(snapshot.sessions.flatMap(row => typeof row.rolloutPath === 'string' ? [row.rolloutPath] : []));
    }
    return snapshot;
  }

  reset(snapshot: SessionOverview) {
    this.generation++;
    this.cache.reset(snapshot);
  }

  hide() {
    clearTimeout(this.wake);
    this.wake = undefined;
    this.releaseAt ??= Date.now() + PANEL_RETENTION_MS;
    this.view.watch([]);
  }

  tick(now: number, plan: CadencePlan) {
    if (!this.view.visible()) {
      if (this.releaseAt !== undefined && now >= this.releaseAt) {
        this.releaseAt = undefined;
        this.collector = undefined;
        this.reset(empty());
        this.view.releaseRows();
      }
      return;
    }
    this.releaseAt = undefined;
    if (plan.deepIdle) this.collector?.releaseIdleParsers(true);
    if (collectorDue(now, this.lastRefresh, plan.overviewMs)) void this.refresh();
  }

  // Coalesce peer appends without running the current pane's binding probes.
  schedule() {
    if (this.wake || !this.view.visible()) return;
    this.wake = setTimeout(() => {
      this.wake = undefined;
      if (this.view.visible()) void this.refresh();
    }, Math.max(100, this.lastRefresh + 1000 - Date.now()));
  }

  private async refresh() {
    this.lastRefresh = Date.now();
    try {
      await this.cache.refresh(true);
    } catch { return; } // Cache health reports the error. The regular tick retries.
    if (!this.view.visible()) return;
    this.view.render();
    if (this.collector?.hasPendingChanges()) this.schedule();
  }
}
