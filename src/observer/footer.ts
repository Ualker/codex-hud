import type { RolloutParseResult } from '../collectors/rollout.js';
import type { SessionFinder } from '../collectors/session-finder.js';
import { isRecord } from '../protocol/tool-call.js';
import { summarizeActivity, type Activity } from '../statusline/activity.js';
import type { AgentActivity } from '../types.js';
import { recentDiagnostic } from '../utils/diagnostics-contract.js';

type Binding = ReturnType<SessionFinder['getDiagnostics']>;

/** Only a real frame request counts as provider activity. A readiness
 * probe, panel visit or a request for the previous thread cannot renew it. */
export class FooterFeed {
  private last?: { thread: string; tui: number; birth: number; at: number; build: string | null };

  read(request: unknown, binding: Binding, data: RolloutParseResult | null,
    agents: AgentActivity | undefined, failed: boolean): Activity | null | undefined {
    if (!isRecord(request) || !binding.sessionId || !binding.tuiPid || !binding.tuiStartedAt ||
        request.thread !== binding.sessionId || request.tui !== binding.tuiPid || request.birth !== binding.tuiStartedAt ||
        binding.reliability !== 'verified' || binding.error || !recentDiagnostic(binding.lastCheckAt) ||
        !(request.build === null || (typeof request.build === 'string' && /^[a-f0-9]{64}$/.test(request.build)))) return;
    this.last = { thread: binding.sessionId, tui: binding.tuiPid, birth: binding.tuiStartedAt,
      at: Date.now(), build: request.build };
    // A verified thread before its first turn has no activity to report.
    // Keep null for an unfinished scan and reject failed reads for fallback.
    if (failed) return;
    if (data === null && binding.awaitingFirstTurn) return {};
    if (data?.session?.id !== binding.sessionId || data.hasMore || data.pendingBytes) return null;
    return summarizeActivity(data, agents);
  }

  report(binding: Binding) {
    const last = this.last;
    if (!last || last.thread !== binding.sessionId || last.tui !== binding.tuiPid || last.birth !== binding.tuiStartedAt) return;
    return { at: last.at, build: last.build };
  }
}
