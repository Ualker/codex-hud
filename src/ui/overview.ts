import type { ContextUsage, OverviewFilter, OverviewInspection, SessionOverview, SessionOverviewItem, TurnActivity } from '../types.js';
import { compareOverviewSessions, phaseRank } from '../collectors/overview-order.js';
import { filteredSessions, isLiveOverviewTarget, moveSelection, needsAttention, nextAttention, overviewStatus,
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

type Address = Pick<SessionOverviewItem, 'id' | 'tmuxSession' | 'tmuxPane'>;
type Cursor = Address & { provisional?: boolean; pending?: boolean; confirmed?: boolean };

function address(row: Address): Address {
  return { id: row.id, tmuxSession: row.tmuxSession, tmuxPane: row.tmuxPane };
}

function sameTarget(left: Address, right: Address): boolean {
  return left.id === right.id && left.tmuxSession === right.tmuxSession && left.tmuxPane === right.tmuxPane;
}

function isSettled(row: SessionOverviewItem): boolean {
  return !row.refreshing && !row.freshPrompt && !row.neverStarted && !needsAttention(row) &&
    (!row.tmuxSession || isLiveOverviewTarget(row));
}

function priority(row: SessionOverviewItem): number {
  switch (overviewStatus(row).attention) {
    case 'approvals': return 0;
    case 'questions': return 1;
    case 'issues': return 2;
    default: return 3;
  }
}

/** Everything here belongs to one viewer. Never modify the collector's shared rows. */
export class OverviewView {
  private cursor?: Cursor;
  private inspection?: { target: Address; namespace: string };
  search = '';
  private searchEditor?: LineEditor;
  private searchPick?: Address & { query: string };
  private rows: SessionOverviewItem[] = [];
  private order?: { scope: string; anchor?: string; localAt?: number };
  private observed?: SessionOverview;
  private observedSelf?: string;
  private viewer?: string;
  private namespace = '';
  private readonly history = new CompletionHistory();
  private pendingSave = Promise.resolve();
  constructor(private readonly onSaveError?: () => void) {}
  private peers?: { search: string; cursor?: Cursor; signals: Set<string> };

  get selectedId(): string | undefined { return this.cursor?.id; }
  set selectedId(id: string | undefined) {
    const row = this.rows.find(item => item.id === id);
    this.cursor = id === undefined ? undefined
      : row ? { ...address(row), pending: needsAttention(row) } : { id, provisional: true };
  }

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

  /** The queue can advance behind details. Only retain an address, never a
   * stale row, its title or an earlier turn's approval. */
  inspect(row: Address | null): void {
    this.inspection = row ? { target: address(row), namespace: this.namespace } : undefined;
  }

  inspected(snapshot: SessionOverview, filter: OverviewFilter): OverviewInspection {
    if (!this.inspection) return { state: 'empty' };
    const { target, namespace } = this.inspection;
    if (!snapshot.updatedAt.getTime()) return { state: 'loading' };
    if (namespace !== this.namespace || (snapshot.namespace && namespace !== snapshot.namespace)) return { state: 'changed' };
    // A resolved peer is absent from the filtered queue. Recover its latest
    // state from the same scan, after verifying the full address.
    const row = (snapshot === this.observed ? this.rows.find(item => item.id === target.id) : undefined)
      ?? snapshot.sessions.find(item => item.id === target.id);
    if (!row || (target.tmuxSession && !isLiveOverviewTarget(row))) return { state: 'offline' };
    if (!sameTarget(target, row)) return { state: 'changed' };
    const settled = filter === 'attention' && isSettled(row);
    return { state: settled ? 'settled' : 'active', row };
  }

  /** The shortcut keeps the ordinary cursor and search in memory and
   * leaves the saved overview filter untouched. */
  openPeers(signals: Iterable<string>): void {
    this.order = undefined;
    this.peers = { cursor: this.cursor, search: this.search, signals: new Set(signals) };
    this.clearSearch();
  }

  closePeers(): void {
    if (!this.peers) return;
    this.search = this.peers.search;
    this.cursor = this.peers.cursor;
    this.peers = undefined;
    this.editor = undefined;
  }

  rename(session: string): void { this.viewer = session; }

  restore(session: string | undefined, receipts: unknown): void {
    this.viewer = session;
    this.namespace = getCodexDataNamespace();
    this.history.restore(receipts, this.namespace);
    this.releaseRows();
  }

  /** Drop both the collector snapshot and the decorated rows after a hidden
   * interval. Receipts still track turns completed while the list is closed. */
  releaseRows(): void {
    this.rows = [];
    this.observed = undefined;
    this.observedSelf = undefined;
    this.inspection = undefined;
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
    if (!task || !sameTarget(task, old)) return;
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

  /** Keep a waiting item's age stable while unrelated activity scrolls by.
   * A different question, turn or destination starts its own observation. */
  private orderAttention(previous: SessionOverviewItem[], now: Date): void {
    const before = new Map(previous.map(row => [row.id, row]));
    this.rows = this.rows.map(row => {
      if (!needsAttention(row)) return row;
      const old = before.get(row.id);
      const since = old && sameTarget(old, row) && priority(old) === priority(row) &&
        old.turnActivity?.turnId === row.turnActivity?.turnId ? old.attentionSince : undefined;
      const { questions, turn } = overviewStatus(row);
      const started = questions ? row.lastActivityAt : turn?.since;
      return { ...row, attentionSince: since ?? started ?? row.lastActivityAt ?? now };
    }).sort((a, b) => priority(a) - priority(b) ||
      (a.attentionSince?.getTime() ?? 0) - (b.attentionSince?.getTime() ?? 0));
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
    const cursorRow = this.cursor && this.rows.find(row => row.id === this.cursor?.id);
    // Compare with the address captured by the user's last action, not
    // merely with the same new snapshot used by the renderer.
    if (this.cursor?.provisional && cursorRow) this.selectedId = cursorRow.id;
    else if (this.cursor && cursorRow && !sameTarget(this.cursor, cursorRow)) this.selectedId = '';
    // A refreshing row can temporarily leave the queue. Remember that it
    // needed attention when selected until a complete scan resolves it.
    const settled = filter === 'attention' && this.cursor?.pending && cursorRow && isSettled(cursorRow);
    if (this.peers) {
      const { signals } = this.peers;
      // Keep checking peers in the snapshot for the heading. Only actionable
      // tasks pass the attention filter used for selection and navigation.
      this.rows = this.rows.filter(row => row.id !== self && row.tmuxSession !== this.viewer &&
        !row.freshPrompt && !row.neverStarted && isLiveOverviewTarget(row) && (row.refreshing || needsAttention(row)));
      // Prefer advertised tasks when priority and waiting time tie.
      if (signals.size) this.rows.sort((a, b) => Number(signals.has(b.id)) - Number(signals.has(a.id)));
    }
    if (filter === 'attention') {
      this.orderAttention(previous, snapshot.updatedAt);
      if (!this.editor && (settled || this.selectedId === undefined)) {
        // Queue advancement is useful until Enter confirms a search target.
        // Its second Enter must never activate the replacement task.
        this.selectedId = this.cursor?.confirmed ? '' : filteredSessions(this.rows, filter, this.query)[0]?.id;
      }
    }
    const scope = JSON.stringify([this.namespace, self, this.peersOnly, group, filter, this.query, pinned]);
    const cursor = sameData ? this.order?.anchor ?? this.selectedId : this.selectedId;
    const anchor = !this.editor && filter !== 'attention' && this.order?.scope === scope && previous !== this.rows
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
      ? { query: this.query, ...address(row) } : undefined;
  }

  selection(filter: OverviewFilter, self?: string): SessionOverviewItem | undefined {
    return this.resolve(filter, self).selected;
  }

  move(filter: OverviewFilter, self: string | undefined, delta: number): void {
    const { rows, selected } = this.resolve(filter, self);
    const id = moveSelection(rows, selected?.id, delta);
    if (id === undefined) return;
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
      changed = !!this.searchPickedId && (!selected || !this.searchPick || !sameTarget(selected, this.searchPick));
      this.search = this.editor.value.trim();
      // Empty is an explicit missing cursor. Undefined enables automatic
      // selection and could silently enter the replacement on another Enter.
      this.cursor = !changed && selected
        ? { ...address(selected), pending: needsAttention(selected), confirmed: true }
        : { id: '' };
    }
    this.editor = undefined;
    return !changed;
  }

  clearSearch(): void {
    this.search = '';
    this.selectedId = undefined;
  }
}
