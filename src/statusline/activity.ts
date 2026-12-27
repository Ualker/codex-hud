import {
  AgentActivityCollector, AGENT_INACTIVITY_TIMEOUT_ENV, parseAgentInactivityTimeoutMs,
} from '../collectors/agent-activity.js';
import { RolloutIdentityError, RolloutParser } from '../collectors/rollout.js';
import { findDisplayedRollout, getSessionsDir, type SessionFile } from '../collectors/session-finder.js';
import { scopedRolloutPath } from '../collectors/rollout-discovery.js';
import { createParseQueue } from '../utils/parse-queue.js';
import { isWorkingPhase } from '../ui/state.js';
import { validThreadId } from './snapshot.js';

export interface Activity {
  agents?: string[];
  mcps?: number;
  skills?: number;
  plan?: { done: number; total: number };
  ttftMs?: number;
  startedAt?: number;
}

/** Keep one cursor per displayed thread. A late read from a previous thread
 * can finish, but can never advance the next thread's cursor or agent tree. */
export class ActivityTracker {
  private current?: { id: string; read: () => Promise<Activity> };

  async read(threadId: string): Promise<Activity> {
    if (!validThreadId(threadId)) {
      this.current = undefined;
      return {};
    }
    if (this.current?.id !== threadId) this.current = { id: threadId, read: readerFor(threadId) };
    return this.current.read();
  }
}

function readerFor(threadId: string): () => Promise<Activity> {
  const parser = new RolloutParser(1, true);
  const agents = new AgentActivityCollector({
    inactivityTimeoutMs: parseAgentInactivityTimeoutMs(process.env[AGENT_INACTIVITY_TIMEOUT_ENV]),
    idleCheckIntervalMs: 5000,
  });
  let file: SessionFile | null = null;

  return createParseQueue(async (): Promise<Activity> => {
    if (!file || scopedRolloutPath(file.path, getSessionsDir()) !== file.path) {
      file = await findDisplayedRollout(threadId);
      if (!file) return {};
      parser.setRolloutPath(file.path, threadId);
      agents.setRootSession(file);
    }
    try {
      let data = await parser.parse();
      while (data?.hasMore) {
        const offset = parser.getDiagnostics().offset;
        await new Promise<void>(resolve => setImmediate(resolve));
        data = await parser.parse();
        if (parser.getDiagnostics().offset <= offset) return {};
      }
      if (data?.session?.id !== threadId) return {};
      const active = await agents.collect();
      const labels = active.tree?.filter(node => node.status === 'running' || node.status === 'starting')
        .map(node => node.label);
      const result: Activity = {};
      if (labels?.length) result.agents = labels;
      if (data.observed?.ttftMs != null) result.ttftMs = data.observed.ttftMs;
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
