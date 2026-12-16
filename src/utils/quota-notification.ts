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
          const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8')) as { at?: unknown };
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

/** One delivery attempt per account window and destination, across HUD processes. */
export function claimQuotaNotification(scope: string, command: string, nowMs: number): boolean {
  const key = createHash('sha256').update(JSON.stringify([scope, command])).digest('hex');
  const file = resolveHudStateFile(`quota-notify-${key}.json`);
  if (!file) return true; // Local transition/cooldown still works without writable state.
  pruneStaleQuotaNotifications(path.dirname(file), nowMs);
  try {
    fs.writeFileSync(file, JSON.stringify({ at: nowMs }), { flag: 'wx', mode: 0o600 });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    logHudError('quota-notify', error);
    return true;
  }
}
