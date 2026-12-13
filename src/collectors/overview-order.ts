/**
 * Ranking policy for the session overview.
 *
 * Kept as a pure function for the same reason the cadence policy is: it
 * encodes a product decision about what deserves the top of a seven-row pane,
 * and that decision should be provable without standing up a HUD.
 */

import type { SessionOverviewItem } from '../types.js';

export function phaseRank(session: SessionOverviewItem): number {
  if (session.turnActivity?.phase === 'awaiting-approval') return -2;
  if (!session.freshPrompt && (session.pendingQuestionCount ?? 0) > 0) return -1;
  switch (session.turnActivity?.phase) {
    case 'running-tool':
    case 'thinking':
      return 0;
    case 'responding':
      return 1;
    // Both are dead turns that need a human restart; they outrank idle but
    // must not displace live work.
    case 'aborted':
    case 'failed':
    case 'interrupted':
      return 2;
    case 'idle':
      return 3;
    // The pane is back at a shell; the session is done until someone
    // restarts it. Below idle: an idle session is still reachable work.
    case 'exited':
      return 4;
    default:
      return 3;
  }
}

/**
 * Sessions waiting for input first, then working sessions, then recency.
 *
 * Context fullness used to outrank recency, which pushed the session you left
 * a minute ago below an older one that had merely spent more of its window —
 * and on a seven-row pane that means below the fold. "Which of my sessions did
 * I just leave" is the question the dashboard answers; "which is nearest its
 * limit" is the tiebreak, and the context column states it either way.
 */
export function compareOverviewSessions(
  left: SessionOverviewItem,
  right: SessionOverviewItem
): number {
  const phaseDelta = phaseRank(left) - phaseRank(right);
  if (phaseDelta !== 0) {
    return phaseDelta;
  }
  const activityDelta =
    (right.lastActivityAt?.getTime() ?? 0) -
    (left.lastActivityAt?.getTime() ?? 0);
  if (activityDelta !== 0) {
    return activityDelta;
  }
  return (
    (right.contextUsage?.percent ?? 0) - (left.contextUsage?.percent ?? 0)
  );
}
