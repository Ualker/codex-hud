/**
 * Retention of rate-limit windows across Codex's windowless snapshots.
 *
 * The moment a limit is spent Codex writes a snapshot with no window at all:
 * measured 2026-08-31 09:31:32Z, one second after the 5h window read 100%,
 * the next `token_count` carried `limit_id:"premium"`, both windows null and
 * a zeroed credit pool. Replacing the previous snapshot wholesale drops the
 * spent window with its `resets_at` — the one number that says when work can
 * resume, and the number the Codex TUI kept showing as "try again at 9:18 PM".
 *
 * Windows are fixed blocks (see quota-trend): a null slot does not mean the
 * block ended, so each slot keeps its last dated reading until that reading's
 * own reset passes. The result is marked so the quota row can still tell the
 * exhaustion apart from an ordinary reading of the same windows.
 */

import type { RateLimitSnapshot, RateLimitWindow } from '../types.js';

/** The reset that can release this alert. A spend control applies to the account. */
export function alertWindow(limits: RateLimitSnapshot | undefined): RateLimitWindow | undefined {
  if (!limits || limits.spend_control_reached) return undefined;
  const windows = [limits.primary, limits.secondary].filter((w): w is RateLimitWindow => Boolean(w));
  switch (limits.rate_limit_reached_type) {
    case 'primary': return limits.primary ?? undefined;
    case 'secondary': return limits.secondary ?? undefined;
    case 'weekly': return windows.find(w => w.window_minutes === 7 * 24 * 60);
    case 'five_hour': return windows.find(w => w.window_minutes === 5 * 60);
  }
  // Retained credit readings can identify a spent window even without a type.
  // If both are spent, work can resume only after the later reset.
  const spent = windows.filter(w => (w.used_percent ?? 0) >= 100);
  return spent.sort((a, b) => (b.resets_at ?? 0) - (a.resets_at ?? 0))[0]
    ?? (windows.length === 1 ? windows[0] : undefined);
}

function isLiveDatedWindow(
  window: RateLimitWindow | null | undefined,
  nowMs: number
): window is RateLimitWindow {
  return (
    Boolean(window) &&
    window?.resets_at !== undefined &&
    Number.isFinite(window.resets_at) &&
    window.resets_at * 1000 > nowMs
  );
}

/** Whether a snapshot states any window level of its own. */
function statesRateLimitWindow(snapshot: RateLimitSnapshot): boolean {
  return (
    snapshot.primary?.used_percent != null ||
    snapshot.secondary?.used_percent != null
  );
}

/** The quota reading can predate the record that last updated the credits. */
export function windowObservedAtMs(
  window: RateLimitWindow | null | undefined, observedAt: Date | number | null | undefined
): number | undefined {
  if (window?.used_percent == null) return undefined;
  const ms = window.windowObservedAtMs ?? (typeof observedAt === 'number' ? observedAt : observedAt?.getTime());
  return Number.isFinite(ms) ? ms : undefined;
}

export function latestWindowObservedAt(
  limits: RateLimitSnapshot | null | undefined, observedAt: Date | null | undefined
): Date | undefined {
  const latest = Math.max(
    windowObservedAtMs(limits?.primary, observedAt) ?? -Infinity,
    windowObservedAtMs(limits?.secondary, observedAt) ?? -Infinity
  );
  return Number.isFinite(latest) ? new Date(latest) : undefined;
}

export function hasRateLimitSignal(limits: RateLimitSnapshot): boolean {
  return statesRateLimitWindow(limits) ||
    Boolean(limits.rate_limit_reached_type) ||
    limits.spend_control_reached === true;
}

/** Bare credit records can name a separate pool (premium) from the windows (codex). */
export function differentQuotaPools(a: RateLimitSnapshot, b: RateLimitSnapshot): boolean {
  return a.limit_id != null && b.limit_id != null && a.limit_id !== b.limit_id &&
    hasRateLimitSignal(a) && hasRateLimitSignal(b);
}

/**
 * Keep metadata from the latest event, but compare each window at its own
 * observation time. The latest event may already have borrowed an older
 * reading in another file. A partial update is not a credit-only event.
 */
export function retainRateLimitWindows(
  previous: RateLimitSnapshot | null | undefined,
  incoming: RateLimitSnapshot,
  nowMs: number,
  previousObservedAtMs?: number
): RateLimitSnapshot {
  if (!previous || differentQuotaPools(previous, incoming)) return incoming;
  const slot = (key: 'primary' | 'secondary') => {
    const current = incoming[key];
    const prior = previous[key];
    if (current?.used_percent != null && current.windowObservedAtMs == null) return current;
    if (prior?.used_percent == null || !isLiveDatedWindow(prior, nowMs)) return current;
    const priorMs = windowObservedAtMs(prior, previousObservedAtMs);
    if (current?.windowObservedAtMs != null && (priorMs == null || priorMs <= current.windowObservedAtMs)) {
      return current;
    }
    // The weekly window moved from primary to secondary in Codex 0.150.
    const other = incoming[key === 'primary' ? 'secondary' : 'primary'];
    if (other?.used_percent != null && prior.window_minutes != null && other.window_minutes === prior.window_minutes) {
      return current;
    }
    return priorMs == null || prior.windowObservedAtMs === priorMs ? prior : { ...prior, windowObservedAtMs: priorMs };
  };
  const primary = slot('primary');
  const secondary = slot('secondary');
  if (primary === incoming.primary && secondary === incoming.secondary) return incoming;
  return {
    ...incoming,
    limit_id: hasRateLimitSignal(incoming)
      ? incoming.limit_id ?? previous.limit_id
      : previous.limit_id ?? incoming.limit_id,
    primary,
    secondary,
    ...(!statesRateLimitWindow(incoming) && { windowsRetained: true }),
  };
}
