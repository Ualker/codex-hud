import type { RolloutParseResult } from '../collectors/rollout.js';
import type { SessionFinder } from '../collectors/session-finder.js';
import { recentDiagnostic } from '../utils/diagnostics-contract.js';

type Binding = ReturnType<SessionFinder['getDiagnostics']>;
const phases = ['awaiting', 'scanning', 'appending', 'catching-up', 'ready', 'failed'] as const;
export type HistoryPhase = typeof phases[number];

export function isHistoryPhase(value: unknown): value is HistoryPhase {
  return phases.some(phase => phase === value);
}

export function verifiedSelection(binding: Binding) {
  return (!!binding.sessionId || binding.awaitingSessionId) && binding.reliability === 'verified' && !binding.error &&
    !binding.waitingReason && recentDiagnostic(binding.lastCheckAt);
}

export function verifiedThread(binding: Binding) {
  return !!binding.sessionId && verifiedSelection(binding);
}

// A verified thread can still be waiting for a file, a complete line, or
// its first user turn. None of those cases imply that its IPC is broken.
export function sessionPhase(binding: Binding, data: RolloutParseResult | null,
  failed: boolean, switching = false): HistoryPhase | 'binding' {
  if (switching || !verifiedThread(binding)) return 'binding';
  if (failed) return 'failed';
  if (!data && binding.awaitingFirstTurn) return 'awaiting';
  if (data?.session?.id !== binding.sessionId) return 'scanning';
  if (data.hasMore) return 'catching-up';
  return data.pendingBytes ? 'appending' : 'ready';
}
