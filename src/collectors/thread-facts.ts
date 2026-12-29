/** State-index and file evidence for a thread ID. No process or pane
 * ownership is inferred from a timestamp, a path or a database hit here. */
import * as fs from 'node:fs';
import { auxiliaryThread } from '../protocol/rollout-record.js';
import type { AuxiliaryThread } from '../types.js';
import { querySqlite, readSqliteRevision } from './sqlite.js';
import { databaseCandidates, stateColumns } from './state-databases.js';
import {
  customSessionsRoot, findRolloutBySessionId, peekRolloutMetadata,
  scopedRolloutPath,
} from './rollout-discovery.js';

// How long a "nothing known yet" verdict for a thread is trusted before
// re-querying. Kept short so a /new session is promoted quickly once its
// rollout file / state row lands; noteRolloutAppeared() bypasses it entirely.
const THREAD_FACTS_NEGATIVE_TTL_MS = 5 * 1000;
// A resumed thread can move to a new rollout without changing its id.
const THREAD_FACTS_TTL_MS = 30 * 1000;

export interface ThreadCandidate {
  threadId: string;
  lastTs: number;
}

export interface AnnotatedThread extends ThreadCandidate {
  rank: number;
  auxiliary?: AuxiliaryThread;
}

export function escapeSqlString(value: string): string {
  return value.replace(/'/g, "''");
}

// How established a candidate thread is. Internal Codex threads (memories,
// compaction, ...) never get a rollout file or a `threads` row, so they can
// never out-rank a real user session.
export const THREAD_RANK_LOG_ONLY = 0;
export const THREAD_RANK_ROLLOUT = 1;
const THREAD_RANK_CONFIRMED = 2;

interface ThreadFacts {
  stateVersion?: string;
  indexMissAt?: number;
  /** After seeing a real file this thread can no longer be a pristine prompt. */
  hadRollout?: boolean;
  rank: number;
  auxiliary?: AuxiliaryThread;
  rolloutPath: string | null;
  fetchedAt: number;
}

/** A rollout may exist before the index row or its child edge commits. */
function addRolloutEvidence(threadId: string, facts: ThreadFacts): void {
  // An excluded index row needs neither file discovery nor a header read.
  if (facts.auxiliary) return;
  if (facts.rolloutPath) {
    const metadata = peekRolloutMetadata(facts.rolloutPath);
    if (metadata?.sessionId === threadId && metadata.auxiliary) facts.auxiliary = metadata.auxiliary;
  } else {
    const rollout = findRolloutBySessionId(threadId, 2);
    if (rollout) {
      facts.rank = Math.max(facts.rank, THREAD_RANK_ROLLOUT);
      facts.auxiliary = rollout.auxiliary;
      facts.rolloutPath = rollout.path;
    }
  }
}

export function databaseRevisions(files: readonly string[], captured?: ReadonlyMap<string, string | null>): string | null {
  const versions: string[] = [];
  for (const file of files) {
    const version = captured ? captured.get(file) : readSqliteRevision(file)?.version;
    if (!version) return null;
    versions.push(file, version);
  }
  return JSON.stringify(versions);
}

export async function queryThreadFactsFromState(
  threadIds: string[],
  stateDbs: string[]
): Promise<{ facts: Map<string, ThreadFacts>; complete: boolean }> {
  const facts = new Map<string, ThreadFacts>();
  if (!threadIds.length || !stateDbs.length) return { facts, complete: true };
  const idList = threadIds.map((id) => `'${escapeSqlString(id)}'`).join(', ');
  const root = customSessionsRoot();
  let complete = true;
  for (const dbPath of stateDbs) {
    const columns = await stateColumns(dbPath);
    if (!columns) { complete = false; continue; }
    const statements: string[] = [];
    if (columns.has('thread.id') && (columns.has('thread.rollout_path') || columns.has('thread.thread_source'))) {
      const file = columns.has('thread.rollout_path') ? 'rollout_path' : "''";
      const source = columns.has('thread.thread_source') ? 'thread_source' : "''";
      statements.push(`SELECT 'thread' AS kind, id, ${file} AS path, ${source} AS source FROM threads WHERE id IN (${idList})`);
    }
    if (columns.has('edge.child_thread_id')) {
      statements.push(`SELECT 'edge' AS kind, child_thread_id FROM thread_spawn_edges WHERE child_thread_id IN (${idList})`);
    }
    if (!statements.length) continue;
    const output = await querySqlite(dbPath, statements, 'metadata');
    if (output === null) {
      complete = false;
      continue;
    }

    const now = Date.now();
    for (const line of output.split('\n')) {
      if (!line) {
        continue;
      }
      const [kind, threadId, rolloutPath, source] = line.split('\x1f');
      if (!threadId) {
        continue;
      }
      const existing: ThreadFacts = facts.get(threadId) ?? {
        rank: THREAD_RANK_CONFIRMED,
        rolloutPath: null,
        fetchedAt: now,
      };
      // A newer schema can be empty or only partially populated. Keep the
      // first in-scope path, but an auxiliary role in any schema rules out a root.
      existing.auxiliary ??= kind === 'edge' ? 'subagent' : auxiliaryThread(source);
      if (kind === 'thread' && !existing.rolloutPath) {
        const file = scopedRolloutPath(rolloutPath, root);
        if (!file && root && rolloutPath && !existing.auxiliary) continue;
        existing.rolloutPath = file;
      }
      facts.set(threadId, existing);
    }
  }
  return { facts, complete };
}

/** Each finder owns its cache. Keep the bound ID even when a burst
 * of unrelated process candidates fills the bounded history. */
export class ThreadFactsCache extends Map<string, ThreadFacts> {
  invalidateRollout(id: string): void {
    const facts = this.get(id);
    if (!facts?.hadRollout) {
      this.delete(id);
      return;
    }
    facts.stateVersion = undefined;
    facts.fetchedAt = -Infinity;
  }

  currentState(id: string, quietAt?: number): ThreadFacts | undefined {
    const facts = this.get(id);
    if (!facts?.stateVersion) return;
    // Recheck the first index change immediately. If it was another
    // pane's write, coalesce a burst using the normal negative TTL. A
    // turn, forced lookup or file event always bypasses this throttle.
    if (quietAt !== undefined && facts.indexMissAt !== undefined &&
      quietAt >= facts.indexMissAt && quietAt - facts.indexMissAt < THREAD_FACTS_NEGATIVE_TTL_MS) return;
    if (facts.stateVersion === databaseRevisions(databaseCandidates('state'))) return facts;
    // Re-read this ID on selection, keeping known exclusions on SQL failure.
    facts.fetchedAt = -Infinity;
  }

  // An unchanged SQLite revision proves the absence of a new index row,
  // never the absence of a file. Keep the short filesystem retry independent
  // of the process scan, even when the watcher misses the first add event.
  stillEmpty(id: string, now: number, active: boolean, quiet: boolean): boolean {
    const facts = this.currentState(id, quiet && !active ? now : undefined);
    if (!facts) return false;
    if (active || now < facts.fetchedAt || now - facts.fetchedAt > THREAD_FACTS_NEGATIVE_TTL_MS) {
      addRolloutEvidence(id, facts);
      facts.fetchedAt = now;
    }
    return !active && !facts.rolloutPath && !facts.auxiliary;
  }

  /**
   * Attach rank and role facts to candidates, refreshing the cache as needed.
   */
  async annotate(bound: string | null, candidates: ThreadCandidate[]): Promise<AnnotatedThread[]> {
    const now = Date.now();
    const needsFetch: string[] = [];
    let index: { databases: string[]; revision: string | null } | undefined;
    const state = () => {
      if (!index) {
        const databases = databaseCandidates('state');
        index = { databases, revision: databaseRevisions(databases) };
      }
      return index;
    };

    for (const candidate of candidates) {
      const cached = this.get(candidate.threadId);
      if (!cached) {
        needsFetch.push(candidate.threadId);
        continue;
      }
      // An A -> B -> A switch can return before A's TTL expires. The
      // current binding's revision check only covered B. Validate A's
      // own path and child status before it can replace the selection.
      if (candidate.threadId !== bound && state().revision !== cached.stateVersion) {
        needsFetch.push(candidate.threadId);
        continue;
      }
      const isFinal = cached.rolloutPath || cached.auxiliary;
      if (now - cached.fetchedAt > (isFinal ? THREAD_FACTS_TTL_MS : THREAD_FACTS_NEGATIVE_TTL_MS)) {
        // The facts TTL and the worker retirement delay are both 30 s.
        // A periodic lookup of an unchanged row would recreate the worker
        // every cycle, even before the ten-minute deep-idle threshold.
        if (cached.rank === THREAD_RANK_CONFIRMED && cached.stateVersion && cached.rolloutPath &&
          fs.existsSync(cached.rolloutPath) && state().revision === cached.stateVersion) continue;
        needsFetch.push(candidate.threadId);
      }
    }

    if (needsFetch.length > 0) {
      const { databases: stateDbs, revision } = state();
      const { facts: fetched, complete } = await queryThreadFactsFromState(needsFetch, stateDbs);
      const stateVersion = complete && revision && revision === databaseRevisions(stateDbs) ? revision : undefined;
      for (const threadId of needsFetch) {
        // Preserve known facts on transient SQL failure. A new thread can
        // still have a typed child source before its state or edge is visible.
        const prior = this.get(threadId);
        if (!complete && prior && (!fetched.has(threadId) || prior.auxiliary)) {
          prior.stateVersion = undefined;
          continue;
        }
        const facts = fetched.get(threadId) ?? {
          rank: THREAD_RANK_LOG_ONLY, rolloutPath: null, fetchedAt: now,
        };
        // A lookup for a different thread cannot renew this binding's proof.
        facts.stateVersion = stateVersion;
        facts.hadRollout = prior?.hadRollout;
        addRolloutEvidence(threadId, facts);
        if (!facts.rolloutPath && !facts.auxiliary && prior?.stateVersion && stateVersion && prior.stateVersion !== stateVersion) {
          facts.indexMissAt = now;
        }
        this.set(threadId, facts);
      }
    }

    // A long-lived pane can resume many different threads. Retain the
    // current candidates and binding, then discard old facts in FIFO order.
    if (this.size > 128) {
      const active = new Set(candidates.map(candidate => candidate.threadId));
      for (const id of this.keys()) {
        if (!active.has(id) && id !== bound) this.delete(id);
        if (this.size <= 128) break;
      }
    }
    return candidates.map((candidate) => {
      const facts = this.get(candidate.threadId);
      return {
        threadId: candidate.threadId,
        lastTs: candidate.lastTs,
        rank: facts?.rank ?? THREAD_RANK_LOG_ONLY,
        auxiliary: facts?.auxiliary,
      };
    });
  }
}
