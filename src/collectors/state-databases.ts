import * as fs from 'node:fs';
import * as path from 'node:path';
import { querySqlite, readSqliteRevision } from './sqlite.js';
import { getCodexHome } from '../utils/codex-path.js';

export function databaseCandidates(kind: 'logs' | 'state'): string[] {
  const codexHome = getCodexHome();
  let entries: string[];

  try {
    entries = fs.readdirSync(codexHome);
  } catch {
    return [];
  }

  const databases: { file: string; modified: number }[] = [];
  for (const entry of entries) {
    if (/^(logs|state)(?:_\d+)?\.sqlite$/.exec(entry)?.[1] !== kind) continue;
    const file = path.join(codexHome, entry);
    try {
      const stat = fs.statSync(file);
      if (stat.isFile()) databases.push({ file, modified: stat.mtimeMs });
    } catch { /* A schema may be retired during discovery. */ }
  }
  return databases.sort((left, right) => right.modified - left.modified).map(db => db.file);
}

type IndexedRow = { updated: number; path: string };
interface IndexSnapshot {
  version: string;
  cutoff: number;
  // Null denotes a verified schema without updated_at, not a failed query.
  rows: IndexedRow[] | null;
}

// Quota and overview use different result limits. A moving lower bound can
// only remove a suffix of a time-ordered result, even with LIMIT. Expanding
// the window, changing the schema or committing a WAL frame requires a read.
const snapshots = new Map<string, IndexSnapshot>();

async function indexedRows(db: string, cutoff: number, limit?: number): Promise<IndexedRow[] | null> {
  const key = JSON.stringify([db, limit]);
  const version = readSqliteRevision(db)?.version;
  const previous = snapshots.get(key);
  if (version && previous?.version === version && cutoff >= previous.cutoff) return previous.rows;

  const schema = await querySqlite(db, ['PRAGMA table_info(threads)'], 'metadata');
  if (schema === null) return null;
  let rows: IndexedRow[] | null = null;
  if (schema.split('\n').some(row => row.split('\x1f')[1] === 'updated_at')) {
    const result = await querySqlite(db, [
      `SELECT updated_at, rollout_path FROM threads WHERE updated_at >= ${cutoff} AND archived = 0 ORDER BY updated_at DESC${limit ? ` LIMIT ${Math.trunc(limit)}` : ''}`,
    ], 'metadata');
    if (result === null) return null;
    rows = [];
    for (const line of result.split('\n')) {
      const separator = line.indexOf('\x1f');
      const updated = Number(line.slice(0, separator));
      if (separator > 0 && Number.isFinite(updated)) rows.push({ updated, path: line.slice(separator + 1) });
    }
  }
  if (version && (!rows || rows.length <= 256) && readSqliteRevision(db)?.version === version) {
    if (!previous && snapshots.size >= 4) snapshots.delete(snapshots.keys().next().value!);
    snapshots.set(key, { version, cutoff, rows });
  }
  return rows;
}

/** A resumed thread continues appending in its original creation-date directory. */
export async function recentIndexedRolloutPaths(sinceMs: number, limit?: number): Promise<string[] | null> {
  const paths = new Set<string>();
  const cutoff = Math.floor(sinceMs / 1000);
  let available = false;
  for (const db of databaseCandidates('state').slice(0, 2)) {
    const rows = await indexedRows(db, cutoff, limit);
    if (!rows) continue;
    available = true;
    for (const row of rows) if (row.path && row.updated >= cutoff) paths.add(row.path);
  }
  return available ? [...paths] : null;
}
