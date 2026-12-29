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
 * block ended, so each duration keeps its last dated reading until its
 * own reset passes. The result is marked so the quota row can still tell the
 * exhaustion apart from an ordinary reading of the same windows.
 */

import type { RateLimitSnapshot, RateLimitWindow } from '../types.js';

const slots = ['primary', 'secondary'] as const;

function namedDuration(type: string): number | undefined {
  if (type === 'weekly') return 7 * 24 * 60;
  if (type === 'five_hour') return 5 * 60;
}

function isNamedAlert(type: string): boolean {
  return type === 'primary' || type === 'secondary' || namedDuration(type) != null;
}

/** Resolve a named alert independently of credit balances and spending controls.
 * A numbered slot follows its original duration when Codex reorders the windows. */
function namedWindow(
  snapshot: RateLimitSnapshot, type: string, original?: RateLimitWindow
): RateLimitWindow | undefined {
  const duration = namedDuration(type) ?? original?.window_minutes;
  if (duration != null) {
    const matched = slots.find(key => snapshot[key]?.window_minutes === duration);
    if (matched) return snapshot[matched] ?? undefined;
  }
  if (type !== 'primary' && type !== 'secondary') return;
  const slot = snapshot[type];
  if (duration == null || slot?.window_minutes == null) return slot ?? undefined;
}

function reachedExpired(
  type: string, window: RateLimitWindow | undefined, reachedAt: number | undefined, nowMs: number
): boolean {
  if (window?.resets_at != null) return isExpiredWindow(window, nowMs);
  // Without a reset, even an alert raised at the very start of a fixed
  // window cannot extend past one full duration from that observation.
  const minutes = namedDuration(type) ?? window?.window_minutes;
  return minutes != null && minutes > 0 && reachedAt != null && nowMs >= reachedAt + minutes * 60_000;
}

/** The reset that can release this alert. A spend control applies to the account. */
export function alertWindow(limits: RateLimitSnapshot | undefined): RateLimitWindow | undefined {
  if (!limits || limits.spend_control_reached) return undefined;
  const type = limits.rate_limit_reached_type;
  if (type && isNamedAlert(type)) return namedWindow(limits, type);
  const windows = [limits.primary, limits.secondary].filter((w): w is RateLimitWindow => Boolean(w));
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

/**
 * Whether a snapshot is in an alert state: the account hit a limit, or the
 * degenerate post-exhaustion shape (no windows at all, a zeroed credit pool).
 * One predicate shared by the quota row and the notify hook, so "what counts
 * as hitting the wall" cannot drift between the pane and the notification.
 * Window alerts expire at reset. Account spending controls have no such reset.
 */
export function rateLimitAlertKind(
  limits: RateLimitSnapshot | undefined,
  nowMs: number
): 'reached' | 'credits-exhausted' | null {
  if (!limits) {
    return null;
  }
  if (limits.spend_control_reached) return 'reached';
  const spent = alertWindow(limits);
  // An explicit weekly (or named slot) alert can arrive without that window.
  // An unrelated expired slot says nothing about the named reset.
  if (limits.rate_limit_reached_type) {
    return reachedExpired(limits.rate_limit_reached_type, spent, limits.reachedObservedAtMs, nowMs) ? null : 'reached';
  }
  if (spent && isExpiredWindow(spent, nowMs)) return null;
  const knownWindows = [limits.primary, limits.secondary].filter(
    (window): window is RateLimitWindow => Boolean(window)
  );
  const datedWindows = knownWindows.filter(
    (window) =>
      window.resets_at !== undefined && Number.isFinite(window.resets_at)
  );
  if (
    datedWindows.length > 0 &&
    datedWindows.every((window) => isExpiredWindow(window, nowMs))
  ) {
    return null;
  }
  const live = liveWindows(limits, nowMs);
  const credits = limits.credits;
  // Windows retained across a windowless snapshot keep the reset time on the
  // row; the exhaustion they were retained through is still the alert.
  if (
    (live.length === 0 || limits.windowsRetained === true) &&
    credits?.has_credits === false &&
    credits.unlimited !== true
  ) {
    return 'credits-exhausted';
  }
  return null;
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

export function isExpiredWindow(window: RateLimitWindow, nowMs: number): boolean {
  return window.resets_at != null && Number.isFinite(window.resets_at) && window.resets_at * 1000 <= nowMs;
}

export function liveWindows(limits: RateLimitSnapshot | null | undefined, nowMs: number): RateLimitWindow[] {
  return [limits?.primary, limits?.secondary].filter((w): w is RateLimitWindow =>
    w?.used_percent != null && !isExpiredWindow(w, nowMs));
}

export function latestWindowObservedAt(
  limits: RateLimitSnapshot | null | undefined, observedAt: Date | null | undefined,
  nowMs: number = observedAt?.getTime() ?? Date.now()
): Date | undefined {
  const latest = Math.max(...liveWindows(limits, nowMs).map(w => windowObservedAtMs(w, observedAt) ?? -Infinity));
  return Number.isFinite(latest) ? new Date(latest) : undefined;
}

export function hasRateLimitSignal(limits: RateLimitSnapshot): boolean {
  // An explicit release belongs to the named pool just like a block.
  return statesRateLimitWindow(limits) ||
    Boolean(limits.rate_limit_reached_type) ||
    limits.spend_control_reached != null;
}

/** Bare credit records can name a separate pool (premium) from the windows (codex). */
export function differentQuotaPools(a: RateLimitSnapshot, b: RateLimitSnapshot): boolean {
  return a.limit_id != null && b.limit_id != null && a.limit_id !== b.limit_id &&
    hasRateLimitSignal(a) && hasRateLimitSignal(b);
}

/** A file's newest event can carry an older alert, an older window, or both.
 * Compare the dates of the underlying evidence, even when no slot was copied. */
function mergeReached(
  result: RateLimitSnapshot, previous: RateLimitSnapshot, incoming: RateLimitSnapshot,
  nowMs: number, previousMs?: number
): void {
  const fromPrevious = !incoming.rate_limit_reached_type || (!!previous.rate_limit_reached_type &&
    (previous.reachedObservedAtMs ?? previousMs ?? -Infinity) > (incoming.reachedObservedAtMs ?? nowMs));
  const source = fromPrevious ? previous : incoming;
  const type = source.rate_limit_reached_type;
  if (!type || !isNamedAlert(type) || (!fromPrevious && source.reachedObservedAtMs == null)) return;
  const original = namedWindow(source, type);
  const reachedAt = source.reachedObservedAtMs ?? (fromPrevious ? previousMs : nowMs);
  const update = namedWindow(fromPrevious ? incoming : previous, type, original);
  const updatedAt = windowObservedAtMs(update, fromPrevious ? nowMs : previousMs);
  const replaced = updatedAt != null &&
    (reachedAt == null || updatedAt > reachedAt || (fromPrevious && updatedAt === reachedAt));
  let target = namedWindow(result, type, original);
  const reset = original?.resets_at != null ? original : target ?? original;
  if (replaced || reachedExpired(type, reset, reachedAt, nowMs)) {
    delete result.rate_limit_reached_type;
    delete result.reachedObservedAtMs;
    return;
  }
  if (!target && original) {
    // An alert can have a reset without a reading, or a duration without
    // a reset. Keep the boundary, never an undated usage percentage.
    const spare = slots.find(key => !result[key]);
    if (spare) {
      target = { window_minutes: original.window_minutes, resets_at: original.resets_at };
      result[spare] = target;
    }
  }
  result.rate_limit_reached_type = target && (type === 'primary' || type === 'secondary')
    ? target === result.primary ? 'primary' : 'secondary'
    : type;
  if (reachedAt != null) result.reachedObservedAtMs = reachedAt;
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
  if (incoming.rate_limit_reached_type && incoming.reachedObservedAtMs == null &&
      namedWindow(incoming, incoming.rate_limit_reached_type)?.resets_at == null) {
    incoming = { ...incoming, reachedObservedAtMs: nowMs };
  }
  if (!previous || differentQuotaPools(previous, incoming)) return incoming;
  // Slots are presentation order. Weekly used to occupy primary on its own
  // and can move to secondary when a five-hour reading arrives.
  const result = { ...incoming };
  let copiedWindow = false;
  for (const key of slots) {
    const prior = previous[key];
    if (prior?.used_percent == null || !isLiveDatedWindow(prior, nowMs)) continue;
    const matching = slots.find(k => {
      const w = result[k];
      if (w?.used_percent == null) return false;
      if (w.window_minutes != null && prior.window_minutes != null) return w.window_minutes === prior.window_minutes;
      return w.resets_at === prior.resets_at || k === key;
    });
    const target = matching ?? (result[key]?.used_percent == null ? key :
      slots.find(k => result[k]?.used_percent == null));
    if (!target) continue;
    const current = result[target];
    const priorMs = windowObservedAtMs(prior, previousObservedAtMs);
    if (matching && current) {
      // A fresh reading, including a new reset for this duration, wins.
      // A window borrowed from another file may predate our local sample.
      const currentMs = windowObservedAtMs(current, nowMs);
      if (priorMs == null || currentMs == null || priorMs <= currentMs) continue;
    }
    result[target] = priorMs == null || prior.windowObservedAtMs === priorMs
      ? prior : { ...prior, windowObservedAtMs: priorMs };
    copiedWindow = true;
  }
  mergeReached(result, previous, incoming, nowMs, previousObservedAtMs);
  const previousControlAt = previous.spendControlObservedAtMs ?? previousObservedAtMs;
  const keepControl = previous.spend_control_reached != null && (incoming.spend_control_reached == null ||
    (previousControlAt != null && previousControlAt > (incoming.spendControlObservedAtMs ?? nowMs)));
  if (keepControl) {
    result.spend_control_reached = previous.spend_control_reached;
    if (previousControlAt != null) result.spendControlObservedAtMs = previousControlAt;
  }
  if (!copiedWindow && !keepControl && result.rate_limit_reached_type === incoming.rate_limit_reached_type &&
      result.reachedObservedAtMs === incoming.reachedObservedAtMs) return incoming;
  result.limit_id = hasRateLimitSignal(incoming)
    ? incoming.limit_id ?? previous.limit_id
    : previous.limit_id ?? incoming.limit_id;
  if (copiedWindow && !statesRateLimitWindow(incoming)) result.windowsRetained = true;
  return result;
}
