import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import type { SessionOverview, SessionOverviewItem } from '../types.js';
import { buildContextUsage } from '../context-usage.js';
import { getCodexDataNamespace } from '../utils/codex-path.js';
import { sameFileVersion, type FileVersion } from '../utils/file-version.js';
import { readSharedSnapshot, writeSharedSnapshot } from '../utils/shared-snapshot.js';
import { withDetectorPhases } from '../utils/detector-phases.js';
import { sessionTitle } from '../utils/privacy.js';
import { isSubagentSessionSource } from './agent-activity.js';
import { fleetQuestionRevisions } from './fleet-question-closures.js';
import { OverviewRollouts, type OverviewFile } from './overview-rollouts.js';
import { parseRolloutFilename, peekRolloutMetadata } from './rollout-discovery.js';
import { hudBindingRowId, listOpenHudBindings, type OpenHudBinding } from './open-huds.js';
import { compareOverviewSessions } from './overview-order.js';
import { RolloutParser } from './rollout.js';

const PARSER_LIMIT = 20;
const PARSES_PER_REFRESH = 8;
const WORK_BUDGET_MS = 100;

interface FileCheck {
  at: number;
  version?: FileVersion;
  complete: boolean;
  questionRevision?: symbol;
}

function statSafely(file: string): fs.Stats | null {
  try { return fs.statSync(file); } catch { return null; }
}

function reviveOverview(value: unknown): SessionOverview | null {
  if (!value || typeof value !== 'object') return null;
  const snapshot = value as SessionOverview;
  if (!Array.isArray(snapshot.sessions)) return null;
  for (const row of snapshot.sessions) {
    if (!row || typeof row.id !== 'string') return null;
    if (row.targets === undefined) continue;
    if (!Array.isArray(row.targets) || !row.targets.every(target => target && typeof target.tmuxSession === 'string' &&
      (target.tmuxPane === undefined || typeof target.tmuxPane === 'string') &&
      (target.label === undefined || typeof target.label === 'string'))) return null;
  }
  const date = (value: unknown): Date | undefined => {
    const result = new Date(value as string);
    return Number.isFinite(result.getTime()) ? result : undefined;
  };
  const updatedAt = date(snapshot.updatedAt);
  if (!updatedAt) return null;
  return {
    ...snapshot, updatedAt,
    sessions: snapshot.sessions.map(row => ({
      ...row, lastActivityAt: date(row.lastActivityAt),
      contextUsage: row.contextUsage ? { ...row.contextUsage, lastCompactTime: date(row.contextUsage.lastCompactTime) } : undefined,
      turnActivity: row.turnActivity ? {
        ...row.turnActivity,
        since: date(row.turnActivity.since) ?? updatedAt,
        lastActivityAt: date(row.turnActivity.lastActivityAt) ?? updatedAt,
      } : undefined,
    })),
  };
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
    const target = row.targets?.find(pane => pane.tmuxSession === current) ?? row.targets?.[0];
    return target ? { ...row, ...target, title: sessionTitle(row.title, target.label) } : row;
  }) };
}

function paneTargets(bindings: OpenHudBinding[] | undefined): SessionOverviewItem['targets'] {
  return bindings?.map(({ tmuxSession, tmuxPane, label }) => ({ tmuxSession, tmuxPane, label }));
}

function applyPaneState(row: SessionOverviewItem, bindings: OpenHudBinding[] | undefined, now: number): SessionOverviewItem {
  const activity = row.turnActivity && row.rolloutPhase && row.turnActivity.phase !== row.rolloutPhase
    ? { ...row.turnActivity, phase: row.rolloutPhase } : row.turnActivity;
  const watching = bindings?.filter(pane => !pane.codexExited && !pane.freshPrompt);
  const exited = !!bindings?.length && bindings.every(pane => pane.codexExited);
  return {
    ...row, targets: paneTargets(bindings),
    turnActivity: withDetectorPhases(activity, watching?.some(pane => pane.approvalNeeded) === true,
      watching?.some(pane => pane.likelyInterrupted) === true, exited, row.lastActivityAt, now),
    pendingQuestionCount: exited ? 0 : row.rolloutPendingQuestionCount,
  };
}

/** Small row snapshots outlive parsers; work and memory stay bounded even with 100 open HUDs. */
export class OverviewCollector {
  private readonly discovery = new OverviewRollouts();
  private parsers = new Map<string, RolloutParser>();
  private fileChecks = new Map<string, FileCheck>();
  private changeGeneration = 0;
  private bindingGeneration = 0;
  private collectedGeneration = 0;
  private inFlight: Promise<SessionOverview> | null = null;
  private previous: SessionOverview = { sessions: [], updatedAt: new Date(0) };
  private lastParseCount = 0;

  constructor(private options: { shared?: boolean; now?: () => number } = {}) {}

  noteRolloutChanged(file?: string): void {
    this.changeGeneration++;
    if (file) this.discovery.noteFileChange(file, (this.options.now ?? Date.now)());
    const check = file ? this.fileChecks.get(file) : undefined;
    if (check) check.version = undefined;
  }
  noteBindingChanged(): void {
    this.bindingGeneration++;
    this.noteRolloutChanged();
  }
  hasPendingChanges(): boolean { return this.changeGeneration !== this.collectedGeneration; }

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
    const generation = this.changeGeneration;
    const bindingGeneration = this.bindingGeneration;
    const namespace = getCodexDataNamespace();
    // Scope snapshots to the tmux server as well: panes from a private test
    // socket or another user's server are never valid navigation targets here.
    const server = process.env.TMUX?.split(',')[0] ?? process.env.TMUX_TMPDIR ?? 'default';
    const privacy = process.env.CODEX_HUD_HIDE_TITLES === '1' ? '-private' : '';
    const cacheKey = `overview-v4-${namespace}-${createHash('sha256').update(server).digest('hex').slice(0, 12)}${privacy}`;
    const shared = this.options.shared === false || this.hasPendingChanges()
      ? null : readSharedSnapshot(cacheKey, 1500, reviveOverview, now);
    if (shared?.namespace === namespace && shared.updatedAt > this.previous.updatedAt) {
      this.previous = shared;
      this.lastParseCount = 0;
      return forCurrentHud(shared);
    }
    const started = performance.now();
    const [scanned, bindings] = await Promise.all([
      this.discovery.find(now),
      listOpenHudBindings({ strict: true, namespace }),
    ]);
    const filesById = new Map<string, OverviewFile>();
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
    for (const [id, group] of byId) {
      group.sort((a, b) => panePriority(a) - panePriority(b) || a.tmuxSession.localeCompare(b.tmuxSession));
      // An explicit bound path wins over discovery. Two panes can have
      // resumed the same ID into different rollouts; prefer the latest one.
      filesById.delete(id);
      const paths = new Set(group.filter(pane => pane.sessionId && !pane.freshPrompt).map(pane => pane.rolloutPath));
      for (const file of paths) {
        if (!file) continue;
        const stats = statSafely(file);
        if (!stats) continue;
        const metadata = peekRolloutMetadata(file);
        if (metadata?.sessionId && metadata.sessionId !== id) continue;
        const timestamp = parseRolloutFilename(path.basename(file))?.timestamp ?? stats.mtime;
        const previous = filesById.get(id);
        if (previous && (timestamp < previous.timestamp ||
          (timestamp.getTime() === previous.timestamp.getTime() && stats.mtime <= previous.modifiedAt))) continue;
        filesById.set(id, { path: file, sessionId: id, source: metadata?.source, timestamp,
          size: stats.size, modifiedAt: stats.mtime, version: metadata?.version ?? stats });
      }
      if (!filesById.has(id)) withoutRollout.push(group);
    }
    // Identity/type metadata outlives the much smaller parser LRU. Filtering
    // before scheduling also keeps deferred subagents out of placeholder rows.
    const files = [...filesById.values()].filter(file =>
      !isSubagentSessionSource(file.source));

    const previousById = new Map(this.previous.sessions.map(row => [row.id, row]));
    const questionRevisions = fleetQuestionRevisions(this.previous.sessions.flatMap(row =>
      row.rolloutPendingQuestionCount && row.rolloutPath ? [row.rolloutPath] : []));
    const priority = new Set(priorityIds);
    const interval = (id: string): number => priority.has(id) || previousById.get(id)?.unavailable ||
      ['awaiting-approval', 'failed', 'interrupted'].includes(previousById.get(id)?.turnActivity?.phase ?? '') ? 5000 : 30_000;
    const urgency = (file: typeof files[number]): number => {
      const check = this.fileChecks.get(file.path);
      if (!check) return priority.has(file.sessionId) ? 1000 : 999;
      const previous = previousById.get(file.sessionId);
      // Fleet can settle a question without changing this rollout.
      const questionRevision = questionRevisions.get(file.path);
      if (this.parsers.get(file.path)?.getCached()?.hasMore ||
        !check.version || !sameFileVersion(check.version, file.version) ||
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
    const reads = new Map<string, FileCheck>();
    this.lastParseCount = 0;
    for (const file of files) {
      let parser = this.parsers.get(file.path);
      const previous = previousById.get(file.sessionId);
      // Skipping a read is not evidence of recovery. Keep the last failure
      // visible until this file has actually been read successfully.
      let unavailable = previous?.unavailable ?? false;
      let deferred = urgency(file) >= 1;
      let parsed = false;
      if (deferred && this.lastParseCount < PARSES_PER_REFRESH &&
        (this.lastParseCount === 0 || performance.now() - started < WORK_BUDGET_MS)) {
        if (!parser) {
          parser = new RolloutParser(3);
          parser.setRolloutPath(file.path);
        }
        this.parsers.delete(file.path);
        this.parsers.set(file.path, parser);
        while (this.parsers.size > PARSER_LIMIT) this.parsers.delete(this.parsers.keys().next().value!);
        this.lastParseCount++;
        const read = { at: now, version: file.version, complete: false, questionRevision: questionRevisions.get(file.path) };
        reads.set(file.path, read);
        try {
          const result = await parser.parse();
          read.complete = result?.session?.id === file.sessionId && !result.hasMore && !result.pendingBytes;
          unavailable = !result?.session;
          parsed = true;
        } catch { unavailable = true; }
        deferred = false;
      }
      const result = parser?.getCached();
      const group = byId.get(file.sessionId);
      const identityMismatch = Boolean(result?.session && result.session.id !== file.sessionId);
      // A shared row may be newer than this HUD's dormant parser. Skipping
      // parsing must not publish that old local state with a fresh timestamp.
      if (!result?.session || identityMismatch || (!parsed && previous)) {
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
    if (bindingGeneration !== this.bindingGeneration) return forCurrentHud(this.previous);
    // Publish a file revision with the row it produced, never with an older
    // discarded row. A watcher may also have invalidated it during the read.
    for (const [file, read] of reads) {
      if (generation !== this.changeGeneration) read.version = undefined;
      this.fileChecks.set(file, read);
    }
    const activePaths = new Set(files.map(file => file.path));
    for (const file of this.fileChecks.keys()) if (!activePaths.has(file)) this.fileChecks.delete(file);
    for (const file of this.parsers.keys()) if (!activePaths.has(file)) this.parsers.delete(file);
    this.previous = { sessions, updatedAt: new Date(now), namespace };
    this.collectedGeneration = generation;
    if (this.options.shared !== false) writeSharedSnapshot(cacheKey, this.previous, now);
    return forCurrentHud(this.previous);
  }
}
