import { createHash } from 'node:crypto';
import type { SessionOverview, SessionOverviewItem } from '../types.js';
import { isWorkingPhase } from './state.js';

// A full 128-row checkpoint is below the 16 KiB tmux option read budget.
const LIMIT = 128;
const RETENTION = 7 * 24 * 60 * 60_000;
type Status = 'working' | 'unread' | 'read';
interface Receipt {
  turn: string;
  status: Status;
  at: number;
}

const digest = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 16);
const validHash = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{16}$/.test(value);

/** The first idle observation is only a baseline. A prior working turn or a
 * change of turn ID is evidence that a completion happened in this viewer. */
function observe(row: SessionOverviewItem, previous: Receipt | undefined, now: number): Receipt | undefined {
  if (row.neverStarted || row.freshPrompt) return;
  const activity = row.turnActivity;
  if (row.unavailable || row.refreshing || !activity) return previous;
  const turn = activity.turnId ? digest(activity.turnId) :
    activity.turnStartedAtMs ? digest('start:' + activity.turnStartedAtMs) : '';
  const completed = activity.phase === 'idle' && previous &&
    (previous.status !== 'read' || (turn && previous.turn && turn !== previous.turn));
  const status: Status = completed ? 'unread' :
    isWorkingPhase(activity.phase) || activity.phase === 'awaiting-approval' ? 'working' : 'read';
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
          (status === 'working' || status === 'read' || status === 'unread') &&
          Number.isSafeInteger(at) && now - at < RETENTION && at <= now + 60_000) {
        this.records.set(id, { turn, status, at });
      }
    }
  }

  update(snapshot: SessionOverview, self?: string, viewer?: string): boolean {
    const now = Date.now();
    const current = new Map<string, Receipt>();
    const seen = new Set<string>();
    this.unread.clear();
    for (const row of snapshot.sessions) {
      const id = digest(row.id);
      seen.add(id);
      if (row.id === self || (viewer && row.tmuxSession === viewer)) continue;
      const old = this.records.get(id);
      const next = observe(row, old && now - old.at < RETENTION ? old : undefined, now);
      if (!next) continue;
      current.set(id, next);
      if (next.status === 'unread') this.unread.add(row.id);
    }
    // Discovery and binding snapshots can temporarily omit an existing
    // session during a reload. Missing rows cannot acknowledge a completion.
    for (const [id, receipt] of this.records) {
      if (current.size >= LIMIT) break;
      if (!seen.has(id) && now - receipt.at < RETENTION) current.set(id, receipt);
    }
    // Keep completions and running baselines ahead of already-read history.
    if (current.size > LIMIT) {
      const priority = { unread: 0, working: 1, read: 2 };
      const byPriority = [...current].sort((a, b) => priority[a[1].status] - priority[b[1].status]);
      for (const [id] of byPriority.slice(LIMIT)) current.delete(id);
    }
    if (current.size === this.records.size && [...current].every(([id, receipt]) => this.records.get(id) === receipt)) return false;
    this.records = current;
    return true;
  }

  acknowledge(id: string, expectedTurnId?: string): boolean {
    const receipt = this.records.get(digest(id));
    if (receipt?.status !== 'unread' || (expectedTurnId && receipt.turn !== digest(expectedTurnId))) return false;
    this.unread.delete(id);
    receipt.status = 'read';
    receipt.at = Date.now();
    return true;
  }

  checkpoint(namespace: string): unknown {
    return { version: 1, namespace,
      rows: [...this.records].map(([id, receipt]) => [id, receipt.turn, receipt.status, receipt.at]) };
  }
}
