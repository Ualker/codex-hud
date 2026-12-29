import { createHash } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import type { SessionOverview } from '../types.js';
import { readFileVersion, type FileVersion } from '../utils/file-version.js';
import { claimSharedRefresh, readSharedSnapshot } from '../utils/shared-snapshot.js';
import { tmuxServer } from '../utils/tmux-server.js';

export interface SharedOverview extends SessionOverview {
  /** Only fully parsed rows receive a revision. Never persist raw file excerpts. */
  revisions: Record<string, string>;
}

export function overviewKey(namespace: string): string {
  // A new server can reuse a socket path. Include the server PID, but not
  // the per-session index, so only valid navigation targets are shared.
  const server = tmuxServer(process.env.TMUX) ?? process.env.TMUX ?? process.env.TMUX_TMPDIR ?? 'default';
  const privacy = process.env.CODEX_HUD_HIDE_TITLES === '1' ? '-private' : '';
  // Never adopt titles or failure messages written with older redaction rules.
  return `overview-v9-${namespace}-${createHash('sha256').update(server).digest('hex').slice(0, 12)}${privacy}`;
}

export function overviewRevision(file: FileVersion): string {
  const hash = createHash('sha256').update([file.dev, file.ino, file.size, file.mtimeMs, file.ctimeMs].join(':'));
  if (file.head) hash.update(file.head);
  if (file.tail) hash.update(file.tail);
  return hash.digest('hex');
}

function reviveOverview(value: unknown): SharedOverview | null {
  if (!value || typeof value !== 'object') return null;
  const snapshot = value as SharedOverview;
  if (!Array.isArray(snapshot.sessions) || !snapshot.revisions || typeof snapshot.revisions !== 'object' ||
    !Object.values(snapshot.revisions).every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value))) return null;
  for (const row of snapshot.sessions) {
    if (!row || typeof row.id !== 'string' ||
      (row.initialBranch !== undefined && typeof row.initialBranch !== 'string') ||
      (row.rolloutPath !== undefined && typeof row.rolloutPath !== 'string')) return null;
    if (row.targets === undefined) continue;
    if (!Array.isArray(row.targets) || !row.targets.every(target => target && typeof target.tmuxSession === 'string' &&
      (target.tmuxPane === undefined || typeof target.tmuxPane === 'string') &&
      (target.codexExited === undefined || typeof target.codexExited === 'boolean') &&
      (target.label === undefined || typeof target.label === 'string'))) return null;
  }
  const date = (value: unknown): Date | undefined => {
    const result = new Date(value as string);
    return Number.isFinite(result.getTime()) ? result : undefined;
  };
  const updatedAt = date(snapshot.updatedAt);
  if (!updatedAt) return null;
  return {
    ...snapshot, updatedAt,
    sessions: snapshot.sessions.map(row => ({
      ...row, lastActivityAt: date(row.lastActivityAt),
      contextUsage: row.contextUsage ? { ...row.contextUsage, lastCompactTime: date(row.contextUsage.lastCompactTime) } : undefined,
      turnActivity: row.turnActivity ? {
        ...row.turnActivity,
        since: date(row.turnActivity.since) ?? updatedAt,
        lastActivityAt: date(row.turnActivity.lastActivityAt) ?? updatedAt,
      } : undefined,
    })),
  };
}

interface SnapshotRead {
  shared?: SharedOverview;
  reuse?: boolean;
  pending?: Set<string>;
  release?: () => void;
}

/** Under sustained load a scan may have a visible queue of its own. Share
 * that progress, never call a queued row current, and retry only those files. */
function adopt(shared: SharedOverview, changed: Set<string>, budget: number): SnapshotRead | undefined {
  const pending = new Set<string>();
  for (const file of changed) {
    if (shared.revisions[file]) {
      try {
        if (overviewRevision(readFileVersion(file)) === shared.revisions[file]) continue;
      } catch { return; }
    }
    if (changed.size <= budget) return;
    pending.add(file);
  }
  if (pending.size) {
    const present = new Set(shared.sessions.map(row => row.rolloutPath));
    for (const file of pending) if (!present.has(file)) return;
  }
  return { shared, reuse: true, pending };
}

/** On a simultaneous wake, give one peer a bounded head start. A real append
 * still outruns the 1.5s TTL because changed files need current fingerprints. */
export async function readOverview(
  key: string, namespace: string, now: number, previous: Date, changed: Set<string> | null, budget: number,
): Promise<SnapshotRead> {
  const read = () => {
    const shared = readSharedSnapshot(key, 1500, reviveOverview, now);
    return shared?.namespace === namespace ? shared : undefined;
  };
  const shared = read();
  if (!changed) return { shared }; // A binding change needs a fresh tmux inventory.
  if (shared && shared.updatedAt > previous) {
    const result = adopt(shared, changed, budget);
    if (result) return result;
  }

  const release = claimSharedRefresh(key);
  if (release !== 'busy') return { shared, release };
  for (const delay of [8, 16, 32, 64]) {
    await pause(delay);
    const fresh = read();
    if (fresh && fresh.updatedAt > previous && (!shared || fresh.updatedAt > shared.updatedAt)) {
      return adopt(fresh, changed, budget) ?? { shared: fresh };
    }
  }
  return { shared };
}
