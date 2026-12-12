import type { HudData } from '../types.js';
import { filteredSessions, isLiveOverviewTarget, selectedSession } from '../ui/state.js';
import { sanitizeTerminalText, visualLength } from './colors.js';
import { formatCompactAge } from '../utils/format-age.js';
import { renderPagedRows } from './viewport.js';

/** Complete targets and actionable health details stay readable in a five-row pane. */
export function renderInspection(data: HudData, width: number, maxLines = 5): string[] {
  const selected = data.displayMode === 'overview'
    ? selectedSession(filteredSessions(data.overview?.sessions ?? [], data.overviewFilter ?? 'all',
      data.overviewSearch, data.overviewSelectionId),
      data.overviewSelectionId, data.overviewSelfSessionId) : undefined;
  const inOverview = data.displayMode === 'overview';
  const questionCount = inOverview ? selected?.pendingQuestionCount : data.pendingQuestionCount;
  const entries = [
    ...(selected ? [
      selected.tmuxSession ? `Target: ${selected.tmuxSession}` : 'Log only · no live HUD to open',
      `Session: ${selected.id}`,
      `Directory: ${selected.cwd ?? 'unknown'}`,
      ...(selected.tmuxPane ? [`Pane: ${selected.tmuxPane}`] : []),
      ...(!selected.tmuxSession && selected.rolloutPath ? [`Rollout: ${selected.rolloutPath}`] : []),
      `Selected state: ${selected.unavailable ? 'session log unavailable' : selected.turnActivity?.phase ?? 'waiting for first turn'}`,
      ...(selected.refreshing ? ['Updating session log'] : []),
      ...(isLiveOverviewTarget(selected) ? ['Enter in overview: open this target'] : []),
    ] : inOverview ? [
      'No available overview target',
      'Return to overview and select a session with j/k.',
    ] : [
      `Target: ${data.hudSession ?? 'no tmux target'}`,
      `Session: ${data.session?.id ?? 'not bound yet'}`,
      `Directory: ${data.project.cwd}`,
      `Binding: ${data.bindingInfo?.source ?? 'unknown'}`,
      ...(data.bindingInfo?.error ? [`Reason: ${data.bindingInfo.error}`] : []),
      ...(data.bindingInfo?.waitingReason ? [`Reason: ${data.bindingInfo.waitingReason}`]
        : !data.session ? ['Send a message in Codex to create a rollout; check --doctor if binding stays unavailable.'] : []),
    ]),
    ...(questionCount ? [`Questions awaiting your reply: ${questionCount}`] : []),
    ...(data.hudBuildUpdated ? ['New HUD build available · codex-hud --reload'] : []),
    'This HUD collectors:',
    ...Object.entries(data.collectorHealth ?? {}).flatMap(([name, health]) => health ? [
      `${name}: ${health.status}${health.lastSuccessAt ? ` · ${formatCompactAge(Date.now() - health.lastSuccessAt.getTime())} old` : ''}`,
      ...(health.errorSummary ? [`Reason: ${health.errorSummary}`] : []),
    ] : []),
    `Log backlog: ${data.pendingBytes ?? 0} bytes`,
    `Quota: ${data.rateLimitsSource ?? 'unavailable'}${data.rateLimitsObservedAt ? ` · ${formatCompactAge(Date.now() - data.rateLimitsObservedAt.getTime())} old` : ''}`,
    'Diagnostics: codex-hud --doctor --json',
    'r: rename this HUD for an easier-to-recognize title',
  ];
  const lines: string[] = [];
  for (const entry of entries) {
    let row = '';
    for (const character of sanitizeTerminalText(entry)) {
      if (row && visualLength(row + character) > width) { lines.push(row); row = ''; }
      row += character;
    }
    if (row) lines.push(row);
  }
  return renderPagedRows('HUD info', 'i', lines, data.inspectionPage ?? 0, width, maxLines);
}
