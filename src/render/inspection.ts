import type { HudData } from '../types.js';
import { filteredSessions, isLiveOverviewTarget, selectedSession } from '../ui/state.js';
import { colors, sanitizeTerminalText, theme, truncate, visualLength } from './colors.js';
import { formatCompactAge } from '../utils/format-age.js';
import { renderPagedRows, wrapOverlayText } from './viewport.js';
import { quotaFreshness } from './lines/quota-line.js';

/** Keep the selected target separate from the local HUD's collector state. */
export function renderInspection(data: HudData, width: number, maxLines = 5): string[] {
  const inOverview = data.displayMode === 'overview';
  const selected = inOverview
    ? selectedSession(filteredSessions(data.overview?.sessions ?? [], data.overviewFilter ?? 'all',
      data.overviewSearch, data.overviewSelectionId),
      data.overviewSelectionId, data.overviewSelfSessionId) : undefined;
  const lines: string[] = [];
  const add = (text: string, style = theme.value, inline = false): void => {
    const rows = wrapOverlayText(text, width);
    const last = lines.length - 1;
    if (inline && rows.length === 1 && last >= 0 && visualLength(lines[last]) + 3 + visualLength(rows[0]) <= width) {
      lines[last] += theme.dim(' · ') + style(rows[0]);
    } else {
      lines.push(...rows.map(style));
    }
  };

  const binding = inOverview ? undefined : data.bindingInfo;
  const collectors = Object.entries(data.collectorHealth ?? {}).filter(([, health]) => health);
  const problems = collectors.filter(([, health]) => health.status === 'error' || health.status === 'stale')
    .sort(([, a], [, b]) => Number(a.status !== 'error') - Number(b.status !== 'error'));
  // A new prompt invalidates the preceding turn. A missing rollout alone
  // does not invalidate an approval detected in the live Codex pane.
  const fresh = inOverview ? selected?.freshPrompt || selected?.neverStarted : data.paneFreshSession;
  const awaitingFirst = fresh || (!inOverview && data.boundWithoutRollout);
  const turn = fresh ? undefined : inOverview ? selected?.turnActivity : data.turnActivity;
  const questions = fresh ? 0 : inOverview ? selected?.pendingQuestionCount : data.pendingQuestionCount;
  const exited = turn?.phase === 'exited' || (!inOverview && data.codexExited);
  const target = inOverview
    ? selected?.tmuxSession ? `Target: ${selected.tmuxSession}` : selected ? 'Log only · no live HUD to open' : 'No available overview target'
    : `Target: ${data.hudSession ?? 'no tmux target'}`;
  const fullTarget = sanitizeTerminalText(target, true);
  // A complete target should appear once. In very short panes keep room
  // for the state beside it and use the live pane ID when space is tight.
  const targetWidth = maxLines >= 4 ? width : Math.min(width, Math.max(20, Math.floor(width / 2)));
  const showPaneFirst = selected?.tmuxPane && visualLength(fullTarget) > targetWidth;
  const shortTarget = truncate(showPaneFirst ? `Pane: ${selected.tmuxPane}` : fullTarget, targetWidth);
  add(shortTarget, colors.bold);

  // Short panes should show what needs attention before IDs or long paths.
  if (inOverview && !selected) {
    add('Return to overview and select a session with j/k.', theme.warning, true);
  } else if (exited) {
    add('Codex exited · no live HUD', theme.warning, true);
    if (!inOverview) add('Run codex in the main pane to restart', theme.value, true);
  } else if (selected?.unavailable) {
    add('Session log unavailable', theme.error, true);
    add('Check the rollout path and read access', theme.value, true);
  } else if (turn?.phase === 'awaiting-approval') {
    add('Approval needed', theme.warning, true);
  } else if (turn?.phase === 'failed' || turn?.phase === 'interrupted' || turn?.phase === 'aborted') {
    add(turn.phase === 'interrupted' ? 'Turn likely interrupted' : `Turn ${turn.phase}`, theme.error, true);
    const reason = turn.lastTurnError?.message ?? turn.lastTurnError?.code;
    if (reason) add(`Reason: ${reason}`, theme.value, true);
  } else if (turn && !binding?.error && !binding?.waitingReason) {
    add(`State: ${turn.phase.replace('-', ' ')}`, theme.value, true);
  } else if (awaitingFirst) {
    add('Waiting for first message', theme.value, true);
  } else if ((selected || data.session) && !binding?.error && !binding?.waitingReason && !problems.length) {
    add('No activity data', theme.dim, true);
  }
  if (questions) add(`Questions awaiting your reply: ${questions}`, theme.warning, true);
  if (selected?.refreshing) add('Updating session log', theme.dim, true);
  if (selected && isLiveOverviewTarget(selected)) add('Enter in overview: open this target', theme.dim, true);
  if (binding?.error) add(`Binding error: ${binding.error}`, theme.error, true);
  if (binding?.waitingReason) add(`Reason: ${binding.waitingReason}`, theme.warning, true);
  const now = Date.now();
  if (binding) {
    const checking = Boolean(binding.error || binding.waitingReason);
    const check = binding.lastCheckAt ? `Checked ${formatCompactAge(now - binding.lastCheckAt)} ago` : '';
    if (check || checking) add([check, checking && 'Retrying automatically'].filter(Boolean).join(' · '), theme.dim, true);
  }
  if (!inOverview && !exited && !turn && !questions && !binding?.error && !binding?.waitingReason && (!data.session || awaitingFirst) &&
      !problems.some(([name]) => name === 'session' || name === 'rollout')) {
    add('Send a message in Codex to create a rollout', theme.value, true);
  }

  const age = (at?: Date) => at ? ` · ${formatCompactAge(now - at.getTime())} old` : '';
  for (const [name, health] of problems) {
    const reason = health.errorSummary ?? health.errorKind;
    add(`This HUD · ${name}: ${health.status}${age(health.lastSuccessAt)}`,
      health.status === 'error' ? theme.error : theme.warning, true);
    if (reason) add(`Reason: ${reason}`, theme.value, true);
  }
  const backlog = `Log backlog: ${data.pendingBytes === undefined ? 'unavailable' : data.pendingBytes + ' bytes'}`;
  if (data.pendingBytes) add(backlog, theme.warning, true);
  if (data.hudBuildUpdated) add('New HUD build available · codex-hud --reload', theme.warning, true);
  const doctor = 'Diagnostics: codex-hud --doctor --json';
  const needsDoctor = Boolean(binding?.error || binding?.waitingReason || problems.length || selected?.unavailable);
  if (needsDoctor) add(doctor, theme.info, true);

  // Only the lead line abbreviates a target. Each complete field can be
  // reconstructed across page breaks, even when it contains wide characters.
  if (shortTarget !== fullTarget) add(fullTarget);
  if (selected || !inOverview) {
    const session = inOverview ? selected : data.session;
    add(`Session: ${session?.id ?? 'not bound yet'}`);
    if (selected?.tmuxPane && !showPaneFirst) add(`Pane: ${selected.tmuxPane}`, theme.value, true);
    if (inOverview && selected?.targets && selected.targets.length > 1) {
      const targetList = selected.targets.map(t => `${t.tmuxPane ?? t.tmuxSession}${t.codexExited ? ' (exited)' : ''}`).join(', ');
      add(`Panes: ${targetList}`, theme.dim);
    }
    if (!inOverview) {
      const reliability = binding?.reliability;
      add(`Binding: ${binding?.source ?? 'unknown'}${reliability ? ' · ' + reliability : ''}`,
        reliability && reliability !== 'verified' ? theme.warning : theme.value, true);
      if (binding?.paneId) add(`Main pane: ${binding.paneId}`, theme.value, true);
      if (binding?.tuiPid) add(`Codex PID: ${binding.tuiPid}`, theme.value, true);
      if (binding?.daemonConnectionId !== undefined) add(`Connection: ${binding.daemonConnectionId}`, theme.value, true);
      if (data.session?.forkedFromId) add(`Forked from: ${data.session.forkedFromId}`, theme.dim);
      if (data.contextUsage?.compactCount) {
        const lastCompact = data.contextUsage.lastCompactTime
          ? ` · last ${formatCompactAge(now - data.contextUsage.lastCompactTime.getTime())} ago` : '';
        add(`Compacts: ${data.contextUsage.compactCount}${lastCompact}`, theme.dim);
      }
      const lastTurnMs = data.turnActivity?.lastTurnDurationMs;
      const ttftMs = data.turnActivity?.lastTimeToFirstTokenMs;
      const lastUsage = data.tokenUsage?.last_token_usage;
      const cacheHitPct = lastUsage?.cached_input_tokens && lastUsage.input_tokens && lastUsage.input_tokens > 0
        ? Math.min(100, Math.round((lastUsage.cached_input_tokens / lastUsage.input_tokens) * 100))
        : undefined;
      if ((lastTurnMs !== undefined && Number.isFinite(lastTurnMs)) || (ttftMs !== undefined && Number.isFinite(ttftMs)) || cacheHitPct !== undefined) {
        const perfParts = [
          lastTurnMs !== undefined && Number.isFinite(lastTurnMs) ? `Last turn: ${formatCompactAge(lastTurnMs)}` : '',
          ttftMs !== undefined && Number.isFinite(ttftMs) ? `TTFT: ${ttftMs < 1000 ? Math.round(ttftMs) + 'ms' : (ttftMs / 1000).toFixed(1) + 's'}` : '',
          cacheHitPct !== undefined ? `Cache hit: ${cacheHitPct}%` : '',
        ].filter(Boolean);
        if (perfParts.length) add(perfParts.join(' · '), theme.dim);
      }
      const byType = data.toolActivity?.callsByType;
      if (byType) {
        const topTools = Object.entries(byType)
          .filter(([, count]) => count > 0)
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .slice(0, 5)
          .map(([name, count]) => `${sanitizeTerminalText(name)} ×${count}`);
        if (topTools.length) add(`Top tools: ${topTools.join(' · ')}`, theme.dim);
      }
      if (data.planProgress && data.planProgress.totalSteps > 0) {
        add(`Plan: ${data.planProgress.completedSteps}/${data.planProgress.totalSteps} steps (P to browse)`, theme.dim);
      }
    }
    add(`Directory: ${inOverview ? selected?.cwd ?? 'unknown' : data.project.cwd}`);
    if (session?.rolloutPath) add(`Rollout: ${session.rolloutPath}`);
  }

  if (collectors.length > problems.length) add('Collectors on this HUD', theme.dim);
  for (const [name, health] of collectors) {
    if (health.status === 'error' || health.status === 'stale') continue;
    add(`${name}: ${health.status}${age(health.lastSuccessAt)}`);
    if (health.errorSummary) add(`Reason: ${health.errorSummary}`, theme.value, true);
  }
  if (!collectors.length) add('Collectors on this HUD: unavailable', theme.dim);
  if (!data.pendingBytes) add(backlog);
  const quotaMeta = [
    data.rateLimits?.plan_type ? `plan ${data.rateLimits.plan_type}` : '',
    data.rateLimits?.credits?.balance ? `credits ${data.rateLimits.credits.balance}` : '',
  ].filter(Boolean).join(' · ');
  add(quotaMeta ? `${quotaFreshness(data, now)} · ${quotaMeta}` : quotaFreshness(data, now));
  if (!needsDoctor) add(doctor, theme.info);
  add('r: rename this HUD for an easier-to-recognize title', theme.dim);
  return renderPagedRows('HUD info', 'i', lines, data.inspectionPage ?? 0, width, maxLines,
    { inlineNavigation: maxLines <= 4 });
}
