import { promises as fs } from 'node:fs';
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { getCodexDataNamespace, getCodexHome, getSessionsDir } from '../utils/codex-path.js';
import { readSharedSnapshot, writeSharedSnapshot } from '../utils/shared-snapshot.js';
import { addDirectoryFiles, dateDirectory, normalizePath, parseRolloutFilename, peekRolloutMetadata, type SessionFile } from './rollout-discovery.js';
import { recentIndexedRolloutPaths } from './state-databases.js';
import type { FileVersion } from '../utils/file-version.js';

const ACTIVE_MS = 30 * 60_000;
const HISTORY_PAGE_SIZE = 256;
const HISTORY_RECHECK_MS = 30_000;

interface HistoryProgress {
  checkedAt: number;
  after: string | null;
  recent: string[];
  nearbyRevision: string;
}

function isHistoryPath(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}\/\d{2}\/\d{2}\/[^/]+$/.test(value) &&
    parseRolloutFilename(path.basename(value)) !== null;
}

function reviveProgress(raw: unknown): HistoryProgress | null {
  if (!raw || typeof raw !== 'object') return null;
  const { checkedAt, after, recent, nearbyRevision } = raw as Partial<HistoryProgress>;
  if (typeof checkedAt !== 'number' || !Number.isFinite(checkedAt) ||
    typeof nearbyRevision !== 'string' || !(after === null || isHistoryPath(after)) ||
    !Array.isArray(recent) || !recent.every(isHistoryPath)) return null;
  return { checkedAt, after, recent, nearbyRevision };
}

/** Walk newest dates first and skip entire subtrees already covered by the cursor.
 * Appending to an old rollout need not change its directory's mtime. */
async function* historyPaths(root: string, after: string | null, prefix = '', depth = 0): AsyncGenerator<string> {
  let entries;
  try {
    entries = await fs.readdir(path.join(root, prefix), { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return;
    throw error;
  }
  const pattern = depth === 0 ? /^\d{4}$/ : /^\d{2}$/;
  const names = entries.filter(entry => depth === 3
    ? entry.isFile() && entry.name.startsWith('rollout-')
    : entry.isDirectory() && pattern.test(entry.name)).map(entry => entry.name).sort().reverse();
  for (const name of names) {
    const relative = path.join(prefix, name);
    if (after && relative >= after) continue;
    if (depth < 3) yield* historyPaths(root, after, relative, depth + 1);
    else if (parseRolloutFilename(name)) yield relative;
  }
}

async function readHistoryPage(root: string, cursor: string | null, paths: Set<string>): Promise<string | null> {
  let last: string | null = null;
  let count = 0;
  for await (const file of historyPaths(root, cursor)) {
    if (count === HISTORY_PAGE_SIZE) return last;
    paths.add(path.join(root, file));
    last = file;
    count++;
  }
  return null;
}

export interface OverviewFile extends SessionFile {
  version: FileVersion;
}

async function readRecentFile(file: string, sinceMs: number): Promise<OverviewFile | null> {
  const parsed = parseRolloutFilename(path.basename(file));
  if (!parsed) return null;
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.mtimeMs < sinceMs) return null;
    const metadata = peekRolloutMetadata(file);
    if (metadata?.sessionId !== parsed.sessionId) return null;
    return { ...parsed, path: file, source: metadata.source, size: stat.size, modifiedAt: stat.mtime, version: metadata.version };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Read timestamps before opening JSONL files. Yield between bounded batches even on a large history. */
export class OverviewRollouts {
  private historyRoot = '';
  private previousNames?: Set<string>;
  private progress?: HistoryProgress;
  private changedFiles = new Map<string, number>();

  noteFileChange(file: string, now: number): void {
    if (!parseRolloutFilename(path.basename(file))) return;
    this.changedFiles.delete(file);
    this.changedFiles.set(file, now);
    // A HUD can stay in single-session mode for days without reading the overview.
    if (this.changedFiles.size > HISTORY_PAGE_SIZE) this.changedFiles.delete(this.changedFiles.keys().next().value!);
  }

  async find(now: number): Promise<OverviewFile[]> {
    const root = getSessionsDir();
    const rootPrefix = root.endsWith(path.sep) ? root : root + path.sep;
    const since = now - ACTIVE_MS;
    const paths = new Set<string>();
    const indexed = await recentIndexedRolloutPaths(since);
    // The default state database may describe a different sessions override.
    const customRoot = process.env.CODEX_SESSIONS_PATH && root !== normalizePath(path.join(getCodexHome(), 'sessions'));
    const needsHistory = indexed === null || !!customRoot;
    const nearby = new Set<string>();
    const yesterday = new Date(now);
    yesterday.setDate(yesterday.getDate() - 1);
    await Promise.all([new Date(now), yesterday].map(async date => {
      const dir = dateDirectory(root, date);
      try {
        const resolved = await fs.realpath(dir);
        if (resolved.startsWith(rootPrefix)) await addDirectoryFiles(resolved, nearby);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
      }
    }));
    if (root !== this.historyRoot || !needsHistory) {
      this.historyRoot = root;
      this.previousNames = undefined;
      this.progress = undefined;
    }
    const key = needsHistory ? `overview-history-${getCodexDataNamespace()}` : '';
    const nearbyRevision = needsHistory ? createHash('sha256').update([...nearby].sort().join('\0')).digest('hex') : '';
    let progress = this.progress;
    const known = new Set(progress?.recent);
    let scanned = false;
    if (needsHistory) {
      const shared = readSharedSnapshot(key, ACTIVE_MS, reviveProgress, now);
      if (shared && (!progress || shared.checkedAt >= progress.checkedAt)) {
        progress = shared;
        for (const file of shared.recent) known.add(file);
      }
      // Newly created names enter immediately. A resumed older file without a
      // live binding or state index is rediscovered by the rotating scan.
      for (const file of nearby) {
        const justAdded = this.previousNames && !this.previousNames.has(file);
        const createdAt = parseRolloutFilename(path.basename(file))?.timestamp.getTime() ?? 0;
        if (justAdded || createdAt >= since) paths.add(file);
      }
      // A new HUD may adopt a completed empty scan from before a date folder
      // appeared. Check the newest page even if the files carry older names.
      const changedBeforeStart = !this.previousNames && progress && !progress.after && progress.nearbyRevision !== nearbyRevision;
      if (!progress || changedBeforeStart || now < progress.checkedAt ||
        now - progress.checkedAt >= (progress.after ? 1000 : HISTORY_RECHECK_MS)) {
        const after = await readHistoryPage(root, progress?.after ?? null, paths);
        progress = { checkedAt: now, after, recent: [], nearbyRevision };
        scanned = true;
      }
    } else {
      for (const file of nearby) paths.add(file);
    }
    // Revalidate shared paths just like index entries; a directory could
    // have been moved or replaced with a symlink since the snapshot.
    const additional = [...(indexed ?? []), ...Array.from(known, file => path.join(root, file))];
    for (const [file, observedAt] of this.changedFiles) {
      if (observedAt >= since && file.startsWith(rootPrefix)) additional.push(file);
      else this.changedFiles.delete(file);
    }
    for (const raw of additional) {
      if (!path.isAbsolute(raw) || paths.has(raw)) continue;
      try {
        const file = await fs.realpath(raw);
        if (file.startsWith(rootPrefix)) paths.add(file);
      } catch { /* A thread may have been archived after the index query. */ }
    }

    const files: OverviewFile[] = [];
    const candidates = [...paths];
    for (let i = 0; i < candidates.length; i += 32) {
      const batch = await Promise.all(candidates.slice(i, i + 32).map(file => readRecentFile(file, since)));
      for (const file of batch) if (file) files.push(file);
    }
    if (needsHistory && progress) {
      this.previousNames = nearby;
      const recent = files.map(file => path.relative(root, file.path)).filter(isHistoryPath);
      this.progress = { ...progress, recent, nearbyRevision };
      if (scanned || recent.some(file => !known.has(file)) || progress.nearbyRevision !== nearbyRevision) {
        // Another HUD may have advanced the cursor while this page was being
        // checked. Retain that progress and any names it discovered meanwhile.
        const latest = readSharedSnapshot(key, ACTIVE_MS, reviveProgress, now);
        if (latest) {
          const discovered = latest.recent.filter(file => !known.has(file));
          const cursor = latest.checkedAt > progress.checkedAt ? latest : this.progress;
          this.progress = { ...cursor, recent: [...new Set([...recent, ...discovered])] };
        }
        writeSharedSnapshot(key, this.progress, Math.max(now, this.progress.checkedAt));
      }
    }
    return files.sort((a, b) => b.modifiedAt.getTime() - a.modifiedAt.getTime());
  }
}
