import type { ContextUsage, OverviewFilter, SessionOverview, SessionOverviewItem, TurnActivity } from '../types.js';
import { compareOverviewSessions, phaseRank } from '../collectors/overview-order.js';
import { filteredSessions, isLiveOverviewTarget, moveSelection, needsAttention, nextAttention,
  receiptsOption, resolveOverviewSelection, selectedSession, writeUiState, type UiPreferences } from './state.js';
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
  activeAgentCount?: number;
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
  private searchEditor?: LineEditor;
  private searchPick?: { query: string; id: string; tmuxSession?: string; tmuxPane?: string };
  private rows: SessionOverviewItem[] = [];
  private order?: { scope: string; anchor?: string; localAt?: number };
  private observed?: SessionOverview;
  private observedSelf?: string;
  private viewer?: string;
  private namespace = '';
  private readonly history = new CompletionHistory();
  private pendingSave = Promise.resolve();
  constructor(private readonly onSaveError?: () => void) {}
  private peers?: { search: string; selectedId?: string; signals: Set<string> };

  get editor(): LineEditor | undefined { return this.searchEditor; }
  set editor(next: LineEditor | undefined) {
    this.searchEditor = next;
    this.searchPick = undefined;
  }
  get searchPickedId(): string | undefined {
    return this.searchPick?.query === this.query ? this.searchPick.id : undefined;
  }
  get query(): string { return this.editor?.value ?? this.search; }
  get peersOnly(): boolean { return Boolean(this.peers); }
  get peerIds(): Iterable<string> { return this.peers?.signals ?? []; }

  /** The shortcut keeps the ordinary cursor and search in memory and
   * leaves the saved overview filter untouched. */
  openPeers(signals: Iterable<string>): void {
    this.order = undefined;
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
    this.order = undefined;
  }

  private save(): void {
    if (this.viewer) {
      this.pendingSave = writeUiState(this.viewer, receiptsOption, this.history.checkpoint(this.namespace))
        .then(() => {}, () => this.onSaveError?.());
    }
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

  /** Keep the cursor in its previous slot when only recency or context
   * changes the ordering. Use the new rows throughout, including for Enter.
   * A higher priority, another project or a pin still takes precedence. */
  private keepCursor(previous: SessionOverviewItem[], cursor: string | undefined, self: string | undefined,
    group: UiPreferences['group'], filter: OverviewFilter): string | undefined {
    const before = filteredSessions(previous, filter, this.query, this.selectedId);
    const old = selectedSession(before, cursor, self);
    if (!old) return;
    const after = filteredSessions(this.rows, filter, this.query, this.selectedId);
    const start = after.findIndex(row => row.id === old.id);
    const task = after[start];
    if (!task || task.tmuxSession !== old.tmuxSession) return;
    const goal = Math.min(before.indexOf(old), after.length - 1);
    const step = Math.sign(goal - start);
    let to = start;
    while (to !== goal) {
      const row = after[to + step];
      if (Boolean(row.pinned) !== Boolean(task.pinned) || phaseRank(row) !== phaseRank(task) ||
          this.peers?.signals.has(row.id) !== this.peers?.signals.has(task.id) ||
          (group === 'project' && (row.projectName !== task.projectName || row.cwd !== task.cwd))) break;
      to += step;
    }
    if (to === start) return;
    const slot = this.rows.indexOf(after[to]);
    this.rows = this.rows.slice();
    this.rows.splice(this.rows.indexOf(task), 1);
    this.rows.splice(slot, 0, task);
    return task.id;
  }

  snapshot(snapshot: SessionOverview, pinned: string[], self?: string, local?: LocalActivity,
    group: UiPreferences['group'] = 'status', filter: OverviewFilter = 'all'): SessionOverview {
    const previous = this.rows;
    const localAt = local?.lastActivityAt.getTime();
    // Repainting after j/k must preserve the order the user just navigated.
    // Only a new observation should anchor a different task.
    const sameData = snapshot === this.observed && localAt === this.order?.localAt;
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
    const scope = JSON.stringify([this.namespace, self, this.peersOnly, group, filter, this.query, pinned]);
    const cursor = sameData ? this.order?.anchor ?? this.selectedId : this.selectedId;
    const anchor = !this.editor && this.order?.scope === scope && previous !== this.rows
      ? this.keepCursor(previous, cursor, self, group, filter) : undefined;
    this.order = this.editor ? undefined : { scope, anchor, localAt };
    // Hold the first preview across refreshes as well as explicit arrow picks.
    // If it disappears the next Enter must not choose another matching task.
    if (this.editor && !this.searchPickedId) this.rememberPreview(this.selection(filter, self));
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

  private resolve(filter: OverviewFilter, self?: string) {
    return resolveOverviewSelection(this.rows, {
      overviewFilter: filter, overviewSearch: this.query, overviewSearching: !!this.editor,
      overviewSelectionId: this.selectedId, overviewSelfSessionId: self, overviewSearchSelectionId: this.searchPickedId,
    });
  }

  private rememberPreview(row?: SessionOverviewItem): void {
    this.searchPick = this.editor && row
      ? { query: this.query, id: row.id, tmuxSession: row.tmuxSession, tmuxPane: row.tmuxPane } : undefined;
  }

  selection(filter: OverviewFilter, self?: string): SessionOverviewItem | undefined {
    return this.resolve(filter, self).selected;
  }

  move(filter: OverviewFilter, self: string | undefined, delta: number): void {
    const { rows, selected } = this.resolve(filter, self);
    const id = moveSelection(rows, selected?.id, delta);
    if (this.editor) this.rememberPreview(rows.find(row => row.id === id));
    else this.selectedId = id;
  }

  moveAttention(filter: OverviewFilter, self: string | undefined, delta: 1 | -1): boolean {
    const { rows, selected } = this.resolve(filter, self);
    const target = nextAttention(rows, selected?.id, delta);
    if (!target) return false;
    this.selectedId = target;
    return true;
  }

  finishSearch(save: boolean, filter: OverviewFilter, self?: string): boolean {
    let changed = false;
    if (save && this.editor) {
      const selected = this.selection(filter, self);
      changed = !!this.searchPickedId && (!selected || selected.tmuxSession !== this.searchPick?.tmuxSession ||
        selected.tmuxPane !== this.searchPick?.tmuxPane);
      this.search = this.editor.value.trim();
      // Empty is an explicit missing cursor. Undefined enables automatic
      // selection and could silently enter the replacement on another Enter.
      this.selectedId = changed ? '' : selected?.id;
    }
    this.editor = undefined;
    return !changed;
  }

  clearSearch(): void {
    this.search = '';
    this.selectedId = undefined;
  }
}
