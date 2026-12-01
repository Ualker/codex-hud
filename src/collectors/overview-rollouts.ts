import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { getCodexHome, getSessionsDir } from '../utils/codex-path.js';
import { addDirectoryFiles, dateDirectory, normalizePath, parseRolloutFilename, peekRolloutMetadata, type SessionFile } from './rollout-discovery.js';
import { recentIndexedRolloutPaths } from './state-databases.js';
import type { FileVersion } from '../utils/file-version.js';

const ACTIVE_MS = 30 * 60_000;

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
  private lastHistoryScan = -Infinity;
  private historyRoot = '';
  private recentPaths: string[] = [];

  async find(now: number): Promise<OverviewFile[]> {
    const root = getSessionsDir();
    const since = now - ACTIVE_MS;
    const paths = new Set<string>();
    const indexed = await recentIndexedRolloutPaths(since);
    // The default state database may describe a different sessions override.
    const customRoot = process.env.CODEX_SESSIONS_PATH && root !== normalizePath(path.join(getCodexHome(), 'sessions'));
    const needsHistory = indexed === null || customRoot;
    const scanHistory = needsHistory && (root !== this.historyRoot || now - this.lastHistoryScan >= 30_000);
    if (scanHistory) {
      await addDirectoryFiles(root, paths, 3);
    } else {
      const yesterday = new Date(now);
      yesterday.setDate(yesterday.getDate() - 1);
      await Promise.all([dateDirectory(root, new Date(now)), dateDirectory(root, yesterday)]
        .map(dir => addDirectoryFiles(dir, paths)));
      if (needsHistory && root === this.historyRoot) for (const file of this.recentPaths) paths.add(file);
    }
    for (const raw of indexed ?? []) {
      if (!path.isAbsolute(raw) || paths.has(raw)) continue;
      try {
        const file = await fs.realpath(raw);
        if (file.startsWith(root + path.sep)) paths.add(file);
      } catch { /* A thread may have been archived after the index query. */ }
    }

    const files: OverviewFile[] = [];
    const candidates = [...paths];
    for (let i = 0; i < candidates.length; i += 32) {
      const batch = await Promise.all(candidates.slice(i, i + 32).map(file => readRecentFile(file, since)));
      for (const file of batch) if (file) files.push(file);
    }
    if (scanHistory) this.lastHistoryScan = now;
    this.historyRoot = root;
    this.recentPaths = needsHistory ? files.map(file => file.path) : [];
    return files.sort((a, b) => b.modifiedAt.getTime() - a.modifiedAt.getTime());
  }
}
