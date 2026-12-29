import { isRecord } from '../protocol/tool-call.js';
import type { NativeQuota } from './snapshot.js';
import { recentDiagnostic } from '../utils/diagnostics-contract.js';

import { isHistoryPhase, type HistoryPhase } from '../observer/session-state.js';
export interface FooterRequest {
  at: number;
  build: string | null;
  phase: HistoryPhase;
  since: number;
  changes: { phase: HistoryPhase; at: number }[];
  quota?: NativeQuota;
}

// Ignore malformed optional telemetry, including unexpected text fields.
// Old clients may send a perfectly valid frame with no quota projection.
export function nativeQuota(raw: unknown, now: number): NativeQuota | undefined {
  if (!isRecord(raw) || !Array.isArray(raw.windows) || raw.windows.length > 2 ||
      (raw.pool !== 'codex' && raw.pool !== 'single' && raw.pool !== 'unknown')) return;
  const windows: NativeQuota['windows'] = [];
  for (const q of raw.windows) {
    if (!isRecord(q) || (q.name !== '5h' && q.name !== '7d') || raw.pool === 'unknown' ||
        windows.some(w => w.name === q.name) || typeof q.left !== 'number' ||
        !Number.isInteger(q.left) || q.left < 0 || q.left > 100) return;
    if (q.resetAt !== undefined) {
      if (typeof q.resetAt !== 'number' || !Number.isSafeInteger(q.resetAt)) return;
      if (q.resetAt <= now) continue;
    }
    windows.push({ name: q.name, left: q.left, resetAt: q.resetAt });
  }
  return { pool: raw.pool, windows };
}


type BuildMatch = 'current' | 'outdated' | 'unknown';

export interface FrameHealth {
  lastRequestAt?: number;
  requestBuild: BuildMatch;
  lastSeenBuild: BuildMatch;
  requestFresh: boolean;
  phase?: HistoryPhase;
  since?: number;
  changes?: FooterRequest['changes'];
  quota?: NativeQuota;
}

// Keep evidence of a previously observed build separate from proof of a
// live request. Only the latter can certify current data or trigger an alert.
export function frameHealth(request: unknown, build: string | null, now = Date.now()): FrameHealth {
  const r = isRecord(request) ? request : {};
  const at = typeof r.at === 'number' && Number.isSafeInteger(r.at) && r.at > 0 && r.at <= now ? r.at : undefined;
  const fresh = recentDiagnostic(at, now);
  const lastSeenBuild = at && typeof r.build === 'string' && /^[a-f0-9]{64}$/.test(r.build) && build ?
    r.build === build ? 'current' : 'outdated' : 'unknown';
  const phase = fresh && isHistoryPhase(r.phase) ? r.phase : undefined;
  return {
    lastRequestAt: at, lastSeenBuild, requestFresh: fresh, requestBuild: fresh ? lastSeenBuild : 'unknown', phase,
    since: phase && at && typeof r.since === 'number' && r.since > 0 && r.since <= at ? r.since : undefined,
    changes: fresh && at && Array.isArray(r.changes) ? r.changes.slice(-4).flatMap(entry =>
      isRecord(entry) && isHistoryPhase(entry.phase) && typeof entry.at === 'number' && entry.at > 0 && entry.at <= at ?
        [{ phase: entry.phase, at: entry.at }] : []) : undefined,
    quota: fresh ? nativeQuota(r.quota, now) : undefined,
  };
}
