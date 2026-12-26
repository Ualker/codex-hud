import { text } from '../locale.js';
import type { HudData, RateLimitWindow } from '../../types.js';
import { isExpiredWindow, liveWindows, rateLimitAlertKind, windowObservedAtMs } from '../../collectors/rate-limit-windows.js';
import { formatCompactAge, formatCompoundDuration } from '../../utils/format-age.js';
import { colors, icons, inlineSeparator, theme, truncateAnsi, visualLength } from '../colors.js';

export function formatRateWindow(windowMinutes: number | undefined): string {
  if (!windowMinutes || windowMinutes <= 0) {
    return text('limit', '额度');
  }
  if (windowMinutes % 1440 === 0) {
    return `${windowMinutes / 1440}d`;
  }
  if (windowMinutes % 60 === 0) {
    return `${windowMinutes / 60}h`;
  }
  return `${windowMinutes}m`;
}

/**
 * Under a day out, the question is "how long until I can work again", not
 * "what time is it then" — measured live at 100% used with the reset that
 * same morning, the absolute form left the subtraction to the user. Beyond a
 * day the absolute moment reads better for planning, so it stays.
 */
const RESET_RELATIVE_WINDOW_MS = 24 * 60 * 60 * 1000;

function formatResetTime(
  epochSeconds: number | undefined,
  windowMinutes: number | undefined,
  nowMs: number
): string | null {
  if (!epochSeconds || !Number.isFinite(epochSeconds)) {
    return null;
  }
  const date = new Date(epochSeconds * 1000);
  if (!Number.isFinite(date.getTime())) {
    return null;
  }
  const untilMs = date.getTime() - nowMs;
  if (untilMs > 0 && untilMs < RESET_RELATIVE_WINDOW_MS) {
    return text(`in ${formatCompoundDuration(untilMs)}`, `${formatCompoundDuration(untilMs)} 后`);
  }
  return windowMinutes && windowMinutes >= 1440
    ? date.toLocaleString([], {
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      })
    : date.toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      });
}

/** Below this the quota is not a warning; it is still a number worth having. */
const RATE_LIMIT_PRESSURE_PERCENT = 70;

/**
 * Below this the projection stays quiet: early in a window the slope is a
 * guess about a distant problem, and a standing forecast next to a small
 * number reads as noise. From half-spent onward it is the difference between
 * pacing and hitting the wall — measured on this account, ~24%/day exhausted
 * the window four days before its reset, both times with no warning.
 */
const PROJECTION_MIN_PERCENT = 50;

/**
 * A baseline this long makes the slope trustworthy on its own, whatever the
 * level: the percentage gate guards against a guess from minutes of data,
 * not against a low number. Measured live, the weekly window sat at 38%
 * with 47 hours behind the pace — a pace that emptied it a day and a half
 * before its reset — and the gate held that forecast for another sixteen
 * hours. The 5h window never reaches a day, so for it the gate is unchanged.
 */
const PROJECTION_MIN_BASELINE_MS = 24 * 60 * 60 * 1000;

/** Same threshold as the reset countdown: under a day, say how long. */
function formatExhaustionEta(exhaustsAtMs: number, nowMs: number): string {
  const untilMs = exhaustsAtMs - nowMs;
  if (untilMs < RESET_RELATIVE_WINDOW_MS) {
    return text(`in ${formatCompoundDuration(untilMs)}`, `${formatCompoundDuration(untilMs)} 后`);
  }
  return `~${new Date(exhaustsAtMs).toLocaleString([], {
    month: '2-digit',
    day: '2-digit',
  })}`;
}

function exhaustedWindows(limits: HudData['rateLimits'], now: number): RateLimitWindow[] {
  return [limits?.primary, limits?.secondary].filter((window): window is RateLimitWindow =>
    window != null && (window.used_percent ?? 0) >= 100 && !isExpiredWindow(window, now));
}

/** A zero gauge deserves a visible row even without a provider alert. The
 * notification hook still waits for explicit exhaustion evidence. */
export function hasQuotaStop(limits: HudData['rateLimits'], now: number): boolean {
  return Boolean(limits && (exhaustedWindows(limits, now).length || rateLimitAlertKind(limits, now)));
}

/** A single-row pane needs the action and exhausted quota before optional detail. */
export function renderCompactAlerts(
  data: Pick<HudData, 'rateLimits' | 'turnActivity' | 'paneFreshSession' | 'pendingQuestionCount' | 'codexExited'>,
  width: number, now = Date.now()
): string | null {
  const cells: Array<[string, string, string?]> = [];
  const phase = data.codexExited ? 'exited' : data.paneFreshSession ? undefined : data.turnActivity?.phase;
  if (phase === 'exited') {
    cells.push([theme.warning(text('Codex exited · run codex to restart', 'Codex 已退出 · 运行 codex 重启')),
      theme.warning(text('Codex exited', 'Codex 已退出')), theme.warning(text('Exit', '退出'))]);
  }
  if (phase === 'awaiting-approval') cells.push([theme.warning(text('Approval needed', '等待审批')), theme.warning(text('Approval', '审批')), theme.warning(text('Ask', '批'))]);
  if (phase === 'failed' || phase === 'interrupted' || phase === 'aborted') {
    const [short, brief] = phase === 'failed' ? [text('Failed', '失败'), text('Fail', '失败')]
      : phase === 'aborted' ? [text('Aborted', '已取消'), text('Abort', '取消')]
      : [text('Interrupted', '已中断'), text('Halt', '中断')];
    cells.push([theme.error(text(`Turn ${phase}`, '回合' + short)), theme.error(short), theme.error(brief)]);
  }
  const count = data.paneFreshSession || phase === 'exited' ? 0 : data.pendingQuestionCount ?? 0;
  if (count) cells.push([theme.warning(text(`${count} to answer`, `待答 ${count}`)), theme.warning(`Q${count}`)]);

  const limits = data.rateLimits;
  const exhausted = exhaustedWindows(limits, now);
  const windowIndex = cells.length;
  for (const window of exhausted) {
    const label = formatRateWindow(window.window_minutes);
    cells.push([theme.error(text(`${label} 0% left`, `${label} 剩余 0%`)), theme.error(`${label} 0%`)]);
  }
  const kind = rateLimitAlertKind(limits, now);
  if (limits?.spend_control_reached) cells.push([theme.error(text('spend limit reached', '已达消费上限')), theme.error(text('spend limit', '消费上限'))]);
  else if (kind === 'credits-exhausted') cells.push([theme.error(text('credits: 0', '余额 0')), theme.error(text('credits: 0', '余额 0'))]);
  else if (kind && !exhausted.length) cells.push([theme.error(text('limit reached', '额度耗尽')), theme.error(text('limit', '限额'))]);

  if (!cells.length) return null;
  const full = cells.map(([long]) => long).join(inlineSeparator());
  if (visualLength(full) <= width) return full;
  const short = cells.map(([, text]) => text).join(' ');
  if (visualLength(short) <= width) return short;
  const tiny = cells.map(([, text, brief]) => brief ?? text);
  if (exhausted.length > 1 && visualLength(tiny.join(' ')) > width) {
    const labels = exhausted.map(window => formatRateWindow(window.window_minutes));
    tiny.splice(windowIndex, exhausted.length, theme.error(labels.join('/') + ' 0%'));
  }
  if (visualLength(tiny.join(' ')) > width && phase === 'awaiting-approval') {
    tiny[0] = theme.warning(icons.pause);
  }
  // A tiny pane may fit only the marker next to pending questions and
  // exhausted windows. Never trade the last 0% for a longer status label.
  if (visualLength(tiny.join(' ')) > width && (phase === 'failed' || phase === 'aborted' || phase === 'interrupted')) {
    tiny[0] = theme.error(icons.cross);
  }
  return truncateAnsi(tiny.join(' '), width);
}

export function renderRateLimitLine(
  data: HudData,
  width: number = Number.POSITIVE_INFINITY,
  nowMs: number = Date.now(),
  options: { includeBelowPressure?: boolean; compact?: boolean } = {}
): string | null {
  const limits = data.rateLimits;
  // Last-resort signal for the degenerate snapshot codex writes once the
  // weekly window is spent: no windows, no reached flag, a zeroed credit
  // pool. Gated (inside the shared predicate) on the snapshot carrying no
  // window at all — a plan without credits would otherwise show a standing
  // false alarm beside a healthy weekly gauge.
  const alertKind = rateLimitAlertKind(limits, nowMs);
  const reached = alertKind === 'reached';
  const creditsExhausted = alertKind === 'credits-exhausted';
  const live = liveWindows(limits, nowMs);
  // A gauge that only lights up once the tank is nearly empty is not a gauge.
  // Measured on this account: the weekly window went 1% -> 48% in two days
  // while the row stayed hidden, and the previous window was last seen at 88%.
  // The caller decides whether there is a row to spare for the calm reading;
  // pressure and "reached" still render unconditionally.
  const shownWindows = options.includeBelowPressure
    ? live
    : live.filter(
        (window) =>
          (window.used_percent ?? 0) >= RATE_LIMIT_PRESSURE_PERCENT
      );
  if (
    !limits ||
    (!reached && shownWindows.length === 0 && !creditsExhausted)
  ) {
    return null;
  }

  const parts: string[] = [];
  if (limits.spend_control_reached) {
    parts.push(theme.error(text('spend limit reached', '已达消费上限')));
    if (!options.compact && data.rateLimitsObservedAt && nowMs - data.rateLimitsObservedAt.getTime() >= 5 * 60_000) {
      parts.push(colors.dim(text('awaiting refresh', '等待读数刷新')));
    }
  }
  for (const window of shownWindows) {
    const usedPercent = window.used_percent ?? 0;
    const color =
      usedPercent >= 90
        ? theme.error
        : usedPercent >= RATE_LIMIT_PRESSURE_PERCENT
          ? theme.warning
          : colors.dim;
    // Stated as what remains, the way the Codex footer (`5h 6% left`) and the
    // context gauge above it do: measured live the row read `5h limit 98%`
    // under a Ctx cell reading `63% left` and a footer reading `5h 2% left`,
    // and the reader was left to do the subtraction between three directions.
    parts.push(
      color(
        `${formatRateWindow(window.window_minutes)} ${options.compact ? '' : text('', '剩余 ')}${Math.max(0, Math.round(100 - usedPercent))}%${options.compact ? '' : text(' left', '')}`
      )
    );
    const reset = !options.compact && formatResetTime(
      window.resets_at,
      window.window_minutes,
      nowMs
    );
    if (reset) {
      parts.push(colors.dim(text(`resets ${reset}`, `${reset} 重置`)));
    }
  }
  if (reached && !limits.spend_control_reached) {
    parts.push(theme.error(text('limit reached', '额度耗尽')));
  }
  if (creditsExhausted) {
    parts.push(theme.error(text('credits: 0', '余额 0')));
  }
  // The projected exhaustions, stated only while they precede their own
  // window's reset — the only case where the pace changes what the user
  // should do — labeled by window so the 5h and weekly forecasts cannot be
  // confused, and placed last so a narrow pane truncates the forecasts
  // before the facts.
  const projections = data.quotaProjections;
  if (projections && !options.compact) {
    for (const window of shownWindows) {
      const windowMinutes = window.window_minutes;
      if (windowMinutes === undefined || !Number.isFinite(windowMinutes)) {
        continue;
      }
      const projection = projections[windowMinutes];
      if (
        !projection ||
        ((window.used_percent ?? 0) < PROJECTION_MIN_PERCENT &&
          (projection.baselineMs ?? 0) < PROJECTION_MIN_BASELINE_MS) ||
        window.resets_at === undefined ||
        !Number.isFinite(window.resets_at) ||
        projection.exhaustsAtMs >= window.resets_at * 1000 ||
        projection.exhaustsAtMs <= nowMs
      ) {
        continue;
      }
      parts.push(
        colors.dim(
          text(`${icons.arrow} ${formatRateWindow(windowMinutes)} empty ${formatExhaustionEta(projection.exhaustsAtMs, nowMs)}`, `${icons.arrow} ${formatRateWindow(windowMinutes)} 预计 ${formatExhaustionEta(projection.exhaustsAtMs, nowMs)} 用尽`)
        )
      );
    }
  }
  const line = parts.join(inlineSeparator());
  // A long primary reset must never push a secondary window or blocked credit
  // pool out of the visible part of the row. Try compact form before truncating.
  if (visualLength(line) > width && (shownWindows.length > 1 || alertKind)) {
    const urgent = renderCompactAlerts({ rateLimits: limits }, width, nowMs);
    if (urgent) return urgent;
    if (!options.compact) {
      const compact = renderRateLimitLine(data, width, nowMs, { ...options, compact: true });
      if (compact) return compact;
    }
  }
  return truncateAnsi(line, width);
}

/** The newest update may have only refreshed one of two windows. */
export function quotaFreshness(data: HudData, now = Date.now()): string {
  const ages = liveWindows(data.rateLimits, now).flatMap(window => {
    const time = windowObservedAtMs(window, data.rateLimitsObservedAt);
    return time == null ? [] : [`${formatRateWindow(window.window_minutes)} ${formatCompactAge(now - time)}${text(' ago', '前')}`];
  });
  if (!ages.length && data.rateLimitsObservedAt) ages.push(`${text('observed ', '')}${formatCompactAge(now - data.rateLimitsObservedAt.getTime())}${text(' ago', '前')}`);
  const source = data.rateLimitsSource;
  const label = source === 'session log' ? '当前会话' : source === 'account logs' ? '账号日志' : '不可用';
  return [text(`Quota: ${source ?? 'unavailable'}`, `额度来源 ${label}`), ...ages].join(' · ');
}
