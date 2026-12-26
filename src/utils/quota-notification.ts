import { readTextSync } from './regular-file.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { resolveHudStateFile } from './state-dir.js';
import { logHudError } from './hud-log.js';

const QUOTA_NOTIFY_RETENTION_MS = 7 * 24 * 60 * 60_000;
const QUOTA_NOTIFY_FILE_PATTERN = /^quota-notify-[a-f0-9]+\.json$/;

function pruneStaleQuotaNotifications(dir: string, nowMs: number): void {
  try {
    for (const entry of fs.readdirSync(dir)) {
      if (!QUOTA_NOTIFY_FILE_PATTERN.test(entry)) continue;
      const fullPath = path.join(dir, entry);
      try {
        const stat = fs.lstatSync(fullPath);
        if (!stat.isFile()) continue;
        let recordedAt: number | undefined;
        try {
          const parsed = JSON.parse(readTextSync(fullPath)) as { at?: unknown };
          if (typeof parsed?.at === 'number' && Number.isFinite(parsed.at)) {
            recordedAt = parsed.at;
          }
        } catch {
          // Fall back to file mtime if unreadable or malformed.
        }
        const ageBase = recordedAt !== undefined ? Math.min(recordedAt, stat.mtimeMs) : stat.mtimeMs;
        if (nowMs - ageBase > QUOTA_NOTIFY_RETENTION_MS) {
          fs.unlinkSync(fullPath);
        }
      } catch {
        // Ignore concurrent removals or transient stat errors.
      }
    }
  } catch {
    // Cleanup is best-effort and must never block notification claims.
  }
}

/**
 * Reserve a sliding range of consecutive seconds. Any two anchors within
 * two seconds share at least one exclusive create, even across processes
 * and minute boundaries. Opaque scopes and windowless readings stay exact.
 */
export function quotaClaimScopes(scope: string): string[] {
  let fields: unknown;
  try { fields = JSON.parse(scope); } catch { return [scope]; }
  if (!Array.isArray(fields) || fields.length !== 4 || !Number.isSafeInteger(fields[3])) return [scope];
  const [account, pool, slot, reset] = fields;
  return [0, 1, 2].map(delta => JSON.stringify([account, pool, slot, reset + delta]));
}

/** One delivery attempt per account window and destination, across HUD processes. */
export function claimQuotaNotification(scopes: readonly string[], command: string, nowMs: number): boolean {
  const files = scopes.map(scope => {
    const key = createHash('sha256').update(JSON.stringify([scope, command])).digest('hex');
    return `quota-notify-${key}.json`;
  });
  const first = resolveHudStateFile(files[0]);
  if (!first) return true; // In-memory cooldown still works without writable state.
  const dir = path.dirname(first);
  pruneStaleQuotaNotifications(dir, nowMs);
  const created: string[] = [];
  try {
    for (const name of files) {
      const file = path.join(dir, name);
      fs.writeFileSync(file, JSON.stringify({ at: nowMs }), { flag: 'wx', mode: 0o600 });
      created.push(file);
    }
    return true;
  } catch (error) {
    for (const file of created) {
      try { fs.unlinkSync(file); } catch { /* best-effort cleanup of our partial claim */ }
    }
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    logHudError('quota-notify', error);
    return true;
  }
}
