import type { HistoryEntry } from './session-history.js';

type Overlay = 'help' | 'inspection' | 'plan' | 'agents' | 'history';
type HistoryList = { entries: HistoryEntry[]; selected: number; loading: boolean };

/** Help and details cover existing pages. Returning must not restart a lookup,
 * reset its cursor, or re-enter a different task at the same list index. */
export class OverlayStack {
  private readonly layers: { name: Overlay; page: number; history?: HistoryList }[] = [];

  get name(): Overlay | undefined { return this.layers.at(-1)?.name; }
  get page(): number { return this.layers.at(-1)?.page ?? 0; }
  set page(next: number) {
    const layer = this.layers.at(-1);
    if (layer) layer.page = next;
  }
  // History is always the base tab, including while its first read is pending.
  get history(): HistoryList | undefined { return this.layers[0]?.history; }

  openHistory(): HistoryList {
    this.reset();
    const history = { entries: [], selected: 0, loading: true };
    this.layers.push({ name: 'history', page: 0, history });
    return history;
  }

  open(name: Exclude<Overlay, 'history'>): void {
    // A shortcut typed on Help applies to the page that opened Help.
    if (this.name === 'help') this.back();
    const previous = this.layers.findIndex(layer => layer.name === name);
    if (previous >= 0) this.layers.length = previous + 1;
    else this.layers.push({ name, page: 0 });
  }

  back(): void { this.layers.pop(); }
  reset(): void { this.layers.length = 0; }
}
