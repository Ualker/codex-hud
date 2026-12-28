import { createHash } from 'node:crypto';
import type { SessionOverview, SessionOverviewItem } from '../types.js';
import { isWorkingPhase } from '../utils/detector-phases.js';

// A full 128-row checkpoint is below the 16 KiB tmux option read budget.
const LIMIT = 128;
const RETENTION = 7 * 24 * 60 * 60_000;
type Status = 'working' | 'unread' | 'marked' | 'read';
interface Receipt {
  turn: string;
  status: Status;
  at: number;
}

const digest = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 16);
const validHash = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{16}$/.test(value);
const isUnread = (receipt?: Receipt) => receipt?.status === 'unread' || receipt?.status === 'marked';
function turnKey(row: SessionOverviewItem): string {
  const activity = row.turnActivity;
  if (activity?.turnId) return digest(activity.turnId);
  return activity?.turnStartedAtMs ? digest('start:' + activity.turnStartedAtMs) : '';
}
function isWorking(row: SessionOverviewItem): boolean {
  const phase = row.turnActivity?.phase;
  return isWorkingPhase(phase) || phase === 'awaiting-approval';
}

/** The first idle observation is only a baseline. A prior working turn or a
 * change of turn ID is evidence that a completion happened in this viewer. */
function observe(row: SessionOverviewItem, previous: Receipt | undefined, now: number): Receipt | undefined {
  if (row.neverStarted || row.freshPrompt) return;
  const activity = row.turnActivity;
  if (row.unavailable || row.refreshing || !activity) return previous;
  const turn = turnKey(row);
  // The user owns an explicit mark, even if a pane closes or starts a turn.
  if (previous?.status === 'marked') {
    if (turn) previous.turn = turn;
    return previous;
  }
  if (activity.phase === 'exited' && previous?.status === 'unread') return previous;
  const completed = activity.phase === 'idle' && previous &&
    (previous.status !== 'read' || (turn && previous.turn && turn !== previous.turn));
  const status: Status = completed ? 'unread' : isWorking(row) ? 'working' : 'read';
  if (previous?.status === status) {
    if (previous.turn === turn) return previous;
    // A second completion is still unread. Keep its exact ID for race-safe
    // acknowledgement, but don't spawn tmux to repeat the same unread flag.
    if (status === 'unread' && now - previous.at < 3600_000) {
      previous.turn = turn;
      return previous;
    }
  }
  return { turn, status, at: now };
}

/** Viewer-local receipts contain only digests, state and a retention clock. */
export class CompletionHistory {
  private records = new Map<string, Receipt>();
  readonly unread = new Set<string>();

  restore(raw: unknown, namespace: string): void {
    this.records.clear();
    this.unread.clear();
    const saved = raw as { version?: unknown; namespace?: unknown; rows?: unknown } | null;
    if (saved?.version !== 1 || saved.namespace !== namespace || !Array.isArray(saved.rows)) return;
    const now = Date.now();
    for (const row of saved.rows.slice(0, LIMIT)) {
      if (!Array.isArray(row)) continue;
      const [id, turn, status, at] = row;
      if (validHash(id) && (turn === '' || validHash(turn)) &&
          (status === 'working' || status === 'read' || status === 'unread' || status === 'marked') &&
          Number.isSafeInteger(at) && now - at < RETENTION && at <= now + 60_000) {
        this.records.set(id, { turn, status, at });
      }
    }
  }

  update(snapshot: SessionOverview, self?: string, viewer?: string): boolean {
    const now = Date.now();
    const current = new Map<string, Receipt>();
    const seen = new Map<string, string>();
    this.unread.clear();
    for (const row of snapshot.sessions) {
      const id = digest(row.id);
      seen.set(id, row.id);
      const old = this.records.get(id);
      const previous = old && now - old.at < RETENTION ? old : undefined;
      if (previous?.status !== 'marked' && (row.id === self || (viewer && row.tmuxSession === viewer))) continue;
      const next = observe(row, previous, now);
      if (!next) continue;
      current.set(id, next);
    }
    // Discovery and binding snapshots can temporarily omit an existing
    // session during a reload. Missing rows cannot acknowledge a completion.
    for (const [id, receipt] of this.records) {
      if (!seen.has(id) && now - receipt.at < RETENTION) current.set(id, receipt);
    }
    // Merge first. A full page of quiet rows cannot displace an absent mark.
    this.trim(current);
    for (const [id, receipt] of current) {
      const row = seen.get(id);
      if (row && isUnread(receipt)) this.unread.add(row);
    }
    if (current.size === this.records.size && [...current].every(([id, receipt]) => this.records.get(id) === receipt)) return false;
    this.records = current;
    return true;
  }

  private trim(records: Map<string, Receipt>): void {
    if (records.size <= LIMIT) return;
    const priority = { marked: 0, unread: 1, working: 2, read: 3 };
    const ordered = [...records].sort(([, a], [, b]) =>
      priority[a.status] - priority[b.status] || (isUnread(a) ? b.at - a.at : 0));
    for (const [id] of ordered.slice(LIMIT)) records.delete(id);
  }

  mark(row: SessionOverviewItem): boolean {
    if (row.freshPrompt || row.neverStarted || row.id.startsWith('hud:')) return false;
    const id = digest(row.id);
    // Prefer the most recent user action even for a same-millisecond tie.
    const marked: Receipt = { turn: turnKey(row), status: 'marked', at: Date.now() };
    this.records.delete(id);
    this.records = new Map([[id, marked], ...this.records]);
    this.trim(this.records);
    for (const key of this.unread) if (!this.records.has(digest(key))) this.unread.delete(key);
    this.unread.add(row.id);
    return true;
  }

  acknowledge(id: string, expectedTurnId?: string, row?: SessionOverviewItem): boolean {
    const receipt = this.records.get(digest(id));
    if (!receipt || !isUnread(receipt) || (expectedTurnId && receipt.turn !== digest(expectedTurnId))) return false;
    this.unread.delete(id);
    receipt.status = row && isWorking(row) ? 'working' : 'read';
    receipt.at = Date.now();
    return true;
  }

  checkpoint(namespace: string): unknown {
    return { version: 1, namespace,
      rows: [...this.records].map(([id, receipt]) => [id, receipt.turn, receipt.status, receipt.at]) };
  }
}
