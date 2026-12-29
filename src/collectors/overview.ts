import * as fs from 'fs';
import * as path from 'path';
import type { SessionOverview, SessionOverviewItem } from '../types.js';
import { buildContextUsage } from '../context-usage.js';
import { getCodexDataNamespace } from '../utils/codex-path.js';
import { writeSharedSnapshot } from '../utils/shared-snapshot.js';
import { withDetectorPhases } from '../utils/detector-phases.js';
import { sessionBranch, sessionTitle } from '../utils/privacy.js';
import { fleetQuestionRevisions } from './fleet-question-closures.js';
import { OverviewRollouts, type OverviewFile } from './overview-rollouts.js';
import { overviewKey, overviewRevision, readOverview, type SharedOverview } from './overview-snapshot.js';
import { customSessionsRoot, isSubagentSessionSource, parseRolloutFilename, peekRolloutMetadata,
  scopedRolloutPath } from './rollout-discovery.js';
import { hudBindingRowId, listOpenHudBindings, type OpenHudBinding } from './open-huds.js';
import { compareOverviewSessions } from './overview-order.js';
import { RolloutParser } from './rollout.js';

const PARSER_LIMIT = 20;
const PARSES_PER_REFRESH = 8;
const WORK_BUDGET_MS = 100;

interface FileCheck {
  at: number;
  revision?: string;
  complete: boolean;
  /** A committed backlog must be drained even after an idle cache release. */
  hasMore?: boolean;
  questionRevision?: symbol;
}

function boundRollout(file: string, id: string): OverviewFile | undefined {
  const metadata = peekRolloutMetadata(file);
  if (metadata?.sessionId && metadata.sessionId !== id) return;
  // Keep malformed but readable files in the queue so their failures remain visible.
  let version = metadata?.version;
  if (!version) {
    try { version = fs.statSync(file); } catch { return; }
  }
  const modifiedAt = new Date(version.mtimeMs);
  return { path: file, sessionId: id, source: metadata?.source, size: version.size, modifiedAt, version,
    timestamp: parseRolloutFilename(path.basename(file))?.timestamp ?? modifiedAt };
}

function panePriority(binding: OpenHudBinding): number {
  if (binding.codexExited) return 4;
  if (binding.freshPrompt) return 3;
  return binding.approvalNeeded ? 0 : binding.likelyInterrupted ? 1 : 2;
}

/** Shared rows keep the prompt and every address. The viewing HUD chooses its own label and destination. */
function forCurrentHud(snapshot: SessionOverview): SessionOverview {
  const current = process.env.CODEX_HUD_TMUX_SESSION;
  return { ...snapshot, sessions: snapshot.sessions.map(row => {
    const own = row.targets?.find(pane => pane.tmuxSession === current);
    const target = own && !own.codexExited ? own : row.targets?.find(pane => !pane.codexExited) ?? own ?? row.targets?.[0];
    // The label belongs to the selected pane. Keep the original (privacy
    // filtered) title searchable even when the label wins on screen.
    return target ? { ...row, ...target, title: sessionTitle(row.title) } : row;
  }) };
}

function paneTargets(bindings: OpenHudBinding[] | undefined): SessionOverviewItem['targets'] {
  return bindings?.map(({ tmuxSession, tmuxPane, label, codexExited }) =>
    ({ tmuxSession, tmuxPane, label, ...(codexExited ? { codexExited: true } : {}) }));
}

function applyPaneState(row: SessionOverviewItem, bindings: OpenHudBinding[] | undefined, now: number): SessionOverviewItem {
  const activity = row.turnActivity && row.rolloutPhase && row.turnActivity.phase !== row.rolloutPhase
    ? { ...row.turnActivity, phase: row.rolloutPhase } : row.turnActivity;
  const watching = bindings?.filter(pane => !pane.codexExited && !pane.freshPrompt);
  const exited = !!bindings?.length && bindings.every(pane => pane.codexExited);
  const activeAgentCount = exited
    ? 0
    : Math.max(0, ...(watching ?? []).map(pane => pane.activeAgentCount ?? 0));
  return {
    ...row, targets: paneTargets(bindings),
    turnActivity: withDetectorPhases(activity, watching?.some(pane => pane.approvalNeeded) === true,
      watching?.some(pane => pane.likelyInterrupted) === true, exited, row.lastActivityAt, now),
    pendingQuestionCount: exited ? 0 : row.rolloutPendingQuestionCount,
    ...(activeAgentCount > 0 ? { activeAgentCount } : { activeAgentCount: undefined }),
  };
}

/** Small row snapshots outlive parsers; work and memory stay bounded even with 100 open HUDs. */
export class OverviewCollector {
  private readonly discovery = new OverviewRollouts();
  private scope?: string;
  private parsers = new Map<string, RolloutParser>();
  private fileChecks = new Map<string, FileCheck>();
  // Null means we need a new inventory, e.g. a binding changed without a file event.
  private changedFiles: Set<string> | null = new Set();
  private bindingGeneration = 0;
  private inFlight: Promise<SessionOverview> | null = null;
  private previous: SessionOverview = { sessions: [], updatedAt: new Date(0) };
  private lastParseCount = 0;

  constructor(private options: { shared?: boolean; now?: () => number } = {}) {}

  noteRolloutChanged(file?: string): void {
    // Ignore non-rollout files (e.g. shell snapshots) so they never poison
    // shared overview snapshot adoption.
    if (file && !file.endsWith('.jsonl')) return;
    if (file) this.discovery.noteFileChange(file, (this.options.now ?? Date.now)());
    if (!file || (this.changedFiles && this.changedFiles.size >= 256)) this.changedFiles = null;
    else this.changedFiles?.add(file);
  }
  noteBindingChanged(): void {
    this.bindingGeneration++;
    this.noteRolloutChanged();
  }
  hasPendingChanges(): boolean { return this.changedFiles === null || this.changedFiles.size > 0; }

  /** Keep compact rows and revision checks. A changed file can recreate its
   * parser on demand, as it would after normal LRU eviction. */
  releaseIdleParsers(completedOnly = false): boolean {
    if (this.inFlight) return false;
    if (completedOnly) {
      for (const file of this.parsers.keys()) if (this.fileChecks.get(file)?.complete) this.parsers.delete(file);
    } else this.parsers.clear();
    return true;
  }

  /** Only completed or blocked cursors are disposable. When every slot has
   * work in progress, let those files advance before admitting another one.
   * The normal per-pass time and read limits still apply. */
  private acquireParser(file: OverviewFile, canEvict: (path: string) => boolean): RolloutParser | undefined {
    let parser = this.parsers.get(file.path);
    if (!parser) {
      if (this.parsers.size >= PARSER_LIMIT) {
        const oldest = [...this.parsers.keys()].find(canEvict);
        if (!oldest) return;
        this.parsers.delete(oldest);
      }
      parser = new RolloutParser(3);
    } else {
      this.parsers.delete(file.path);
    }
    parser.setRolloutPath(file.path, file.sessionId);
    this.parsers.set(file.path, parser);
    return parser;
  }

  getDiagnostics(): { parserCount: number; parsedLastRefresh: number; sessionCount: number } {
    return { parserCount: this.parsers.size, parsedLastRefresh: this.lastParseCount, sessionCount: this.previous.sessions.length };
  }

  refresh(priorityIds: readonly string[] = []): Promise<SessionOverview> {
    // Resetting the outer cache can start a replacement refresh before its
    // predecessor finishes. A rollout parser has a single incremental cursor.
    if (this.inFlight) return this.inFlight.catch(() => undefined).then(() => this.refresh(priorityIds));
    this.inFlight = this.collect(priorityIds).finally(() => { this.inFlight = null; });
    return this.inFlight;
  }

  private async collect(priorityIds: readonly string[]): Promise<SessionOverview> {
    const now = (this.options.now ?? Date.now)();
    const bindingGeneration = this.bindingGeneration;
    const namespace = getCodexDataNamespace();
    const key = overviewKey(namespace);
    if (this.scope && this.scope !== key) {
      // Titles, bindings and per-file checks all belong to the same scope.
      this.previous = { sessions: [], updatedAt: new Date(0) };
      this.fileChecks.clear();
      this.parsers.clear();
    }
    this.scope = key;
    // Events arriving during this pass belong to the next one. A continuous
    // writer must not keep an earlier binding invalidation alive forever.
    const changed = this.changedFiles;
    this.changedFiles = new Set();
    const { shared, reuse, release, pending } = this.options.shared === false ? {} :
      await readOverview(key, namespace, now, this.previous.updatedAt, changed, PARSES_PER_REFRESH);
    try {
      if (bindingGeneration !== this.bindingGeneration) return forCurrentHud(this.previous);
      if (reuse && shared) {
        const { revisions, ...snapshot } = shared;
        const checks = new Map<string, FileCheck>();
        for (const row of snapshot.sessions) {
          if (row.rolloutPath && pending?.has(row.rolloutPath)) {
            row.refreshing = true;
            this.changedFiles?.add(row.rolloutPath);
          }
          if (row.rolloutPath && revisions[row.rolloutPath] && !row.unavailable && !row.refreshing) {
            checks.set(row.rolloutPath, { at: snapshot.updatedAt.getTime(), complete: true, revision: revisions[row.rolloutPath] });
          } else if (row.rolloutPath && row.refreshing) {
            const local = this.fileChecks.get(row.rolloutPath);
            if (local?.hasMore) checks.set(row.rolloutPath, local);
          }
        }
        this.fileChecks = checks;
        this.previous = snapshot;
        this.lastParseCount = 0;
      } else {
        const local = await this.collectLocal(priorityIds, now, namespace, bindingGeneration, shared);
        if (!local) return forCurrentHud(this.previous);
        this.previous = local;
        if (this.options.shared !== false) {
          const revisions: Record<string, string> = {};
          for (const row of local.sessions) {
            if (!row.rolloutPath || row.unavailable || row.refreshing) continue;
            const check = this.fileChecks.get(row.rolloutPath);
            if (check?.complete && check.revision) revisions[row.rolloutPath] = check.revision;
          }
          writeSharedSnapshot(key, { ...local, revisions } satisfies SharedOverview, now);
        }
      }
      return forCurrentHud(this.previous);
    } catch (error) {
      this.changedFiles = null;
      throw error;
    } finally {
      release?.();
    }
  }

  private async collectLocal(priorityIds: readonly string[], now: number, namespace: string,
    bindingGeneration: number, shared?: SharedOverview): Promise<SessionOverview | undefined> {
    // A supplied clock drives both freshness and elapsed work in replays.
    // In the live HUD use monotonic time for the scheduling deadline.
    const clock = this.options.now ?? (() => performance.now());
    const started = clock();
    const [scanned, bindings] = await Promise.all([
      this.discovery.find(now),
      listOpenHudBindings({ strict: true, namespace }),
    ]);
    const filesById = new Map<string, OverviewFile>();
    const byPath = new Map(scanned.map(file => [file.path, file]));
    for (const file of scanned) {
      const previous = filesById.get(file.sessionId);
      if (!previous || file.timestamp > previous.timestamp ||
        (file.timestamp.getTime() === previous.timestamp.getTime() && file.modifiedAt > previous.modifiedAt)) {
        filesById.set(file.sessionId, file);
      }
    }
    const byId = new Map<string, OpenHudBinding[]>();
    for (const binding of bindings) {
      const id = hudBindingRowId(binding);
      const group = byId.get(id);
      if (group) group.push(binding);
      else byId.set(id, [binding]);
    }
    for (const binding of bindings) {
      if (binding.previousSessionId && !byId.has(binding.previousSessionId)) {
        filesById.delete(binding.previousSessionId);
      }
    }
    const withoutRollout: OpenHudBinding[][] = [];
    const root = customSessionsRoot();
    for (const [id, group] of byId) {
      group.sort((a, b) => panePriority(a) - panePriority(b) || a.tmuxSession.localeCompare(b.tmuxSession));
      // An explicit bound path wins over discovery. Two panes can have
      // resumed the same ID into different rollouts; prefer the latest one.
      filesById.delete(id);
      const paths = new Set(group.filter(pane => pane.sessionId && !pane.freshPrompt).map(pane => pane.rolloutPath));
      for (const raw of paths) {
        if (!raw) continue;
        const file = root ? scopedRolloutPath(raw, root) : raw;
        if (!file) continue;
        const candidate = byPath.get(file) ?? boundRollout(file, id);
        if (candidate?.sessionId !== id) continue;
        const previous = filesById.get(id);
        if (previous && (candidate.timestamp < previous.timestamp ||
          (candidate.timestamp.getTime() === previous.timestamp.getTime() && candidate.modifiedAt <= previous.modifiedAt))) continue;
        filesById.set(id, candidate);
      }
      if (!filesById.has(id)) withoutRollout.push(group);
    }
    // Identity/type metadata outlives the much smaller parser LRU. Filtering
    // before scheduling also keeps deferred subagents out of placeholder rows.
    const files = [...filesById.values()].filter(file =>
      !isSubagentSessionSource(file.source));

    const revisions = new Map(files.map(file => [file.path, overviewRevision(file.version)]));
    const previousById = new Map(this.previous.sessions.map(row => [row.id, row]));
    const reads = new Map<string, FileCheck>();
    // A binding change or one new append can invalidate the aggregate without
    // invalidating its other rows. Always reapply this inventory's pane state.
    for (const row of shared?.sessions ?? []) {
      const file = row.rolloutPath;
      if (!file || filesById.get(row.id)?.path !== file || row.refreshing || row.unavailable) continue;
      const revision = shared?.revisions[file];
      if (!revision || revision !== revisions.get(file)) continue;
      const previous = this.fileChecks.get(file);
      if (previous?.complete && previous.revision === revision) continue;
      previousById.set(row.id, row);
      reads.set(file, { at: now, complete: true, revision });
    }
    const questionRevisions = fleetQuestionRevisions([...previousById.values()].flatMap(row =>
      row.rolloutPendingQuestionCount && row.rolloutPath ? [row.rolloutPath] : []));
    const priority = new Set(priorityIds);
    const checkFor = (path: string) => reads.get(path) ?? this.fileChecks.get(path);
    const canEvict = (path: string) => !revisions.has(path) || !checkFor(path)?.hasMore;
    const interval = (id: string): number => priority.has(id) || previousById.get(id)?.unavailable ||
      ['awaiting-approval', 'failed', 'interrupted'].includes(previousById.get(id)?.turnActivity?.phase ?? '') ? 5000 : 30_000;
    const urgency = (file: typeof files[number]): number => {
      const check = checkFor(file.path);
      if (!check) return priority.has(file.sessionId) ? 1000 : 999;
      const previous = previousById.get(file.sessionId);
      // Fleet can settle a question without changing this rollout.
      const questionRevision = questionRevisions.get(file.path);
      if (check.hasMore ||
        !check.revision || check.revision !== revisions.get(file.path) ||
        (questionRevision !== undefined && questionRevision !== check.questionRevision)) {
        // Appends and existing backlogs share an age tier, so neither can starve peers.
        return 100 + (now - check.at) / interval(file.sessionId);
      }
      // A verified complete row remains usable after its parser leaves the LRU.
      if (check.complete && previous?.rolloutPath === file.path && !previous.unavailable && !previous.refreshing) return 0;
      return (now - check.at) / interval(file.sessionId);
    };
    files.sort((a, b) => urgency(b) - urgency(a));
    const sessions: SessionOverviewItem[] = [];
    this.lastParseCount = 0;
    for (const file of files) {
      const previous = previousById.get(file.sessionId);
      // Skipping a read is not evidence of recovery. Keep the last failure
      // visible until this file has actually been read successfully.
      let unavailable = previous?.unavailable ?? false;
      let deferred = urgency(file) >= 1;
      const parser = deferred && this.lastParseCount < PARSES_PER_REFRESH &&
        (this.lastParseCount === 0 || clock() - started < WORK_BUDGET_MS) ? this.acquireParser(file, canEvict) : undefined;
      let result;
      if (parser) {
        this.lastParseCount++;
        const read: FileCheck = { at: now, revision: revisions.get(file.path), complete: false, questionRevision: questionRevisions.get(file.path) };
        reads.set(file.path, read);
        try {
          result = await parser.parse();
          read.complete = result?.session?.id === file.sessionId && !result.hasMore && !result.pendingBytes;
          read.hasMore = result?.hasMore;
          unavailable = !result?.session;
        } catch { unavailable = true; }
        deferred = false;
      }
      const group = byId.get(file.sessionId);
      const identityMismatch = Boolean(result?.session && result.session.id !== file.sessionId);
      // A shared row may be newer than this HUD's dormant parser. Skipping
      // parsing must not publish that old local state with a fresh timestamp.
      if (!result?.session || identityMismatch) {
        sessions.push(applyPaneState({
          ...previous, id: file.sessionId, rolloutPath: file.path,
          cwd: previous?.cwd ?? group?.[0].cwd,
          projectName: previous?.projectName ?? (group?.[0].cwd ? path.basename(group[0].cwd) : undefined),
          unavailable: unavailable || identityMismatch || (!deferred && !previous),
          refreshing: deferred,
        }, group, now));
        continue;
      }
      if (isSubagentSessionSource(result.session.source)) continue;
      const usage = result.tokenUsage;
      const context = usage ? buildContextUsage(usage, result.compactCount, result.lastCompactTime ?? undefined) : undefined;
      sessions.push(applyPaneState({
        id: result.session.id, rolloutPath: file.path, cwd: result.session.cwd,
        projectName: path.basename(result.session.cwd), title: sessionTitle(result.session.title), model: result.session.model,
        initialBranch: sessionBranch(result.session.git?.branch),
        turnActivity: result.turnActivity ?? undefined, rolloutPhase: result.turnActivity?.phase,
        rolloutPendingQuestionCount: result.pendingQuestionCount,
        lastActivityAt: result.lastEventTime ?? result.turnActivity?.lastActivityAt,
        contextUsage: context ?? undefined,
        unavailable, refreshing: deferred || result.hasMore === true,
      }, group, now));
    }
    for (const group of withoutRollout) {
      const binding = group[0];
      const id = hudBindingRowId(binding);
      const previousActivity = previousById.get(id)?.turnActivity;
      const exitedAt = previousActivity?.phase === 'exited' ? previousActivity.since : new Date(now);
      sessions.push({
        id, cwd: binding.cwd,
        projectName: binding.cwd ? path.basename(binding.cwd) : undefined,
        targets: paneTargets(group),
        neverStarted: !binding.codexExited && (binding.freshPrompt || !binding.rolloutPath),
        ...(binding.codexExited ? { turnActivity: { phase: 'exited', since: exitedAt, lastActivityAt: exitedAt } }
          : binding.freshPrompt ? { freshPrompt: true } : {}),
        ...(!binding.freshPrompt && binding.rolloutPath ? { unavailable: true } : {}),
      });
    }
    sessions.sort(compareOverviewSessions);
    // A binding changed while tmux/parsers were awaited. That result belongs
    // to the previous selection and must not republish its old task rows.
    if (bindingGeneration !== this.bindingGeneration) return;
    for (const [file, read] of reads) this.fileChecks.set(file, read);
    const activePaths = new Set(files.map(file => file.path));
    for (const file of this.fileChecks.keys()) if (!activePaths.has(file)) this.fileChecks.delete(file);
    for (const file of this.parsers.keys()) if (!activePaths.has(file)) this.parsers.delete(file);
    return { sessions, updatedAt: new Date(now), namespace };
  }
}
