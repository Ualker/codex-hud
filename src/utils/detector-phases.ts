import type { PeerSummary, TurnActivity, TurnPhase } from '../types.js';
import { isLivenessProbeCandidate } from '../collectors/codex-liveness.js';

export function isWorkingPhase(phase?: TurnPhase): boolean {
  return phase === 'thinking' || phase === 'running-tool' || phase === 'responding';
}

/** Use the same issue categories for the live signal and overview filter. */
export function attentionKind(
  phase: TurnPhase | undefined, questions = 0, unavailable = false
): keyof PeerSummary | undefined {
  if (phase === 'awaiting-approval') return 'approvals';
  if (questions > 0) return 'questions';
  if (unavailable || phase === 'failed' || phase === 'interrupted' || phase === 'aborted') return 'issues';
}

/** Fresh rollout activity outranks a cached exit; a confirmed exit outranks
 * stale approval and interruption flags, including crashes mid-turn. */
export function withDetectorPhases(
  activity: TurnActivity | null | undefined,
  approvalNeeded: boolean,
  likelyInterrupted: boolean = false,
  codexExited: boolean = false,
  lastEventAt?: Date,
  nowMs: number = Date.now()
): TurnActivity | undefined {
  if (!activity) return undefined;
  if (codexExited && isLivenessProbeCandidate({ turnActivity: activity, lastEventAt }, nowMs)) {
    return { ...activity, phase: 'exited' };
  }
  if (approvalNeeded && activity.phase === 'running-tool') {
    return { ...activity, phase: 'awaiting-approval' };
  }
  if (likelyInterrupted && (activity.phase === 'thinking' || activity.phase === 'responding')) {
    return { ...activity, phase: 'interrupted' };
  }
  return activity;
}
