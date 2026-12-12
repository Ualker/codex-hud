import type { ContextUsage, OverviewFilter, SessionOverview, SessionOverviewItem, TurnActivity } from '../types.js';
import { compareOverviewSessions } from '../collectors/overview-order.js';
import { filteredSessions, isLiveOverviewTarget, moveSelection, needsAttention, nextAttention,
  receiptsOption, selectedSession, writeUiState, type UiPreferences } from './state.js';
import { getCodexDataNamespace } from '../utils/codex-path.js';
import { CompletionHistory } from './completions.js';
import type { LineEditor } from './line-editor.js';

export const filterKeys: Readonly<Partial<Record<string, OverviewFilter>>> = {
  f: 'attention', '0': 'all', '1': 'running', '2': 'waiting', '3': 'completed',
  '4': 'live', '5': 'active', u: 'unread',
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
  private observedSelf?: string;
  private viewer?: string;
  private namespace = '';
  private readonly history = new CompletionHistory();
  private pendingSave = Promise.resolve();
  private peers?: { search: string; selectedId?: string; signals: Set<string> };

  get query(): string { return this.editor?.value ?? this.search; }
  get peersOnly(): boolean { return Boolean(this.peers); }
  get peerIds(): Iterable<string> { return this.peers?.signals ?? []; }

  /** The shortcut keeps the ordinary cursor and search in memory and
   * leaves the saved overview filter untouched. */
  openPeers(signals: Iterable<string>): void {
    this.peers = { selectedId: this.selectedId, search: this.search, signals: new Set(signals) };
    this.clearSearch();
  }

  closePeers(): void {
    if (!this.peers) return;
    this.search = this.peers.search;
    this.selectedId = this.peers.selectedId;
    this.peers = undefined;
    this.editor = undefined;
  }

  restore(session: string | undefined, receipts: unknown): void {
    this.viewer = session;
    this.namespace = getCodexDataNamespace();
    this.history.restore(receipts, this.namespace);
    this.observed = undefined;
  }

  private save(): void {
    if (this.viewer) this.pendingSave = writeUiState(this.viewer, receiptsOption, this.history.checkpoint(this.namespace));
  }

  flush(): Promise<void> { return this.pendingSave; }

  private observe(snapshot: SessionOverview, self?: string): void {
    if (!snapshot.updatedAt.getTime() || (this.observed === snapshot && this.observedSelf === self)) return;
    if (snapshot.namespace && snapshot.namespace !== this.namespace) {
      this.namespace = snapshot.namespace;
      this.history.restore(undefined, this.namespace);
    }
    if (this.history.update(snapshot, self, this.viewer)) this.save();
    this.observed = snapshot;
    this.observedSelf = self;
  }

  snapshot(snapshot: SessionOverview, pinned: string[], self?: string, local?: LocalActivity,
    group: UiPreferences['group'] = 'status'): SessionOverview {
    this.observe(snapshot, self);
    const rows = withLocalActivity(snapshot.sessions, self, local);
    if (!pinned.length && !this.history.unread.size && group === 'status') {
      this.rows = rows;
    } else {
      const pins = new Set(pinned);
      this.rows = rows.map(row => {
        const unread = this.history.unread.has(row.id);
        return unread || pins.has(row.id) ? { ...row, unread, pinned: pins.has(row.id) } : row;
      });
      // Stable sorting keeps urgency within a project. Separate same-name
      // projects by their actual directories, with no extra heading rows.
      if (pins.size || group === 'project') this.rows.sort((a, b) => {
        const pinnedFirst = Number(!!b.pinned) - Number(!!a.pinned);
        if (pinnedFirst || group === 'status') return pinnedFirst;
        return (a.projectName ?? '').localeCompare(b.projectName ?? '') || (a.cwd ?? '').localeCompare(b.cwd ?? '');
      });
    }
    if (this.peers) {
      const { signals } = this.peers;
      this.rows = this.rows.filter(row => row.id !== self && row.tmuxSession !== this.viewer &&
        !row.freshPrompt && !row.neverStarted && isLiveOverviewTarget(row) && needsAttention(row));
      // Refresh can find a new issue while an older feed is on screen.
      // Keep the advertised tasks first, but never synthesize stale rows.
      if (signals.size) this.rows.sort((a, b) => Number(signals.has(b.id)) - Number(signals.has(a.id)));
    }
    return this.rows === snapshot.sessions ? snapshot : { ...snapshot, sessions: this.rows };
  }

  acknowledge(id: string, expectedTurnId?: string, keepCursor = true): boolean {
    if (!this.history.acknowledge(id, expectedTurnId, this.rows.find(row => row.id === id))) return false;
    if (keepCursor) this.selectedId ??= id;
    this.save();
    return true;
  }

  toggleUnread(row: SessionOverviewItem, filter: OverviewFilter): boolean {
    if (this.history.unread.has(row.id)) {
      if (!this.acknowledge(row.id, row.turnActivity?.turnId)) return false;
      if (filter === 'unread') {
        const rows = filteredSessions(this.rows, filter, this.query);
        this.selectedId = rows.length > 1 ? moveSelection(rows, row.id, 1) : undefined;
      }
      return true;
    }
    if (!this.history.mark(row)) return false;
    this.selectedId = row.id;
    this.save();
    return true;
  }

  selection(filter: OverviewFilter, self?: string): SessionOverviewItem | undefined {
    const rows = filteredSessions(this.rows, filter, this.query, this.editor ? undefined : this.selectedId);
    return selectedSession(rows, this.editor ? undefined : this.selectedId, self);
  }

  move(filter: OverviewFilter, self: string | undefined, delta: number): void {
    const rows = filteredSessions(this.rows, filter, this.query, this.selectedId);
    this.selectedId = moveSelection(rows, selectedSession(rows, this.selectedId, self)?.id, delta);
  }

  moveAttention(filter: OverviewFilter, self: string | undefined, delta: 1 | -1): boolean {
    const rows = filteredSessions(this.rows, filter, this.query, this.selectedId);
    const target = nextAttention(rows, selectedSession(rows, this.selectedId, self)?.id, delta);
    if (!target) return false;
    this.selectedId = target;
    return true;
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
