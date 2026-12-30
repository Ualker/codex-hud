import type { RolloutParseResult } from '../collectors/rollout.js';
import type { SessionFinder } from '../collectors/session-finder.js';
import { isRecord } from '../protocol/tool-call.js';
import { permissionDisplayName, summarizeActivity, type Activity } from '../statusline/activity.js';
import { sessionPhase, verifiedThread } from './session-state.js';
import { recentDiagnostic } from '../utils/diagnostics-contract.js';
import { nativeQuota, type FooterRequest } from '../statusline/telemetry.js';
import { liveWindows, rateLimitAlertKind } from '../collectors/rate-limit-windows.js';
import type { AgentActivity, HudData, RateLimitSnapshot } from '../types.js';

type Binding = ReturnType<SessionFinder['getDiagnostics']>;

/** Only a real frame request counts as provider activity. A readiness
 * probe, panel visit or a request for the previous thread cannot renew it. */
export class FooterFeed {
  private last?: { thread: string; tui: number; birth: number; request: FooterRequest };

  reset() {
    this.last = undefined;
  }

  read(request: unknown, binding: Binding, data: RolloutParseResult | null,
    agents: AgentActivity | undefined, failed: boolean, fallbackSandboxMode?: string): Activity | 'failed' | null | undefined {
    if (!isRecord(request) || !binding.sessionId || !binding.tuiPid || !binding.tuiStartedAt ||
        request.thread !== binding.sessionId || request.tui !== binding.tuiPid || request.birth !== binding.tuiStartedAt ||
        !(request.build === null || (typeof request.build === 'string' && /^[a-f0-9]{64}$/.test(request.build)))) return;
    const phase = sessionPhase(binding, data, failed);
    if (phase === 'binding') return;
    const at = Date.now();
    const previous = this.report(binding);
    const recent = previous && recentDiagnostic(previous.at, at) ? previous : undefined;
    const unchanged = recent?.phase === phase;
    const since = unchanged ? recent.since : at;
    const changes = unchanged ? recent.changes : [...(recent?.changes ?? []).slice(-3), { phase, at }];
    this.last = { thread: binding.sessionId, tui: binding.tuiPid, birth: binding.tuiStartedAt,
      request: { at, build: request.build, phase, since, changes, quota: nativeQuota(request.quota, at) } };
    // A verified thread before its first turn has no activity to report, but
    // can still supply its observed CLI permission when Codex omits it.
    // An authenticated history error is distinct from an unavailable IPC
    // endpoint. The observer already retries its own collection.
    if (phase === 'failed') return 'failed';
    if (phase === 'awaiting') {
      const permission = permissionDisplayName(fallbackSandboxMode);
      return permission ? { permission } : {};
    }
    return phase === 'ready' && data ? summarizeActivity(data, agents, fallbackSandboxMode) : null;
  }

  report(binding: Binding) {
    const last = this.last;
    if (!verifiedThread(binding) || !last || last.thread !== binding.sessionId || last.tui !== binding.tuiPid || last.birth !== binding.tuiStartedAt) return;
    return last.request;
  }
}

// The panel can fill a missing quota from this exact TUI. Never combine
// pools, overwrite an alert, extrapolate trends or emit notifications from
// a rounded native display value. Log collection remains independent.
export function panelQuota(data: HudData, request: FooterRequest | undefined, now = Date.now()): HudData {
  const limits = data.rateLimits;
  if (!request || request.quota?.pool !== 'codex' || !recentDiagnostic(request.at, now) ||
      liveWindows(limits, now).length || rateLimitAlertKind(limits, now) ||
      (limits?.limit_id && limits.limit_id !== 'codex')) return data;
  const native: RateLimitSnapshot = { limit_id: 'codex' };
  for (const { name, resetAt, left } of request.quota.windows) {
    if (resetAt !== undefined && resetAt <= now) continue;
    native[name === '5h' ? 'primary' : 'secondary'] = { window_minutes: name === '5h' ? 300 : 10080,
      used_percent: 100 - left, resets_at: resetAt ? resetAt / 1000 : undefined };
  }
  if (!native.primary && !native.secondary) return data;
  return { ...data, rateLimits: native, rateLimitsSource: 'native footer',
    rateLimitsObservedAt: new Date(request.at), quotaProjections: undefined };
}
