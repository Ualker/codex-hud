import * as fs from 'node:fs';
import * as path from 'node:path';
import { querySqlite } from './sqlite.js';
import { getCodexHome } from '../utils/codex-path.js';

export function getStateDatabaseCandidates(): string[] {
  const codexHome = getCodexHome();
  let entries: string[];

  try {
    entries = fs.readdirSync(codexHome);
  } catch {
    return [];
  }

  return entries
    .filter((entry) => /^state(?:_\d+)?\.sqlite$/.test(entry))
    .map((entry) => path.join(codexHome, entry))
    .filter((entryPath) => {
      try {
        return fs.statSync(entryPath).isFile();
      } catch {
        return false;
      }
    })
    .sort((left, right) => {
      try {
        return fs.statSync(right).mtimeMs - fs.statSync(left).mtimeMs;
      } catch {
        return right.localeCompare(left);
      }
    });
}

/** A resumed thread continues appending in its original creation-date directory. */
export async function recentIndexedRolloutPaths(sinceMs: number, limit?: number): Promise<string[] | null> {
  const paths = new Set<string>();
  let available = false;
  for (const db of getStateDatabaseCandidates().slice(0, 2)) {
    const schema = await querySqlite(db, ['PRAGMA table_info(threads)'], 'metadata');
    if (!schema?.split('\n').some(row => row.split('\x1f')[1] === 'updated_at')) continue;
    const cutoff = Math.floor(sinceMs / 1000);
    const rows = await querySqlite(db, [
      `SELECT rollout_path FROM threads WHERE updated_at >= ${cutoff} AND archived = 0 ORDER BY updated_at DESC${limit ? ` LIMIT ${Math.trunc(limit)}` : ''}`,
    ], 'metadata');
    if (rows == null) continue;
    available = true;
    for (const file of rows.split('\n')) if (file) paths.add(file);
  }
  return available ? [...paths] : null;
}
