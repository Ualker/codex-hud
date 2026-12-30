/** Filesystem discovery and canonical rollout identity, independent of pane binding. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { getCodexHome, getSessionsDir, stripExtendedPathPrefix } from '../utils/codex-path.js';
import { fileWasReplaced, sameFileVersion, readFileVersion, type FileVersion } from '../utils/file-version.js';
import { MAX_JSONL_RECORD_BYTES, JsonlReadError } from '../utils/jsonl-tail.js';
import { logHudError } from '../utils/hud-log.js';
import { openRegularFileSync, readInputSync } from '../utils/regular-file.js';
import { auxiliaryThread } from '../protocol/rollout-record.js';
import type { AuxiliaryThread, SessionInfo } from '../types.js';
export const DEFAULT_LOOKBACK_DAYS = 30;

export interface SessionFile {
  path: string;
  sessionId: string;
  timestamp: Date;
  size: number;
  modifiedAt: Date;
  metadata?: SessionInfo;
  auxiliary?: AuxiliaryThread;
}

const IS_WINDOWS = process.platform === 'win32';
const pathKey = (value: string) => IS_WINDOWS ? value.toLowerCase() : value;

/** A different sessions root must not inherit the default index or archive. */
export function customSessionsRoot(): string | null {
  if (!process.env.CODEX_SESSIONS_PATH) return null;
  const root = getSessionsDir();
  const defaultRoot = normalizePath(path.join(getCodexHome(), 'sessions'));
  return defaultRoot && pathKey(root) === pathKey(defaultRoot) ? null : root;
}

/** Resolve symlinks before testing membership, including directory aliases. */
export function scopedRolloutPath(file: string, root: string | null): string | null {
  const resolved = normalizePath(file);
  if (!resolved || !root) return resolved;
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  return pathKey(resolved).startsWith(pathKey(prefix)) ? resolved : null;
}

export function normalizePath(input?: string | null): string | null {
  if (!input) {
    return null;
  }

  const cleaned = stripExtendedPathPrefix(input);
  try {
    return fs.realpathSync(cleaned);
  } catch {
    return path.resolve(cleaned);
  }
}

/**
 * Peek at the first line of a rollout file to get its CWD
 */
function readFirstLine(filePath: string): string | null {
  const { fd } = openRegularFileSync(filePath);
  try {
    const chunks: Buffer[] = [];
    let length = 0;
    while (length < MAX_JSONL_RECORD_BYTES) {
      const chunkSize = length === 0 ? 4096 : 64 * 1024;
      const buffer = Buffer.allocUnsafe(Math.min(chunkSize, MAX_JSONL_RECORD_BYTES - length));
      const count = readInputSync(fd, buffer, length);
      // The parser and the agent tracker both commit through a newline.
      // A JSON-shaped prefix is not yet a binding, even if JSON.parse accepts it.
      if (count === 0) return null;
      const bytes = buffer.subarray(0, count);
      const newline = bytes.indexOf(0x0a);
      const fragment = newline < 0 ? bytes : bytes.subarray(0, newline);
      chunks.push(fragment);
      length += fragment.length;
      if (newline >= 0) break;
    }
    if (length === MAX_JSONL_RECORD_BYTES) {
      throw new JsonlReadError('JSONL_RECORD_TOO_LARGE', `Rollout first record exceeds the ${MAX_JSONL_RECORD_BYTES}-byte limit: ${filePath}`);
    }
    if (!length) return null;
    return (chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, length)).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

interface RolloutCwdCacheEntry {
  cwd: string | null;
  sessionId: string | null;
  auxiliary?: AuxiliaryThread;
  version: FileVersion;
  checkedAt: number;
  readLimitExceeded?: boolean;
}

// Appends cannot change session_meta, but rotation/replacement can. Keep the
// bounded content check so a same-path replacement cannot inherit another identity.
const rolloutCwdCache = new Map<string, RolloutCwdCacheEntry>();
const ROLLOUT_CWD_CACHE_LIMIT = 8192;

// Only inactive quota candidates may reuse a recent check based on stat.
// Binding, overview and hot quota paths always verify content on the open fd.
const INACTIVE_RECHECK_MS = 5 * 60_000;

export function peekRolloutMetadata(filePath: string, inactiveStat?: FileVersion): RolloutCwdCacheEntry | null {
  const cached = rolloutCwdCache.get(filePath);
  const now = Date.now();
  if (cached) {
    rolloutCwdCache.delete(filePath);
    rolloutCwdCache.set(filePath, cached);
    if (inactiveStat && now >= cached.checkedAt && now - cached.checkedAt < INACTIVE_RECHECK_MS &&
        sameFileVersion(inactiveStat, cached.version)) return cached;
  }
  let version: FileVersion;
  try {
    version = readFileVersion(filePath, cached?.version);
  } catch {
    rolloutCwdCache.delete(filePath);
    return null;
  }
  if (cached && !fileWasReplaced(cached.version, version) &&
    (cached.readLimitExceeded || (cached.cwd !== null && cached.sessionId !== null) || sameFileVersion(cached.version, version))) {
    cached.version = version;
    cached.checkedAt = now;
    return cached;
  }

  let cwd: string | null = null;
  let sessionId: string | null = null;
  let auxiliary: AuxiliaryThread | undefined;
  let readLimitExceeded = false;
  try {
    const firstLine = readFirstLine(filePath);
    if (firstLine) {
      const entry = JSON.parse(firstLine.trim());
      if (entry.type === 'session_meta' && entry.payload) {
        cwd = normalizePath(entry.payload.cwd);
        auxiliary = auxiliaryThread(entry.payload.thread_source, entry.payload.source);
        if (typeof entry.payload.id === 'string' && entry.payload.id.length > 0 && entry.payload.id.length <= 512) {
          sessionId = entry.payload.id;
        }
      }
    }
  } catch (error) {
    if (error instanceof JsonlReadError) {
      readLimitExceeded = true;
      logHudError('rollout-discovery', error);
    } else if ((error as NodeJS.ErrnoException).code) {
      // An unavailable first line can be retried at the same file version.
      rolloutCwdCache.delete(filePath);
      return null;
    }
  }

  const metadata = { cwd, sessionId, auxiliary, version, checkedAt: now, readLimitExceeded };
  if (!cached && rolloutCwdCache.size >= ROLLOUT_CWD_CACHE_LIMIT) {
    const oldest = rolloutCwdCache.entries().next();
    if (!oldest.done) {
      const [key, entry] = oldest.value;
      // A sequential sweep just larger than capacity otherwise evicts the
      // next file on *every* lookup. Read the cold overflow without admitting
      // it until space ages out. Active callers can always evict one entry.
      const age = now - entry.checkedAt;
      if (inactiveStat && age >= 0 && age < INACTIVE_RECHECK_MS) return metadata;
      rolloutCwdCache.delete(key);
    }
  }
  rolloutCwdCache.set(filePath, metadata);
  return metadata;
}

export function peekRolloutCwd(filePath: string): string | null {
  return peekRolloutMetadata(filePath)?.cwd ?? null;
}

/**
 * Parse a rollout filename to extract timestamp and session ID
 * Format: rollout-YYYY-MM-DDTHH-MM-SS-<session-id>.jsonl
 */
export function parseRolloutFilename(filename: string): { timestamp: Date; sessionId: string } | null {
  // Match pattern: rollout-2026-01-15T17-47-44-019bc10d-c89d-7352-935c-76b351384357.jsonl
  const match = filename.match(
    /^rollout-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2})-([a-f0-9-]+)(?:_[a-f0-9-]+)?\.jsonl$/
  );

  if (!match) {
    return null;
  }

  // Parse timestamp: 2026-01-15T17-47-44 -> 2026-01-15T17:47:44
  const timestampStr = match[1].replace(/-(\d{2})-(\d{2})$/, ':$1:$2');
  const timestamp = new Date(timestampStr);

  if (isNaN(timestamp.getTime())) {
    return null;
  }

  return {
    timestamp,
    sessionId: match[2],
  };
}

async function entries(dir: string) {
  try {
    return await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

export function dateDirectory(root: string, date: Date): string {
  return path.join(root, String(date.getFullYear()), String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'));
}

export async function addDirectoryFiles(dir: string, paths: Set<string>): Promise<void> {
  for (const entry of await entries(dir)) {
    if (entry.isFile() && parseRolloutFilename(entry.name)) {
      paths.add(path.join(dir, entry.name));
    }
  }
}

/**
 * Find all rollout files in a date directory
 */
function findRolloutsInDir(dirPath: string, options: {
  strict?: boolean; sinceMs?: number; sessionId?: string; root?: string;
} = {}): SessionFile[] {
  const { strict, sinceMs = -Infinity, sessionId } = options;
  const results: SessionFile[] = [];

  if (!strict && !fs.existsSync(dirPath)) {
    return results;
  }

  try {
    const files = fs.readdirSync(dirPath);
    const root = options.root ?? customSessionsRoot();

    for (const file of files) {
      if (!file.startsWith('rollout-') || !file.endsWith('.jsonl')) {
        continue;
      }

      // A lookup for one pending thread must not open its neighbours' logs.
      if (sessionId && !file.includes(sessionId)) continue;
      const parsed = parseRolloutFilename(file);
      if (!parsed || (sessionId && parsed.sessionId !== sessionId)) {
        continue;
      }

      const candidate = path.join(dirPath, file);
      const fullPath = root ? scopedRolloutPath(candidate, root) : candidate;
      if (!fullPath) continue;
      try {
        const stats = fs.statSync(fullPath);
        if (!stats.isFile() || stats.mtimeMs < sinceMs) continue;
        const metadata = peekRolloutMetadata(fullPath);
        if (metadata?.sessionId !== parsed.sessionId) continue;
        // Exact lookups return the role so the caller can reject an auxiliary thread
        // even if SQLite has not committed the corresponding edge yet.
        if (!sessionId && metadata.auxiliary) continue;
        results.push({
          path: fullPath,
          sessionId: parsed.sessionId,
          timestamp: parsed.timestamp,
          size: stats.size,
          modifiedAt: stats.mtime,
          auxiliary: metadata.auxiliary,
        });
      } catch (error) {
        if (strict && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        // Skip files we cannot stat
      }
    }
  } catch (error) {
    if (strict && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    // Directory read error
  }

  return results;
}

/**
 * Find all rollout files within the last N days
 */
export function findRolloutsInDays(maxDaysBack: number = DEFAULT_LOOKBACK_DAYS): SessionFile[] {
  const sessionsDir = getSessionsDir();
  const now = new Date();
  const rollouts: SessionFile[] = [];

  for (let daysAgo = 0; daysAgo <= maxDaysBack; daysAgo++) {
    const date = new Date(now);
    date.setDate(date.getDate() - daysAgo);

    const year = date.getFullYear().toString();
    const month = (date.getMonth() + 1).toString().padStart(2, '0');
    const day = date.getDate().toString().padStart(2, '0');

    const dayDir = path.join(sessionsDir, year, month, day);
    rollouts.push(...findRolloutsInDir(dayDir));
  }

  return rollouts;
}

/**
 * Find the most recent rollout file
 * Searches backwards from today's date
 */
export function findMostRecentRollout(
  maxDaysBack: number = DEFAULT_LOOKBACK_DAYS,
  targetCwd?: string
): SessionFile | null {
  const normalizedTarget = normalizePath(targetCwd);
  const sessionsDir = getSessionsDir();

  if (!fs.existsSync(sessionsDir)) {
    return null;
  }

  const now = new Date();
  let allSessions: SessionFile[] = [];

  // Search backwards from today
  for (let daysAgo = 0; daysAgo <= maxDaysBack; daysAgo++) {
    const date = new Date(now);
    date.setDate(date.getDate() - daysAgo);

    const year = date.getFullYear().toString();
    const month = (date.getMonth() + 1).toString().padStart(2, '0');
    const day = date.getDate().toString().padStart(2, '0');

    const dayDir = path.join(sessionsDir, year, month, day);
    const rolloutsInDay = findRolloutsInDir(dayDir);

    // Filter by CWD if provided
    let sessions = rolloutsInDay;
    if (normalizedTarget) {
      const targetKey = pathKey(normalizedTarget);
      sessions = sessions.filter(r => {
        const cwd = peekRolloutCwd(r.path);
        return cwd !== null && pathKey(cwd) === targetKey;
      });
    }

    allSessions = allSessions.concat(sessions);

  }

  if (allSessions.length === 0) {
    return null;
  }

  // Sort by modification time (most recent first)
  allSessions.sort((a, b) => b.modifiedAt.getTime() - a.modifiedAt.getTime());

  return allSessions[0];
}

/**
 * Find rollout files modified within the last N seconds
 * Useful for finding actively-used sessions
 */
export function findActiveRollouts(
  withinSeconds: number = 60,
  targetCwd?: string,
  maxDaysBack: number = DEFAULT_LOOKBACK_DAYS,
  options: { strict?: boolean } = {}
): SessionFile[] {
  const normalizedTarget = normalizePath(targetCwd);
  const sessionsDir = getSessionsDir();

  if (!fs.existsSync(sessionsDir)) {
    return [];
  }

  const now = new Date();
  const cutoff = new Date(now.getTime() - withinSeconds * 1000);

  let rollouts: SessionFile[] = [];
  for (let daysAgo = 0; daysAgo <= maxDaysBack; daysAgo++) {
    const date = new Date(now);
    date.setDate(date.getDate() - daysAgo);

    const year = date.getFullYear().toString();
    const month = (date.getMonth() + 1).toString().padStart(2, '0');
    const day = date.getDate().toString().padStart(2, '0');

    const dayDir = path.join(sessionsDir, year, month, day);
    rollouts = rollouts.concat(findRolloutsInDir(dayDir, { strict: options.strict, sinceMs: cutoff.getTime() }));
  }

  // Filter to recently modified and CWD
  const targetKey = normalizedTarget ? pathKey(normalizedTarget) : null;
  return rollouts
    .filter((r) => {
      if (targetKey) {
        const cwd = peekRolloutCwd(r.path);
        if (cwd === null || pathKey(cwd) !== targetKey) return false;
      }
      return true;
    })
    .sort((a, b) => b.modifiedAt.getTime() - a.modifiedAt.getTime());
}

/**
 * Find a rollout file by session ID
 */
export function findRolloutBySessionId(
  sessionId: string,
  maxDaysBack: number = 7,
  root?: string
): SessionFile | null {
  const sessionsDir = getSessionsDir();

  if (!fs.existsSync(sessionsDir)) {
    return null;
  }

  const now = new Date();

  // Search backwards from today
  for (let daysAgo = 0; daysAgo <= maxDaysBack; daysAgo++) {
    const date = new Date(now);
    date.setDate(date.getDate() - daysAgo);

    const year = date.getFullYear().toString();
    const month = (date.getMonth() + 1).toString().padStart(2, '0');
    const day = date.getDate().toString().padStart(2, '0');

    const dayDir = path.join(sessionsDir, year, month, day);
    const match = findRolloutsInDir(dayDir, { sessionId, root })
      .sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime() ||
        b.modifiedAt.getTime() - a.modifiedAt.getTime())[0];
    if (match) {
      return match;
    }
  }

  return null;
}
