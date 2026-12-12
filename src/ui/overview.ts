import type { ContextUsage, OverviewFilter, SessionOverview, SessionOverviewItem, TurnActivity } from '../types.js';
import { compareOverviewSessions } from '../collectors/overview-order.js';
import { filteredSessions, isWorkingPhase, moveSelection, selectedSession } from './state.js';
import type { LineEditor } from './line-editor.js';

export const filterKeys: Readonly<Partial<Record<string, OverviewFilter>>> = {
  f: 'attention', '0': 'all', '1': 'running', '2': 'waiting', '3': 'completed',
};

interface LocalActivity {
  rolloutPath: string;
  turnActivity: TurnActivity;
  lastActivityAt: Date;
  contextUsage?: ContextUsage;
  pendingQuestionCount?: number;
}

/** The bound parser receives appends before the fleet scan. Project only a
 * newer, complete observation of the very same file. Multiple live bindings
 * need the collector's merged detectors, never one pane's local guess. */
function withLocalActivity(rows: SessionOverviewItem[], self?: string, local?: LocalActivity): SessionOverviewItem[] {
  if (!self || !local) return rows;
  const row = rows.find(item => item.id === self);
  if (!row || row.rolloutPath !== local.rolloutPath || row.unavailable || row.freshPrompt ||
    row.neverStarted || (row.targets?.length ?? 0) > 1 ||
    (row.lastActivityAt?.getTime() ?? 0) >= local.lastActivityAt.getTime()) return rows;
  return rows.map(item => item === row ? { ...row, ...local, refreshing: false } : item)
    .sort(compareOverviewSessions);
}

/** Everything here belongs to one viewer. Never modify the collector's shared rows. */
export class OverviewView {
  selectedId?: string;
  search = '';
  editor?: LineEditor;
  private rows: SessionOverviewItem[] = [];
  private observed?: SessionOverview;
  private readonly unread = new Set<string>();

  get query(): string { return this.editor?.value ?? this.search; }

  private observe(snapshot: SessionOverview, self?: string): void {
    if (this.observed === snapshot) return;
    const previous = new Map(this.observed?.sessions.map(row => [row.id, row.turnActivity]));
    const current = new Set(snapshot.sessions.map(row => row.id));
    for (const id of this.unread) if (!current.has(id) || id === self) this.unread.delete(id);
    for (const row of snapshot.sessions) {
      if (row.id === self || row.unavailable || row.refreshing) continue;
      const before = previous.get(row.id);
      const after = row.turnActivity;
      if (after?.phase !== 'idle' || row.freshPrompt || row.neverStarted) {
        this.unread.delete(row.id);
      } else if (before && (isWorkingPhase(before.phase) || before.phase === 'awaiting-approval' ||
        (before.turnId && after.turnId && before.turnId !== after.turnId))) {
        this.unread.add(row.id);
      }
    }
    this.observed = snapshot;
  }

  snapshot(snapshot: SessionOverview, pinned: string[], self?: string, local?: LocalActivity): SessionOverview {
    this.observe(snapshot, self);
    const rows = withLocalActivity(snapshot.sessions, self, local);
    if (!pinned.length && !this.unread.size) {
      this.rows = rows;
    } else {
      const pins = new Set(pinned);
      this.rows = rows.map(row => {
        const unread = this.unread.has(row.id) && row.id !== self;
        return unread || pins.has(row.id) ? { ...row, unread, pinned: pins.has(row.id) } : row;
      });
      // Keep the collector's priority and recency order within each group.
      if (pins.size) this.rows.sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned));
    }
    return this.rows === snapshot.sessions ? snapshot : { ...snapshot, sessions: this.rows };
  }

  acknowledge(id: string): void { this.unread.delete(id); }

  selection(filter: OverviewFilter, self?: string): SessionOverviewItem | undefined {
    const rows = filteredSessions(this.rows, filter, this.query);
    return selectedSession(rows, this.editor ? undefined : this.selectedId, self);
  }

  move(filter: OverviewFilter, self: string | undefined, delta: number): void {
    const rows = filteredSessions(this.rows, filter, this.query);
    this.selectedId = moveSelection(rows, selectedSession(rows, this.selectedId, self)?.id, delta);
  }

  finishSearch(save: boolean, filter: OverviewFilter): void {
    if (save && this.editor) {
      this.search = this.editor.value.trim();
      this.selectedId = this.search ? filteredSessions(this.rows, filter, this.search)[0]?.id : undefined;
    }
    this.editor = undefined;
  }

  clearSearch(): void {
    this.search = '';
    this.selectedId = undefined;
  }
}
