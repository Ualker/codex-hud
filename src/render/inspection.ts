import type { HudData, ToolActivity } from '../types.js';
import type { HistoryPhase } from '../observer/session-state.js';
import type { FooterReason } from '../statusline/health.js';
import { settingWord, text } from './locale.js';
import { sessionBranch, sessionTitle } from '../utils/privacy.js';
import { COLLECTOR_ERROR_HINTS, COLLECTOR_LABELS } from './lines/activity-line.js';
import { formatToolDuration, toolDisplayDetail, toolDetailsMode } from './lines/tool-display.js';
import { isExpiredWindow, liveWindows } from '../collectors/rate-limit-windows.js';
import { resolveOverviewSelection, isLiveOverviewTarget, overviewStatus } from '../ui/state.js';
import { colors, icons, sanitizeTerminalText, terminalStyle, theme, truncate, visualLength } from './colors.js';
import { formatCompactAge } from '../utils/format-age.js';
import { renderPagedRows, wrapOverlayText } from './viewport.js';
import { exhaustionForecast, formatRateWindow, quotaFreshness } from './lines/quota-line.js';

const phaseNames = {
  thinking: '思考中', 'running-tool': '使用工具', responding: '回复中', idle: '空闲', exited: '已退出',
};

const collectorStatus = { fresh: '正常', pending: '等待中', error: '异常', stale: '已过期' };

const historyLabels: Record<HistoryPhase, string> = {
  awaiting: text('First message', '等待消息'), scanning: text('Reading', '读取中'),
  'catching-up': text('Catching up', '追赶历史'), appending: text('Appending', '写入中'),
  ready: text('Ready', '就绪'), failed: text('Failed', '失败'),
};

const footerReasons: Record<FooterReason, string> = {
  'copy-mode': text('tmux copy mode', 'tmux 复制模式'),
  'capture-timeout': text('screen check timed out', '读取窗格超时'),
  'capture-failed': text('screen check failed', '读取窗格失败'),
  'pane-changed': text('pane changed', '窗格已变化'),
  narrow: text('narrow pane', '窗格过窄'),
  composer: text('editing a draft', '正在编辑草稿'),
  overlay: text('menu or selection', '菜单或选区'),
  unrecognized: text('unrecognized layout', '布局无法识别'),
  initializing: text('initializing', '初始化中'),
};

const bindingReasons = new Map([
  ['unbound', '未绑定'], ['session-ready', '会话就绪'], ['daemon-connection', '后台服务连接'],
  ['in-process-connection', '进程内连接'], ['process', '进程'], ['pane-snapshot', '窗格快照'],
  ['cwd-fallback', '工作目录回退'], ['verified', '已核实'], ['inferred', '推断'], ['pending', '待确认'],
  ['Multiple connections match this pane', '有多个连接与该窗格匹配'],
  ['Multiple log databases match this pane', '有多个日志库与该窗格匹配'],
  ['Connection logs unavailable', '连接日志不可用'],
  ['Waiting for TUI start time to verify connection ownership', '正在等待终端启动时间以验证连接归属'],
  ['Waiting for confirmed connection ownership', '正在确认连接归属'],
  ['Waiting for a loaded session on this connection', '等待此连接加载会话'],
  ['Catching up on connection history', '正在读取连接历史'],
]);

const evidence = new Map([
  ['connect-line', text('TUI connection log', '终端连接记录')],
  ['reconnect', text('Unique resume after daemon restart', '服务重启后的唯一恢复记录')],
  ['startup-timing', text('Inferred from process start time', '根据进程启动时间推断')],
  ['unverified-start', text('Process start time unavailable', '暂时无法确认进程启动时间')],
]);

export function bindingLabel(value: string): string {
  return evidence.get(value) ?? text(value, bindingReasons.get(value) ?? value);
}

function formatSize(bytes: number): string {
  const units = ['B', 'KiB', 'MiB', 'GiB'];
  let unit = 0;
  while (bytes >= 1024 && unit < units.length - 1) {
    bytes /= 1024;
    unit++;
  }
  return `${unit ? bytes.toFixed(1) : bytes} ${units[unit]}`;
}

/** Tool intervals are already merged by the collector. Add the open interval
 * once. The remainder includes waiting and cannot be labelled model time. */
function turnTiming(timing: NonNullable<NonNullable<ToolActivity['turn']>['timing']>, now: number): string {
  const end = timing.endedAtMs ?? now;
  const elapsed = Math.max(0, end - timing.startedAtMs);
  const live = timing.toolStartedAtMs === undefined ? 0 : Math.max(0, end - timing.toolStartedAtMs);
  const tools = Math.min(elapsed, Math.max(0, timing.toolMs) + live);
  return [
    (timing.partial ? text('Estimated turn ', '估计回合耗时 ') : text('Turn time ', '回合耗时 ')) + formatToolDuration(elapsed),
    text('tools ', '工具 ') + formatToolDuration(tools),
    text('other ', '其他 ') + formatToolDuration(elapsed - tools),
  ].join(icons.separator);
}

function windowStatus(check: NonNullable<HudData['windowHealth']>, binding: HudData['bindingInfo'],
  add: (value: string, style?: (s: string) => string, inline?: boolean) => void) {
  const { result, pane, thread, recovery } = check;
  const footer = result?.footer;
  if (footer?.transitioning) {
    add(text('Binding in progress. Press r to recheck.', '正在确认会话归属，按 r 重新检查。'), theme.info);
    return;
  }
  const names = {
    native: text('native HUD', '原生 HUD'), classic: text('Codex default', '已回退到 Codex 默认底栏'),
    failed: text('incomplete', '显示不完整'), unknown: text('screen unrecognized', '当前画面无法确认'),
  };
  const state = footer ? names[footer.visible] : check.failed ? text('check failed', '核验失败') : text('checking', '核验中');
  const attention = check.failed || footer?.visible === 'classic' || footer?.visible === 'failed';
  const phase = footer?.phase;
  const issue = check.failed ? text('Process check failed', '进程核验失败') :
    attention ? text('Display needs attention', '底栏显示异常') :
    footer?.ambiguous || binding?.error || binding?.waitingReason ? text('Check thread binding', '请检查会话归属') :
    phase === 'failed' ? text('History unavailable', '历史数据不可用') :
    footer?.requestBuild === 'outdated' ? text('Provider version differs', '底栏版本不一致') :
    result?.settings === 'drift' ? text('Settings differ', '设置不一致') : undefined;
  if (issue) add(issue + icons.separator + text('r recheck   R recovery', 'r 重新检查   R 查看恢复步骤'), theme.warning);
  add(text('Footer ', '底栏 ') + state, attention ? theme.warning : footer?.visible === 'native' ? theme.success : theme.dim);
  if (footer?.reason && footer.visible === 'unknown') add(footerReasons[footer.reason], theme.dim, true);
  if (footer?.ambiguous) add(text('Multiple windows on this thread. Private details hidden.',
    '多个窗口使用同一会话，已隐藏私有详情。'), theme.warning);
  const updating = phase === 'scanning' || phase === 'appending' || phase === 'catching-up';
  if (updating) {
    const age = footer?.since ? formatCompactAge(Date.now() - footer.since) : '';
    const reason = phase === 'appending' ? text('Waiting for a complete log entry', '等待当前日志记录写完') :
      phase === 'catching-up' ? text('Catching up on history', '正在追赶历史记录') : text('Reading history', '正在读取历史');
    add(reason + (age ? ' ' + age : '') + icons.separator + text('Live usage is available', '实时用量仍可用'), theme.info);
  } else if (phase === 'failed') {
    add(text('Activity read failed. Press r to recheck.', '活动读取失败，按 r 重新检查。'), theme.warning);
  }
  if (footer?.requestFresh === false && footer.lastRequestAt) {
    const last = footer.lastSeenBuild === 'current' ? text('matched', '一致') :
      footer.lastSeenBuild === 'outdated' ? text('differed', '不同') : text('unknown', '未知');
    add(text('No recent frame. Last provider build ', '近期没有新帧，上次底栏版本') + last, theme.dim);
  }
  if (footer?.quota?.windows.length) {
    const age = footer.lastRequestAt ? icons.separator + text('updated ', '更新于 ') +
      formatCompactAge(Date.now() - footer.lastRequestAt) + text(' ago', '前') : '';
    add(text('Native quota remaining ', '原生底栏剩余 ') +
      footer.quota.windows.map(w => w.name + ' ' + w.left + '%').join('   ') + age, theme.value);
  }
  if (footer?.requestBuild === 'outdated') add(text('Provider build is outdated', '底栏服务仍在使用旧构建'), theme.warning, true);
  if (result?.settings === 'drift') add(text('Saved settings differ from the running HUD', '保存的设置与运行中的 HUD 不一致'), theme.warning);
  if (recovery && (result || check.failed)) {
    if (result?.settings === 'drift' || footer?.ambiguous || check.failed || footer?.visible === 'failed' || phase === 'failed' ||
        binding?.error || binding?.waitingReason) {
      add('codex-hud --doctor --strict', theme.info);
    } else if (footer?.requestBuild === 'outdated') {
      add('codex-hud --reload-native --dry-run', theme.info);
    } else if (updating) {
      add(text('Wait for the last log entry to finish. Press r to check again.', '等待最后一条日志写完，再按 r 检查。'), theme.info);
    } else if (footer?.visible === 'native') {
      add(text('Native footer visible. No recovery needed.', '原生底栏可见，无需恢复。'), theme.success);
    } else if (footer?.visible === 'classic') {
      add(text('Review /statusline and launch options.', '请检查 /statusline 和启动参数。'), theme.info);
    } else add(text('Close menus, wait for a verified thread and press r.', '关闭菜单，等待会话归属确认后按 r。'), theme.info);
  }
  if (footer?.changes && footer.changes.length > 1) {
    const now = Date.now();
    const steps = footer.changes.map(({ phase, at }) => historyLabels[phase] + ' ' + formatCompactAge(now - at));
    add(text('History changes (ago)  ', '历史状态变更（距今）  ') + steps.join(' > '), theme.dim);
  }
  if (thread) add(text('Thread ', '线程 ') + (thread.length > 16 ? thread.slice(0, 8) + '..' + thread.slice(-5) : thread), theme.value);
  if (binding?.source) add([bindingLabel(binding.source), binding.reliability && bindingLabel(binding.reliability)].filter(Boolean).join(' '),
    binding.reliability === 'verified' ? theme.success : theme.warning, true);
  const style = terminalStyle.ascii || !terminalStyle.color ? 'ASCII' : terminalStyle.nerd ? 'Nerd Font' : text('standard', '标准');
  add(text('Observer ', '观察进程 ') + process.pid + '  ' + pane + '  ' + style +
    '  ' + (terminalStyle.stableHeight ? text('stable', '固定高度') : text('auto', '自动高度')), theme.value);
  if (check.build) add((check.version ? 'HUD v' + check.version + '  ' : '') +
    text('Build ', '构建 ') + check.build.slice(0, 12), theme.dim, true);
  add('HUD RSS ' + formatSize(check.rss) + (check.rssSource ? ' (' + check.rssSource + ')' : ''), theme.dim);
  if (check.pss) add('PSS ' + formatSize(check.pss), theme.dim, true);
  if (check.cpu.percentOfCore != null) add('CPU ' + check.cpu.percentOfCore + '% (' + formatCompactAge(check.cpu.windowMs) + ')', theme.dim, true);
  if (footer?.lastRequestAt) add(text('Last footer request ', '上次底栏请求距今 ') +
    formatCompactAge(Date.now() - footer.lastRequestAt), theme.dim, true);
}

/** Keep the selected target separate from the local HUD's collector state. */
export function renderInspection(data: HudData, width: number, maxLines = 5, panel = false): string[] {
  const inOverview = data.displayMode === 'overview';
  const inspection = inOverview ? data.overviewInspection : undefined;
  const title = text('HUD info', 'HUD 信息');
  if (inspection && !inspection.row) {
    const message = inspection.state === 'offline' ? text('Session offline', '会话已离线')
      : inspection.state === 'loading' ? text('Checking session', '正在核对会话') + icons.ellipsis
      : inspection.state === 'changed' ? text('Target changed', '目标窗格已变更')
      : text('No selection', '尚未选择会话');
    const back = inspection.state === 'loading' ? '' : text(`${icons.separator}Esc to reselect`, `${icons.separator}Esc 返回重选`);
    const notice = message + (visualLength(message + back) <= width ? back : '');
    return renderPagedRows(title, 'i', [theme.warning(notice)], 0, width, maxLines, { panel, inlineNavigation: true });
  }
  const cursor = inOverview ? resolveOverviewSelection(data.overview?.sessions ?? [], data).selected : undefined;
  const selected = inspection?.row ?? cursor;
  const settled = inspection?.state === 'settled';
  const lines: string[] = [];
  const add = (text: string, style = theme.value, inline = false): void => {
    const rows = wrapOverlayText(text, width);
    const last = lines.length - 1;
    if (inline && rows.length === 1 && last >= 0 && visualLength(lines[last]) + 3 + visualLength(rows[0]) <= width) {
      lines[last] += theme.dim(icons.separator) + style(rows[0]);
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
  const runtime = inOverview ? undefined : data.inspectionRuntime;
  const historyBytes = data.session && !awaitingFirst && !binding?.error && !binding?.waitingReason
    ? runtime?.historyBytes : undefined;
  const showBacklog = !inOverview && !awaitingFirst && (!runtime || historyBytes !== undefined);
  const status = selected && overviewStatus(selected);
  const turn = fresh ? undefined : inOverview ? status?.turn : data.turnActivity;
  const questions = fresh ? 0 : inOverview ? status?.questions : data.pendingQuestionCount;
  const exited = turn?.phase === 'exited' || (!inOverview && data.codexExited);
  const target = inOverview
    ? selected?.tmuxSession
      ? text('Target: ', '目标 ') + selected.tmuxSession
      : selected
        ? text(`Log only${icons.separator}no live HUD to open`, `仅有日志${icons.separator}没有在线会话`)
        : text('No available overview target', '总览没有可用目标')
    : text('Target: ', '目标 ') + (data.hudSession ?? text('no tmux target', '没有目标窗格'));
  const fullTarget = sanitizeTerminalText(target, true);
  // A complete target should appear once. In very short panes keep room
  // for the state beside it and use the live pane ID when space is tight.
  const targetWidth = maxLines >= 4 ? width : Math.min(width, Math.max(20, Math.floor(width / 2)));
  const showPaneFirst = selected?.tmuxPane && visualLength(fullTarget) > targetWidth;
  const shortTarget = truncate(showPaneFirst ? text(`Pane: ${selected.tmuxPane}`, `窗格 ${selected.tmuxPane}`) : fullTarget, targetWidth);
  if (settled && maxLines === 1) add(text('No pending action', '已无待办'), theme.success);
  add(shortTarget, colors.bold, settled);

  // Short panes should show what needs attention before IDs or long paths.
  if (inOverview && !selected) {
    add(text('Return to overview and select a session with j/k.', '请回到总览，用 j/k 选择会话。'), theme.warning, true);
  } else if (exited) {
    add(text(`Codex exited${icons.separator}no live HUD`, `Codex 已退出${icons.separator}会话离线`), theme.warning, true);
    if (!inOverview) add(text('Run codex in the main pane to restart', '在主窗格运行 codex 重新启动'), theme.value, true);
  } else if (turn?.phase === 'awaiting-approval' || selected?.unavailable) {
    if (turn?.phase === 'awaiting-approval') add(text('Approval needed', '等待审批'), theme.warning, true);
    if (selected?.unavailable) {
      add(text('Session log unavailable', '无法读取会话日志'), theme.error, true);
      add(text('Check the rollout path and read access', '请检查日志路径和读取权限'), theme.value, true);
    }
  } else if (turn?.phase === 'failed' || turn?.phase === 'interrupted' || turn?.phase === 'aborted') {
    add(turn.phase === 'interrupted' ? text('Turn likely interrupted', '回合可能已中断') : text(`Turn ${turn.phase}`, `回合${turn.phase === 'failed' ? '失败' : '已取消'}`), theme.error, true);
    const reason = turn.lastTurnError?.message ?? turn.lastTurnError?.code;
    if (reason) add(text(`Reason: ${reason}`, `原因 ${reason}`), theme.value, true);
  } else if (turn && status?.phase !== 'waiting' && !binding?.error && !binding?.waitingReason) {
    add(text(`State: ${turn.phase.replace('-', ' ')}`, `状态 ${phaseNames[turn.phase]}`), theme.value, true);
  } else if (awaitingFirst) {
    add(text('Waiting for first message', '等待首条消息'), theme.value, true);
  } else if (!questions && !selected?.refreshing && (selected || data.session) && !binding?.error && !binding?.waitingReason && !problems.length) {
    add(text('No activity data', '暂无活动记录'), theme.dim, true);
  }
  if (questions) add(text(`Questions awaiting your reply: ${questions}`, `有 ${questions} 个问题等你回复`), theme.warning, true);
  if (selected?.refreshing && !fresh && !selected.unavailable) {
    add(text('Updating session log', '正在更新会话日志'), theme.dim, true);
  }
  if (data.windowHealth) windowStatus(data.windowHealth, data.bindingInfo, add);
  if (inOverview && selected && (selected.pinned || selected.unread)) {
    if (selected.pinned) add(text('* pinned', '* 已置顶'), theme.info, true);
    if (selected.unread) add(text('+ unread', '+ 未读'), theme.info, true);
  }
  if (selected && selected === cursor && isLiveOverviewTarget(selected)) add(text('Enter in overview: open this target', '在总览中按 Enter 打开该会话'), theme.dim, true);
  if (binding?.error) add(text(`Binding error: ${binding.error}`, `归属检查失败 ${binding.error}`), theme.error, true);
  if (binding?.waitingReason) add(text('Reason: ', '原因 ') + bindingLabel(binding.waitingReason), theme.warning, true);
  const now = Date.now();
  // Keep the command at the same privacy level as its activity row. Neither
  // the previous turn nor this HUD's own command belongs to a peer row.
  const failure = !inOverview && !awaitingFirst ? data.toolActivity?.turn?.lastFailure : undefined;
  if (failure) {
    const detail = toolDisplayDetail(failure, toolDetailsMode());
    const exit = failure.result?.exitCode;
    const age = formatCompactAge(now - failure.endedAtMs);
    add([text('Last failure', '最近失败'), failure.name, detail, exit == null ? '' : `exit ${exit}`]
      .filter(Boolean).join(icons.separator), theme.error);
    add([text(`${age} ago`, `${age}前`), turn?.turnId && text(`Turn ${turn.turnId}`, `回合 ${turn.turnId}`)]
      .filter(Boolean).join(icons.separator), theme.dim, true);
  }
  if (!inOverview && !awaitingFirst) {
    const timing = data.toolActivity?.turn?.timing;
    if (timing) add(turnTiming(timing, now));
    if (data.approvalWaitMs !== undefined && data.approvalWaitMs > 0) {
      const wait = formatToolDuration(data.approvalWaitMs);
      add(text(`Observed approval wait ${wait}${icons.separator}may overlap tool time`, `观测到等待审批 ${wait}，可能与工具耗时重叠`), theme.dim);
    }
  }
  if (binding) {
    const checking = Boolean(binding.error || binding.waitingReason);
    const elapsed = binding.lastCheckAt ? formatCompactAge(now - binding.lastCheckAt) : undefined;
    const check = elapsed ? text(`Checked ${elapsed} ago`, `${elapsed}前核对`) : '';
    if (check || checking) add([check, checking && text('Retrying automatically', '正在自动重试')].filter(Boolean).join(icons.separator), theme.dim, true);
  }
  if (!inOverview && !exited && !turn && !questions && !binding?.error && !binding?.waitingReason && (!data.session || awaitingFirst) &&
      !problems.some(([name]) => name === 'session' || name === 'rollout')) {
    add(text('Send a message in Codex to create a rollout', '在 Codex 中发送消息后会生成日志'), theme.value, true);
  }

  const age = (at?: Date) => at ? text(`${icons.separator}${formatCompactAge(now - at.getTime())} old`, `${icons.separator}${formatCompactAge(now - at.getTime())}前`) : '';
  for (const [name, health] of problems) {
    const reason = health.errorSummary ?? (health.errorKind && text(health.errorKind, COLLECTOR_ERROR_HINTS[health.errorKind]));
    add(text(`This HUD${icons.separator}${name}: ${health.status}${age(health.lastSuccessAt)}`, `本机 HUD${icons.separator}${COLLECTOR_LABELS[name] ?? name} ${collectorStatus[health.status]}${age(health.lastSuccessAt)}`),
      health.status === 'error' ? theme.error : theme.warning, true);
    if (reason) add(text(`Reason: ${reason}`, `原因 ${reason}`), theme.value, true);
  }
  const backlog = text('Log backlog: ', '日志积压 ') + (data.pendingBytes === undefined
    ? text('unavailable', '未知') : data.pendingBytes + text(' bytes', ' 字节'));
  if (showBacklog && data.pendingBytes) {
    const lag = historyBytes !== undefined && runtime?.backlogMs ? formatToolDuration(runtime.backlogMs) : '';
    add(lag ? backlog + text(`${icons.separator}queued for ${lag}`, `${icons.separator}已积压 ${lag}`) : backlog, theme.warning, true);
  }
  if (data.hudBuildUpdated) add(text(`New HUD build available${icons.separator}codex-hud --reload`, `有新版 HUD${icons.separator}codex-hud --reload`), theme.warning, true);
  const doctor = text('Diagnostics: codex-hud --doctor --json', `本地诊断${icons.separator}codex-hud --doctor --json`);
  const needsDoctor = Boolean(binding?.error || binding?.waitingReason || problems.length || selected?.unavailable);
  if (needsDoctor) add(doctor, theme.info, true);

  // Only the lead line abbreviates a target. Each complete field can be
  // reconstructed across page breaks, even when it contains wide characters.
  if (shortTarget !== fullTarget) add(fullTarget);
  if (selected || !inOverview) {
    const session = inOverview ? selected : data.session;
    add(text('Session: ', '会话 ') + (session?.id ?? text('not bound yet', '尚未绑定')));
    if (selected?.tmuxPane && !showPaneFirst) add(text(`Pane: ${selected.tmuxPane}`, `窗格 ${selected.tmuxPane}`), theme.value, true);
    if (inOverview && selected?.targets && selected.targets.length > 1) {
      const targetList = selected.targets.map(t => `${t.tmuxPane ?? t.tmuxSession}${t.codexExited ? text(' (exited)', '（已退出）') : ''}`).join(', ');
      add(text(`Panes: ${targetList}`, `窗格 ${targetList}`), theme.dim);
    }
    if (!inOverview) {
      const reliability = binding?.reliability;
      add(text('Binding: ', '归属 ') + (binding?.source ? bindingLabel(binding.source) : text('unknown', '未知')) +
        (reliability ? icons.separator + bindingLabel(reliability) : ''),
        reliability && reliability !== 'verified' ? theme.warning : theme.value, true);
      if (binding?.evidence) add(bindingLabel(binding.evidence), theme.dim, true);
      if (binding?.paneId) add(text(`Main pane: ${binding.paneId}`, `主窗格 ${binding.paneId}`), theme.value, true);
      if (binding?.tuiPid) add(`Codex PID: ${binding.tuiPid}`, theme.value, true);
      if (binding?.daemonConnectionId !== undefined) add(text(`Connection: ${binding.daemonConnectionId}`, `连接 ${binding.daemonConnectionId}`), theme.value, true);
      if (historyBytes !== undefined) {
        add(text('Session log ', '会话日志 ') + formatSize(historyBytes), theme.dim);
        const log = data.collectorHealth?.rollout;
        // A new attempt keeps the previous success until it completes. Do
        // not report the gap between those timestamps as a read duration.
        if (log?.status === 'fresh' && log.lastSuccessAt && log.lastAttemptAt) {
          const elapsed = log.lastSuccessAt.getTime() - log.lastAttemptAt.getTime();
          if (elapsed >= 0) add(text('Last collection ', '上次采集耗时 ') + formatToolDuration(elapsed), theme.dim, true);
        }
      }
      if (runtime) {
        const { idleReason, renderMs, rolloutFallbackMs } = runtime.cadence;
        const state = idleReason === 'deep-idle' ? text('deep idle', '深度休眠')
          : idleReason === 'working' ? text('working', '工作中') : text('recent activity', '近期活跃');
        if (!data.windowHealth && runtime.rssBytes !== undefined) add('HUD RSS ' + formatSize(runtime.rssBytes), theme.dim);
        add(text('Cadence ', '调度 ') + state, theme.dim, runtime.rssBytes !== undefined);
        add(text('Refresh ', '刷新 ') + formatToolDuration(renderMs), theme.dim, true);
        add(text('Log fallback ', '日志兜底轮询 ') + formatToolDuration(rolloutFallbackMs), theme.dim, true);
      }
      if (binding?.history?.length) {
        add(text('Binding changes', '归属变更'), theme.info);
        for (const item of binding.history) {
          const age = formatCompactAge(now - item.at) + text(' ago', '前');
          add(`${age}${icons.separator}${bindingLabel(item.from)} ${icons.arrow} ${bindingLabel(item.to)}${icons.separator}${bindingLabel(item.reason)}`);
        }
      }
      const failures = !awaitingFirst && data.toolActivity?.recentFailures?.filter(item =>
        !failure || item.name !== failure.name || item.endedAtMs !== failure.endedAtMs || item.turnId !== turn?.turnId);
      if (failures && failures.length) {
        add(text('Recent failures', '近期失败记录'), theme.info);
        for (const item of failures) {
          const age = formatCompactAge(now - item.endedAtMs) + text(' ago', '前');
          const code = item.exitCode === undefined ? '' : `exit ${item.exitCode}`;
          const summary = toolDetailsMode() === 'off' ? '' : item.summary;
          add([age, item.name, summary, code, item.turnId].filter(Boolean).join(icons.separator), theme.error);
        }
      }
      if (data.session?.forkedFromId) add(text(`Forked from: ${data.session.forkedFromId}`, `派生自 ${data.session.forkedFromId}`), theme.dim);
      if (data.contextUsage?.compactCount) {
        const lastCompact = data.contextUsage.lastCompactTime
          ? text(`${icons.separator}last ${formatCompactAge(now - data.contextUsage.lastCompactTime.getTime())} ago`, `${icons.separator}上次在 ${formatCompactAge(now - data.contextUsage.lastCompactTime.getTime())}前`) : '';
        add(text(`Compacts: ${data.contextUsage.compactCount}${lastCompact}`, `上下文压缩 ${data.contextUsage.compactCount} 次${lastCompact}`), theme.dim);
      }
      const lastTurnMs = data.turnActivity?.lastTurnDurationMs;
      const ttftMs = data.turnActivity?.lastTimeToFirstTokenMs;
      const lastUsage = data.tokenUsage?.last_token_usage;
      const cacheHitPct = lastUsage?.cached_input_tokens && lastUsage.input_tokens && lastUsage.input_tokens > 0
        ? Math.min(100, Math.round((lastUsage.cached_input_tokens / lastUsage.input_tokens) * 100))
        : undefined;
      if ((lastTurnMs !== undefined && Number.isFinite(lastTurnMs)) || (ttftMs !== undefined && Number.isFinite(ttftMs)) || cacheHitPct !== undefined) {
        const perfParts = [
          lastTurnMs !== undefined && Number.isFinite(lastTurnMs) ? text(`Last turn: ${formatCompactAge(lastTurnMs)}`, `上回合 ${formatCompactAge(lastTurnMs)}`) : '',
          ttftMs !== undefined && Number.isFinite(ttftMs) ? `TTFT: ${ttftMs < 1000 ? Math.round(ttftMs) + 'ms' : (ttftMs / 1000).toFixed(1) + 's'}` : '',
          cacheHitPct !== undefined ? text(`Cache hit: ${cacheHitPct}%`, `缓存命中 ${cacheHitPct}%`) : '',
        ].filter(Boolean);
        if (perfParts.length) add(perfParts.join(icons.separator), theme.dim);
      }
      const byType = data.toolActivity?.callsByType;
      if (byType) {
        const topTools = Object.entries(byType)
          .filter(([, count]) => count > 0)
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .slice(0, 5)
          .map(([name, count]) => `${sanitizeTerminalText(name)} ${icons.multiply}${count}`);
        if (topTools.length) add(text('Top tools: ', '常用工具 ') + topTools.join(icons.separator), theme.dim);
      }
      if (data.planProgress && data.planProgress.totalSteps > 0) {
        add(text(`Plan: ${data.planProgress.completedSteps}/${data.planProgress.totalSteps} steps (P to browse)`, `计划 ${data.planProgress.completedSteps}/${data.planProgress.totalSteps} 步（按 P 查看）`), theme.dim);
      }
    }
    add(text('Directory: ', '目录 ') + (inOverview ? selected?.cwd ?? text('unknown', '未知') : data.project.cwd));
    if (session?.rolloutPath) add(text(`Rollout: ${session.rolloutPath}`, `日志 ${session.rolloutPath}`));
    if (selected?.label) add(text('Label ', '标签 ') + selected.label);
    const branch = !awaitingFirst && sessionBranch(selected?.initialBranch);
    if (branch) add(text('Branch at start ', '启动时分支 ') + branch, theme.gitBranch);
    const title = !awaitingFirst && sessionTitle(session?.title);
    if (title && title !== selected?.label) add(text(`Title: ${title}`, `标题 ${title}`), theme.dim);
  }

  if (collectors.length > problems.length) add(text('Collectors on this HUD', '本 HUD 的采集器'), theme.dim);
  for (const [name, health] of collectors) {
    if (health.status === 'error' || health.status === 'stale') continue;
    add(text(`${name}: ${health.status}${age(health.lastSuccessAt)}`, `${COLLECTOR_LABELS[name] ?? name} ${collectorStatus[health.status]}${age(health.lastSuccessAt)}`));
    if (health.errorSummary) add(text(`Reason: ${health.errorSummary}`, `原因 ${health.errorSummary}`), theme.value, true);
  }
  if (!collectors.length) add(text('Collectors on this HUD: unavailable', '暂无采集器状态'), theme.dim);
  if (showBacklog && !data.pendingBytes && historyBytes === undefined) add(backlog);
  const quotaMeta = [
    data.rateLimits?.plan_type ? text(`plan ${data.rateLimits.plan_type}`, `套餐 ${data.rateLimits.plan_type}`) : '',
    data.rateLimits?.credits?.balance ? text(`credits ${data.rateLimits.credits.balance}`, `余额 ${data.rateLimits.credits.balance}`) : '',
  ].filter(Boolean).join(icons.separator);
  if (data.rateLimitsSource === 'native footer') add(text('No current allowance in logs', '日志中暂无有效额度窗口'), theme.dim);
  add(quotaMeta ? `${quotaFreshness(data, now)}${icons.separator}${quotaMeta}` : quotaFreshness(data, now));
  const expired = [data.rateLimits?.primary, data.rateLimits?.secondary]
    .filter(window => window != null && isExpiredWindow(window, now));
  if (expired.length) add(text(`Expired readings hidden${icons.separator}waiting for new data`, '已隐藏过期额度，等待新读数'), theme.dim);
  for (const window of liveWindows(data.rateLimits, now)) {
    if (!window.window_minutes) continue;
    const projection = data.quotaProjections?.[window.window_minutes];
    const forecast = exhaustionForecast(window, data.quotaProjections, now);
    if (forecast) add(forecast, theme.warning, true);
    if (!projection?.baselineMs) continue;
    const duration = formatCompactAge(projection.baselineMs);
    const label = formatRateWindow(window.window_minutes);
    add(text(`${label} estimate based on ${duration} of usage`, `${label} 预测依据为最近 ${duration} 的用量`), theme.dim);
  }
  if (!needsDoctor) add(doctor, theme.info);
  if (data.configSources?.length) {
    add(text(`Settings on this HUD${icons.separator}source`, '本 HUD 设置及来源'), theme.info);
    for (const { key, source, value } of data.configSources) {
      const setting = value !== undefined && key !== 'label' && key !== 'pinned' ? '=' + settingWord(value) : '';
      add(`${settingWord(key)}${setting} (${settingWord(source)})`, theme.value, true);
    }
  }
  add(text('Esc then r to rename this HUD', '按 Esc 返回后按 r 重命名当前 HUD'), theme.dim);
  add(text('Share a redacted report', '导出脱敏诊断') + `${icons.separator}codex-hud --doctor --share`, theme.dim);
  return renderPagedRows(settled ? text('Resolved', '待办已解决') : title, 'i', lines, data.inspectionPage ?? 0, width, maxLines,
    { panel, inlineNavigation: maxLines <= 4, shortTitle: settled ? text('Done', '已解决') : text('Info', '信息') });
}
