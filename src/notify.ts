/**
 * Outbound notifications for states that need a human.
 *
 * The HUD can only be looked at; when the user is in another tmux window it
 * has no way to say "this session is waiting on you". The states worth
 * interrupting someone for are the ones the detectors already confirm — an
 * approval prompt, a stream-error-killed turn, a quota hit, a turn Codex
 * itself ended on an error — plus a long turn finishing, which is what the
 * user walked away from in the first place.
 *
 * Delivery is a user command (`CODEX_HUD_NOTIFY_CMD`), run through `sh -c`
 * with the event JSON on stdin and in `CODEX_HUD_EVENT_JSON`; the event name
 * alone rides in `CODEX_HUD_EVENT`. The HUD ships no notifier of its own —
 * osascript, tmux display-message, or a fleet bridge are one-liners away and
 * the right one is the user's call. Unset, this module costs nothing.
 *
 * Only transitions fire. The first observation after start or rebind seeds
 * the baseline silently: a HUD launched in front of a session already waiting
 * for approval would otherwise notify about the screen the user is looking
 * at. A per-event cooldown keeps a flapping detector from paging repeatedly.
 */

import { runShellCommand } from './notify-command.js';
export { runShellCommand, stopNotifications } from './notify-command.js';

import { logHudError } from './utils/hud-log.js';
import { sanitizeTurnError } from './utils/privacy.js';
import { alertWindow, rateLimitAlertKind } from './collectors/rate-limit-windows.js';
import { claimQuotaNotification, quotaClaimScopes } from './utils/quota-notification.js';
import type { HudData, RateLimitSnapshot } from './types.js';

export type HudNotifyEvent =
  | 'approval-needed'
  | 'turn-interrupted'
  | 'limit-reached'
  | 'turn-completed'
  | 'turn-failed';

export interface NotifyContext {
  sessionId?: string;
  turnId?: string;
  /** Turn start timestamp (ms), used to distinguish turns when turnId is absent. */
  turnStartedAtMs?: number;
  /** Turn completion timestamp (ms), used to distinguish turns when turnId is absent. */
  turnCompletedAtMs?: number;
  approvalId?: string;
  /** Account/data scope and quota window, independent of the active turn. */
  quotaScope?: string;
  tmuxSession?: string;
  cwd: string;
  /** Wall time of the finished turn; rides in the turn-completed and turn-failed payloads. */
  lastTurnDurationMs?: number;
  /** Codex's verdict on a failed turn; rides in the turn-failed payload. */
  lastTurnError?: { code?: string; message?: string };
}

/** Undefined means this collector has no observation yet. */
export type NotifyStates = Record<HudNotifyEvent, boolean | undefined>;

const EVENT_NAMES: readonly HudNotifyEvent[] = [
  'approval-needed',
  'turn-interrupted',
  'limit-reached',
  'turn-completed',
  'turn-failed',
];

/**
 * Shortest finished turn worth announcing. Every other notifier in this
 * user's grid (the cmux bridge, the fleet monitor) pages on completion, and a
 * conversational back-and-forth would page on every reply without a floor;
 * three minutes is the same threshold the cmux bridge settled on for the same
 * problem. Short turns end with the user already watching.
 */
export const MIN_COMPLETED_TURN_MS = 180_000;

/**
 * Whether the session is in the turn-completed state. The phase is the
 * overlay-adjusted one on purpose: with Codex gone it reads `exited`, so
 * quitting right after a turn never pages about a completion nobody awaits.
 * Kept beside the threshold so the pane wiring and the tests share one
 * predicate.
 */
export function isCompletedTurnNotifiable(
  phase: string | undefined,
  lastTurnDurationMs: number | undefined
): boolean {
  return (
    phase === 'idle' &&
    lastTurnDurationMs !== undefined &&
    Number.isFinite(lastTurnDurationMs) &&
    lastTurnDurationMs >= MIN_COMPLETED_TURN_MS
  );
}

/** A state that clears and trips again within this window fires once. */
const REFIRE_COOLDOWN_MS = 5 * 60_000;

/** Bound the cooldown table even for a producer generating a new ID on every tick. */
const MAX_COOLDOWN_SCOPES = 1024;

export function rateLimitNotificationScope(account: string, limits?: RateLimitSnapshot, observedAtMs?: number): string {
  const window = alertWindow(limits);
  const reason = limits?.spend_control_reached ? 'spend-control' : limits?.rate_limit_reached_type ?? 'quota';
  const scope = window ? window.window_minutes ?? (window === limits?.primary ? 'primary' : 'secondary') : reason;
  // A new day's reading can re-arm a windowless alert. Repainting yesterday's
  // snapshot after midnight must not send another notification.
  const readingDay = observedAtMs === undefined ? 'undated' : `day-${Math.floor(observedAtMs / 86_400_000)}`;
  const resetAnchor = window?.resets_at !== undefined && Number.isFinite(window.resets_at)
    ? Math.round(window.resets_at)
    : readingDay;
  return JSON.stringify([account, limits?.limit_id, scope, resetAnchor]);
}

function eventScope(event: HudNotifyEvent, context: NotifyContext): string {
  if (event === 'limit-reached') return context.quotaScope ?? 'account';
  let turnToken: string | undefined = context.turnId;
  if (turnToken === undefined && (event === 'turn-completed' || event === 'turn-failed' || event === 'turn-interrupted')) {
    if (context.turnCompletedAtMs !== undefined || context.turnStartedAtMs !== undefined) {
      turnToken = JSON.stringify([context.turnStartedAtMs, context.turnCompletedAtMs]);
    } else if (context.lastTurnDurationMs !== undefined && Number.isFinite(context.lastTurnDurationMs)) {
      turnToken = `dur:${Math.round(context.lastTurnDurationMs)}`;
    }
  }
  return JSON.stringify([context.sessionId, turnToken,
    event === 'approval-needed' ? context.approvalId : undefined]);
}

export class HudNotifier {
  private readonly command: string | undefined;
  private readonly run: (command: string, payload: string) => Promise<void>;
  private lastState: Partial<NotifyStates> = {};
  private lastScopes: Partial<Record<HudNotifyEvent, string>> = {};
  private readonly firedAt = new Map<string, number>();

  constructor(options?: {
    command?: string;
    runCommand?: (command: string, payload: string) => Promise<void>;
  }) {
    this.command = options?.command ?? process.env.CODEX_HUD_NOTIFY_CMD;
    this.run = options?.runCommand ?? runShellCommand;
  }

  /**
   * Rebinding changes which session the states describe; the next observation
   * seeds the new baseline instead of reading the switch as transitions.
   */
  reset(): void {
    this.firedAt.clear();
    this.lastScopes = {};
    this.lastState = {};
  }

  /** Observe complete frames only. A partial scan must never re-announce
   * the preceding thread's completion or an old alert from the backlog. */
  observeFrame(data: HudData, source: Pick<NotifyContext, 'sessionId' | 'approvalId' | 'tmuxSession' | 'cwd'> & {
    namespace: string; quotaReady: boolean;
  }) {
    if (!this.command || data.pendingBytes) return;
    const turn = data.turnActivity;
    const now = Date.now();
    this.observe({
      'approval-needed': turn?.phase === 'awaiting-approval',
      'turn-interrupted': turn?.phase === 'interrupted',
      'limit-reached': source.quotaReady ? rateLimitAlertKind(data.rateLimits, now) !== null : undefined,
      'turn-completed': isCompletedTurnNotifiable(turn?.phase, turn?.lastTurnDurationMs),
      'turn-failed': turn?.phase === 'failed',
    }, {
      sessionId: source.sessionId, turnId: turn?.turnId, turnStartedAtMs: turn?.turnStartedAtMs,
      turnCompletedAtMs: turn?.phase === 'idle' ? turn.since.getTime() : undefined,
      approvalId: source.approvalId, tmuxSession: source.tmuxSession, cwd: source.cwd,
      quotaScope: rateLimitNotificationScope(source.namespace, data.rateLimits, data.rateLimitsObservedAt?.getTime()),
      lastTurnDurationMs: turn?.lastTurnDurationMs, lastTurnError: turn?.lastTurnError,
    }, now);
  }

  /**
   * Record the current states and fire the user command for each rising edge
   * past its cooldown. Returns the events fired (for tests); never throws.
   */
  observe(
    states: NotifyStates,
    context: NotifyContext,
    nowMs: number = Date.now()
  ): HudNotifyEvent[] {
    const fired: HudNotifyEvent[] = [];
    try {
      for (const event of EVENT_NAMES) {
        // Quota can settle later than the turn. Its first read establishes
        // only its own baseline and never delays an approval or completion.
        const active = states[event];
        if (active === undefined) continue;
        const previous = this.lastState[event];
        this.lastState[event] = active;
        const scope = eventScope(event, context);
        const prior = this.lastScopes[event];
        const quota = event === 'limit-reached' && context.quotaScope;
        if (!this.command || previous === undefined || !active || (previous && scope === prior)) {
          this.lastScopes[event] = scope;
          continue;
        }
        const scopes = quota ? quotaClaimScopes(scope) : [scope];
        // Retain the original anchor so a silent startup baseline also
        // tolerates reset jitter, without drifting along with every sample.
        if (previous && quota && prior && quotaClaimScopes(prior).some(key => scopes.includes(key))) continue;
        this.lastScopes[event] = scope;
        for (const [key, at] of this.firedAt) {
          if (nowMs < at || nowMs - at >= REFIRE_COOLDOWN_MS) this.firedAt.delete(key);
        }
        const keys = scopes.map(key => `${event}/${key}`);
        if (keys.some(key => this.firedAt.has(key))) continue;
        for (const key of keys) this.firedAt.set(key, nowMs);
        while (this.firedAt.size > MAX_COOLDOWN_SCOPES) {
          const first = this.firedAt.keys().next();
          if (!first.done) this.firedAt.delete(first.value);
        }
        if (quota && !claimQuotaNotification(scopes, this.command, nowMs)) continue;
        fired.push(event);
        const payload = JSON.stringify({
          event,
          ...(context.sessionId ? { sessionId: context.sessionId } : {}),
          ...(context.tmuxSession ? { tmuxSession: context.tmuxSession } : {}),
          cwd: context.cwd,
          at: new Date(nowMs).toISOString(),
          ...((event === 'turn-completed' || event === 'turn-failed') &&
          context.lastTurnDurationMs !== undefined &&
          Number.isFinite(context.lastTurnDurationMs)
            ? { turnDurationMs: Math.round(context.lastTurnDurationMs) }
            : {}),
          ...(event === 'turn-failed' && context.lastTurnError
            ? { error: sanitizeTurnError(context.lastTurnError.code, context.lastTurnError.message) }
            : {}),
        });
        void this.run(this.command, payload).catch((error) => {
          logHudError('notify', error);
        });
      }
    } catch (error) {
      // Notification is a side channel; it must never take the HUD down.
      logHudError('notify', error);
    }
    return fired;
  }
}
