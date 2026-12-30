import {
  AgentActivityCollector, AGENT_INACTIVITY_TIMEOUT_ENV, parseAgentInactivityTimeoutMs,
} from '../collectors/agent-activity.js';
import { RolloutIdentityError, RolloutParser, type RolloutParseResult } from '../collectors/rollout.js';
import type { AgentActivity } from '../types.js';
import { sanitizeDisplayText } from '../utils/display-text.js';
import { getSessionsDir } from '../utils/codex-path.js';
import { findDisplayedRollout } from '../collectors/session-finder.js';
import { scopedRolloutPath, type SessionFile } from '../collectors/rollout-discovery.js';
import { databaseCandidates } from '../collectors/state-databases.js';
import { databaseRevisions } from '../collectors/thread-facts.js';
import { createParseQueue } from '../utils/parse-queue.js';
import { isWorkingPhase } from '../utils/detector-phases.js';
import { validThreadId } from './snapshot.js';

export interface Activity {
  agents?: string[];
  mcps?: number;
  skills?: number;
  plan?: { done: number; total: number };
  ttftMs?: number;
  startedAt?: number;
  permission?: string;
}

export function permissionDisplayName(sandboxMode?: string): string | undefined {
  if (!sandboxMode) return undefined;
  switch (sandboxMode) {
    case 'danger-full-access':
    case 'disabled':
      return 'Full Access';
    case 'read-only':
      return 'Read Only';
    case 'workspace-write':
      return 'Workspace';
    default:
      return sanitizeDisplayText(sandboxMode, 64) || undefined;
  }
}

// The provider and observer use the same projection. Never send a prompt,
// plan text, a command or a file path over the panel control connection.
export function summarizeActivity(data: RolloutParseResult, active?: AgentActivity, fallbackSandboxMode?: string): Activity {
  const labels = active?.tree?.filter(node => node.status === 'running' || node.status === 'starting')
    .map(node => sanitizeDisplayText(node.label, 96) || 'agent');
  const result: Activity = {};
  if (labels?.length) result.agents = labels;
  if (data.observed?.ttftMs != null) result.ttftMs = data.observed.ttftMs;
  const permission = permissionDisplayName(data.session?.sandboxMode ?? fallbackSandboxMode);
  if (permission) result.permission = permission;
  const turn = data.turnActivity;
  if (turn?.turnStartedAtMs !== undefined && (isWorkingPhase(turn.phase) || turn.phase === 'awaiting-approval')) {
    result.startedAt = turn.turnStartedAtMs;
    const plan = data.planProgress;
    if (data.observed?.hasPlan && plan && plan.totalSteps > 0) {
      result.plan = { done: plan.completedSteps, total: plan.totalSteps };
    }
    if (data.observed?.mcps) result.mcps = data.observed.mcps;
    if (data.observed?.skills) result.skills = data.observed.skills;
  }
  return result;
}

/** One cursor per view. Late reads can only advance this thread's parser. */
export function createActivityReader(threadId: string, signal?: AbortSignal): () => Promise<Activity> {
  if (!validThreadId(threadId)) return async () => ({});
  const parser = new RolloutParser(1, true);
  const agents = new AgentActivityCollector({
    inactivityTimeoutMs: parseAgentInactivityTimeoutMs(process.env[AGENT_INACTIVITY_TIMEOUT_ENV]),
    idleCheckIntervalMs: 5000,
  });
  let file: SessionFile | null = null;
  let stateVersion: string | null = null;
  let locatedAt = 0;

  return createParseQueue(async (): Promise<Activity> => {
    signal?.throwIfAborted();
    // A continuation can leave the original file intact. Check committed
    // index revisions, including WAL writes, and periodically retry the
    // directory fallback for installs without an authoritative index row.
    const now = Date.now();
    const version = databaseRevisions(databaseCandidates('state'));
    if (!file || !version || version !== stateVersion || now < locatedAt || now - locatedAt >= 30_000 ||
      scopedRolloutPath(file.path, getSessionsDir()) !== file.path) {
      file = await findDisplayedRollout(threadId);
      signal?.throwIfAborted();
      stateVersion = version;
      locatedAt = now;
      parser.setRolloutPath(file?.path ?? null, file?.sessionId);
      agents.setRootSession(file);
      if (!file) return {};
    }
    try {
      let data = await parser.parse();
      while (data?.hasMore) {
        const offset = parser.getDiagnostics().offset;
        await new Promise<void>(resolve => setImmediate(resolve));
        signal?.throwIfAborted();
        data = await parser.parse();
        if (parser.getDiagnostics().offset <= offset) return {};
      }
      if (data?.session?.id !== threadId) return {};
      signal?.throwIfAborted();
      return summarizeActivity(data, await agents.collect());
    } catch (error) {
      if (!(error instanceof RolloutIdentityError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      // A rotated or removed file must be resolved and validated afresh.
      file = null;
      parser.setRolloutPath(null);
      agents.setRootSession(null);
      return {};
    }
  });
}
