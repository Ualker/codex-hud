import { frameStats } from '../utils/refresh-metrics.js';
import { formatCompactAge } from '../utils/format-age.js';
import type { Terminal } from '../panel/host.js';
import { panelChrome, panelKeyBar, type PanelTab } from './panel-chrome.js';
/**
 * Main renderer module
 * Phase 3: Updated to use new LayoutConfig system
 */

import type { HudData, RenderOptions, LayoutConfig, LayoutMode, SessionOverviewItem } from '../types.js';
import { text } from './locale.js';
import { renderHud } from './header.js';
import { bindingLabel } from './inspection.js';
import { hasQuotaStop, renderCompactAlerts } from './lines/quota-line.js';
import { compactHeaderControls, fitNotice, markHiddenRows, wrapOverlayText } from './viewport.js';
import type { MouseControl } from '../utils/mouse-input.js';
import {
  advanceSpinnerFrame,
  colors,
  padEnd,
  sanitizeTerminalText,
  terminalStyle,
  visualLength,
  truncateAnsi,
} from './colors.js';

// ANSI escape codes for cursor/screen control
const CURSOR_HOME = '\x1b[H';
const CLEAR_SCREEN = '\x1b[2J';
const CLEAR_LINE = '\x1b[2K';
const CLEAR_SCROLLBACK = '\x1b[3J';
const HIDE_CURSOR = '\x1b[?25l';
const SHOW_CURSOR = '\x1b[?25h';
// DEC 2026 synchronized output prevents mid-frame flicker over tmux/SSH.
const SYNC_START = '\x1b[?2026h';
const SYNC_END = '\x1b[?2026l';
const SPINNER_MIN_INTERVAL_MS = 350;
let lastSpinnerAdvanceMs = Number.NEGATIVE_INFINITY;
// X10 button reporting plus SGR encoding. With reporting on, tmux's root
// WheelUpPane binding sees `mouse_any_flag` and hands wheel and click events
// to the pane (`send-keys -M`) instead of entering copy-mode — which froze
// the view on its last frame, indistinguishable from a dead HUD. The events
// activate the displayed header controls and navigate lists or overlay pages.
const MOUSE_ON = '\x1b[?2004h\x1b[?1000h\x1b[?1006h\x1b[?1004h';
const MOUSE_OFF = '\x1b[?2004l\x1b[?1004l\x1b[?1006l\x1b[?1000l';

interface Screen {
  width: number;
  height: number;
  tty: boolean;
  lines: string[];
}
let lastStdoutFrame: Screen | null = null;
let hasEverRendered = false;
// The hint is the only on-screen record of the hotkeys, so it must describe
// the binding this session actually has. It used to teach only the clunky
// path (focus the pane first) even when the wrapper had installed a global
// toggle that works from the Codex pane.
const toggle = process.env.CODEX_HUD_TOGGLE_KEY || 'Ctrl+T';
const STATUS_HINT = text(`[view] [?] help · ${toggle} view · t tools · d details · r rename · i info`,
  `[view] [?] 帮助 · ${toggle} 切换 · t 工具 · d 详情 · r 改名 · i 信息`);
const OVERVIEW_HINT = text('[view] [?] help · / search · j/k select · Enter open · p pin · i info',
  '[view] [?] 帮助 · / 搜索 · j/k 选择 · Enter 打开 · p 置顶 · i 信息');
const SELF_HINT = text('[view] [?] · Enter single session · / search · j/k select · i info',
  '[view] [?] · Enter 单会话 · / 搜索 · j/k 选择 · i 信息');
let headerButtons: { start: number; width: number; hasHelp: boolean } | undefined;
let peerButton: { row: number; start: number; width: number } | undefined;
type OverviewTarget = Pick<SessionOverviewItem, 'id' | 'tmuxSession' | 'tmuxPane'>;
const paintedOverviewRows = new Map<number, OverviewTarget>();
const paintedHistoryRows = new Map<number, { index: number; width: number }>();
let selectedRow: number | undefined;
let pageChrome: ReturnType<typeof panelChrome> | undefined;

/** Mouse row numbers are one-based, like SGR mouse reports. */
export function displayedOverviewRowAt(row: number): OverviewTarget | undefined {
  return paintedOverviewRows.get(row);
}

export function displayedOverviewRow(): OverviewTarget | undefined {
  return selectedRow === undefined ? undefined : displayedOverviewRowAt(selectedRow);
}

export function headerControlAt(column: number, row: number): MouseControl | null {
  const action = pageChrome?.hit(column, row);
  if (action) return action;
  if (peerButton?.row === row && column >= peerButton.start && column < peerButton.start + peerButton.width) {
    return 'attention';
  }
  if (row === 1 && headerButtons) {
    const offset = column - headerButtons.start;
    if (offset >= 0 && offset < '[view]'.length) return 'view';
    if (headerButtons.hasHelp && offset >= 7 && offset < 10) return 'help';
  }
  const entry = paintedHistoryRows.get(row);
  return entry && column > 0 && column <= entry.width ? { historyIndex: entry.index } : null;
}

/** True when a click lands on the non-button hint area of row 1 (not an overview row). */
export function isHeaderHintAt(column: number, row: number): boolean {
  if (row !== 1 || !headerButtons) return false;
  const offset = column - headerButtons.start;
  return offset >= 0 && offset < headerButtons.width && headerControlAt(column, row) === null;
}
// After the initial teaching hint expires, only the two buttons need space.
const STATUS_HINT_VISIBLE_MS = 5 * 60_000;
const RENDERER_LOADED_AT = Date.now();
// Once the initial window closes the hint is the only record of the hotkeys,
// so interacting with the pane brings it back instead of leaving the keys
// undiscoverable for the rest of the session.
const STATUS_HINT_RECALL_MS = 5000;
let statusHintUntilMs = 0;

export function revealStatusHint(nowMs: number = Date.now()): void {
  statusHintUntilMs = nowMs + STATUS_HINT_RECALL_MS;
}

function statusHintVisible(): boolean {
  const now = Date.now();
  return (
    now - RENDERER_LOADED_AT < STATUS_HINT_VISIBLE_MS ||
    now < statusHintUntilMs
  );
}

/**
 * Drop the cached frame so the next renderToStdout call repaints from a clean
 * screen (used after a terminal resize). Scrollback clearing remains a
 * first-render-only behavior.
 */
export function invalidateRenderedFrame(): void {
  lastStdoutFrame = null;
  pageChrome = undefined;
  headerButtons = undefined;
  peerButton = undefined;
  paintedOverviewRows.clear();
  paintedHistoryRows.clear();
  selectedRow = undefined;
}

/**
 * Paint a minimal frame that depends on no collected data.
 *
 * A render that throws used to leave the last good frame on screen, and with
 * CODEX_HUD_LOG_FILE unset by default the failure reached neither the pane nor
 * the disk. A frozen HUD is indistinguishable from an idle session, so the one
 * thing the failure path must do is look broken.
 */
export function renderFallbackFrame(summary: string, terminal?: Terminal): void {
  invalidateRenderedFrame();
  try {
    const width = terminal?.columns ?? getTerminalWidth();
    const height = terminal?.rows ?? Math.max(1, getTerminalHeight());
    const icon = terminalStyle.ascii ? '!' : '⚠';
    const safeSummary = sanitizeTerminalText(summary);
    const message = truncateAnsi(
      colors.red(`${icon} ${text('HUD display error · retrying', 'HUD 显示异常 · 正在重试')} · ${safeSummary}`),
      width
    );
    let frameOut = SYNC_START + CURSOR_HOME;
    for (let i = 0; i < height; i++) {
      frameOut += CLEAR_LINE + (i === 0 ? message : '') + (i < height - 1 ? '\n' : '');
    }
    frameOut += SYNC_END;
    (terminal ?? process.stdout).write(frameOut);
    frameStats.paintedRows += height;
  } catch {
    // The fallback itself must never throw; a stale frame beats a dead pane.
  }
}

/** Reflow the one-line layout around feedback, without changing height demand
 * or silently truncating a required action. Narrower controls are temporary. */
function fitSingleNotice(data: HudData, options: RenderOptions, original: string, notice: string): {
  line: string; controls: string;
} | undefined {
  const buttons = compactHeaderControls(options.width);
  const originalWidth = visualLength(original);
  for (const controls of new Set([buttons, ...(buttons ? ['[view]', ''] : [])])) {
    const available = options.width - (controls ? controls.length + 1 : 0);
    const room = Math.max(10, Math.floor(available / 3), available - originalWidth - 1);
    const feedback = fitNotice(notice, room, data.uiNoticeShort);
    const budget = available - visualLength(feedback) - 1;
    if (budget < 1) continue;
    const alert = renderCompactAlerts(data, budget);
    if (alert?.includes('…')) continue;
    const line = originalWidth <= budget ? original : renderHud(data, {
      ...options, width: budget, reservedRow1Width: 0, measure: undefined,
    })[0];
    if (!line || visualLength(line) > budget) continue;
    return { line: line + ' ' + colors.dim(feedback), controls };
  }
  return undefined;
}

function applyStatusHint(lines: string[], width: number, height: number, hint: string, notice: string | null,
  summaryRow?: number, short?: string): string[] {
  headerButtons = undefined;
  if (!hint || lines.length === 0 || width <= 0) {
    return lines;
  }

  const firstLine = lines[0] ?? '';
  const controls = hint === '[view]' ? hint : compactHeaderControls(width);
  if (!controls) return lines;
  const room = width - visualLength(firstLine) - 1;
  const action = hint === SELF_HINT ? text('[view] [?] · Enter single session', '[view] [?] · Enter 单会话') : controls;
  let shownHint = !notice && visualLength(hint) <= room ? hint :
    !notice && visualLength(action) <= room ? action : controls;
  const nextLines = [...lines];
  // Transient feedback must not erase the access badge or a jump target.
  // Use an empty row first, otherwise use spare cells on the shortest row.
  if (notice) {
    if (lines.length < height) {
      nextLines.push(colors.dim(fitNotice(notice, width, short)));
    } else {
      const free = lines.map((line, index) => width - visualLength(line) - 2 - (index === 0 ? controls.length + 1 : 0));
      const room = Math.max(...free);
      const row = free.indexOf(room);
      if (room < visualLength(notice) && summaryRow !== undefined && summaryRow < nextLines.length) {
        const budget = width - (summaryRow === 0 ? controls.length + 1 : 0);
        nextLines[summaryRow] = colors.dim(fitNotice(notice, budget, short));
      } else if (short && room + 1 < visualLength(short) && visualLength(firstLine + ' ' + short) <= width) {
        nextLines[0] += ' ' + colors.dim(short);
        shownHint = visualLength(nextLines[0]) + 7 <= width ? '[view]' : '';
      } else if (room >= 4) {
        const fitted = fitNotice(notice, room + 1, short);
        nextLines[row] += (visualLength(fitted) > room ? ' ' : '  ') + colors.dim(fitted);
      }
    }
  }
  const statusLen = visualLength(shownHint);
  if (shownHint && visualLength(nextLines[0]) + 1 + statusLen <= width) {
    headerButtons = { start: width - statusLen + 1, width: statusLen, hasHelp: shownHint.startsWith('[view] [?]') };
    const buttons = shownHint.startsWith('[view] [?]') ? '[view] [?]' : '[view]';
    nextLines[0] = padEnd(nextLines[0], width - statusLen) + colors.bold(buttons) +
      (shownHint.length > buttons.length ? colors.dim(shownHint.slice(buttons.length)) : '');
  }
  return nextLines;
}

/**
 * Get terminal width
 */
export function getTerminalWidth(): number {
  const stdoutColumns = process.stdout.columns;
  if (Number.isFinite(stdoutColumns) && stdoutColumns > 0) {
    return stdoutColumns;
  }
  const envColumns = process.env.COLUMNS ? Number(process.env.COLUMNS) : NaN;
  if (Number.isFinite(envColumns) && envColumns > 0) {
    return envColumns;
  }
  return 80;
}

/**
 * Get terminal height
 */
export function getTerminalHeight(): number {
  const stdoutRows = process.stdout.rows;
  if (Number.isFinite(stdoutRows) && stdoutRows > 0) {
    return stdoutRows;
  }
  const envLines = process.env.LINES ? Number(process.env.LINES) : NaN;
  if (Number.isFinite(envLines) && envLines > 0) {
    return envLines;
  }
  return 24;
}

/**
 * Respect terminal height by trimming lines and adding a truncation indicator when necessary
 */
export function fitLinesToViewport(
  lines: string[],
  maxLines: number,
  width: number
): string[] {
  if (maxLines <= 0) {
    return [];
  }

  if (lines.length <= maxLines) {
    return lines;
  }

  const limited = lines.slice(0, maxLines);
  limited[maxLines - 1] = markHiddenRows(limited[maxLines - 1], lines.length - maxLines, width);
  return limited;
}

function truncateLines(lines: string[], width: number): string[] {
  if (width <= 0) {
    return [];
  }
  return lines.map((line) => truncateAnsi(line, width));
}

/**
 * Create default layout config based on terminal size
 */
function createDefaultLayout(width: number, height: number): LayoutConfig {
  const mode: LayoutMode = height <= 1 ? 'compact' : 'expanded';
  
  return {
    mode,
    showSeparators: false,
    showDuration: true,
    showContextBreakdown: mode === 'expanded',
    barWidth: Math.min(12, Math.floor(width / 10)),
  };
}

/**
 * Cleanup the renderer
 * Restores terminal state
 */
export function cleanupRenderer(): void {
  // Stop mouse reporting before the shell gets the terminal back, then show
  // the cursor.
  process.stdout.write(MOUSE_OFF + SHOW_CURSOR);

  // Clear screen
  process.stdout.write(CLEAR_SCREEN + CURSOR_HOME);
}

/** Ask the terminal to report mouse clicks and wheel motion to stdin. */
export function enableMouseReporting(terminal?: Terminal): void {
  if (terminal || process.stdout.isTTY) {
    (terminal ?? process.stdout).write(MOUSE_ON);
  }
}

export interface RenderedFrame {
  /** Rows the layout renders when nothing is compressed away. */
  wantedRows: number;
  /** Rows the pane currently has. */
  height: number;
}

/** Paint changed rows on a terminal and emit complete frames to pipes. */
export interface PanelView {
  terminal: Terminal;
  tab: PanelTab;
  waiting?: import('../panel/transition.js').PendingPanel;
  preview?: import('./preview.js').FooterPreview;
  details?: string[];
  page: number;
}

export function renderToStdout(data: HudData, panel?: PanelView): RenderedFrame {
  const width = panel?.terminal.columns ?? getTerminalWidth();
  const height = panel?.terminal.rows ?? getTerminalHeight();
  if (panel?.waiting) {
    const elapsed = Math.max(0, Date.now() - panel.waiting.since);
    const slow = elapsed >= 10_000;
    const reason = panel.waiting.reason;
    const hint = reason === 'copy-mode' ? text('Copy mode · close the panel, leave copy mode and reopen.', '复制模式中。关闭面板，退出复制模式后重试。')
      : reason === 'capture-timeout' ? text('Screen check timed out. Press r to retry.', '读取窗格超时，按 r 重试。')
      : reason === 'capture-failed' || reason === 'pane-changed' ? text('Cannot confirm this pane. Press r to retry.', '无法核验窗格，按 r 重试。')
      : data.bindingInfo?.error ? text('Session check failed. Press r to retry.', '会话核验失败，按 r 重试。')
      : data.bindingInfo?.waitingReason ? bindingLabel(data.bindingInfo.waitingReason)
      : text('Waiting for the current Codex thread. Previous details are hidden.', '正在确认 Codex 当前会话，已隐藏上个会话的详情。');
    const body = wrapOverlayText(hint, width);
    if (slow) body.push(...wrapOverlayText(text('Still waiting. Check codex-hud --doctor if this persists.',
      '等待时间较长。若持续如此，请运行 codex-hud --doctor。'), width));
    const actions = width < 28 ? text('r retry  Esc close', 'r 重试 Esc 关闭') : text('r  Check again    Esc  Close', 'r  重新检查    Esc  关闭');
    const lines = [
      ...(height >= 3 ? [colors.bold(text('Syncing session', '正在同步会话') + '  ' + formatCompactAge(elapsed))] : []),
      ...body.slice(0, Math.max(1, height - 2)),
      ...(height >= 2 ? [colors.dim(actions)] : []),
    ];
    return paintRows(truncateLines(lines, width), width, height, height, lines.length, false, panel);
  }
  pageChrome = panel && panelChrome(data, width, height, panel.tab, panel.preview);
  const top = pageChrome?.top.length ?? 0;
  const layout = createDefaultLayout(width, height);
  const clearScrollback = !panel && process.env.CODEX_HUD_CLEAR_SCROLLBACK === '1';
  
  const maxLines = Math.max(1, height - top - (pageChrome?.bottom.length ?? 0));
  const overlayOpen = Boolean(panel?.preview || data.helpVisible || data.inspectionVisible || data.sessionHistory ||
    data.agentPage !== undefined || data.planPage !== undefined);
  const hintVisible = statusHintVisible();
  const activeHint = overlayOpen ? compactHeaderControls(width)
    : data.displayMode === 'overview' ? OVERVIEW_HINT : STATUS_HINT;
  let hint = panel || data.labelDraft !== undefined || data.overviewSearching ? '' : hintVisible ? activeHint : compactHeaderControls(width);
  // A selected task, pane address and compact action/quota cells need at
  // least 25 columns together. A two-line pane can put feedback on the quota row.
  if (hint && !overlayOpen && data.displayMode === 'overview' &&
      (maxLines === 1 || (maxLines === 2 && data.uiNoticeShort)) && hasQuotaStop(data.rateLimits, Date.now())) {
    const extra = maxLines === 1 && data.uiNoticeShort ? visualLength(data.uiNoticeShort) + 1 : 0;
    const spare = width - 25 - (width >= 25 + extra ? extra : 0);
    if (spare < 11) hint = spare >= 7 ? '[view]' : '';
  } else if (hint && !overlayOpen && data.displayMode !== 'overview' && maxLines === 1 && width < 48 &&
      hasQuotaStop(data.rateLimits, Date.now())) {
    // A spend cap can coexist with both exhausted windows. Yield controls
    // before clipping the last warning, even without a transient notice.
    const fits = (controls: string) => !renderCompactAlerts(data, width - controls.length - 1)?.includes('…');
    if (!fits(compactHeaderControls(width))) hint = fits('[view]') ? '[view]' : '';
  }
  const options: RenderOptions = {
    measure: { wantedRows: 0 },
    width,
    showDetails: true,
    layout,
    // The layout compresses low-signal rows to this budget; the viewport fit
    // below stays as a backstop for the cases it cannot compress away.
    maxLines,
    // The hint is appended to row 1 below; the layout must not fill those
    // columns while it is on screen.
    reservedRow1Width: hint ? visualLength(hint) + 1 : 0,
  };

  // Throttle spinner advancement under event bursts while staying responsive
  // on normal ticks; deterministic fixtures with frozen Date.now keep frame 0.
  const nowMs = Date.now();
  if (lastSpinnerAdvanceMs === Number.NEGATIVE_INFINITY) {
    lastSpinnerAdvanceMs = nowMs;
  } else if (nowMs < lastSpinnerAdvanceMs || nowMs - lastSpinnerAdvanceMs >= SPINNER_MIN_INTERVAL_MS) {
    advanceSpinnerFrame();
    lastSpinnerAdvanceMs = nowMs;
  }
  if (panel) options.panel = true;
  const current = panel?.tab === 'current' && !overlayOpen && data.labelDraft === undefined;
  const extra = current && !data.focusMode ? panel.details : undefined;
  if (current) data = { ...data, panelIdentity: extra?.length ? 'native' : 'session' };
  const prepared = panel?.preview?.render(width, maxLines) ?? renderHud(data, options);
  if (extra?.length) {
    // Keep the section title with the first detail, including in a short popup.
    if (maxLines > 1) {
      const remaining = maxLines - prepared.length % maxLines;
      if (remaining >= 3 && remaining < maxLines) prepared.push('');
      if (remaining !== 1) prepared.push(colors.bold(text('Codex details', 'Codex 详情')));
    }
    prepared.push(...extra);
  }
  // Collector errors and other uncompressible rows must remain reachable
  // while the native details are missing or waiting for a verified binding.
  if (panel && current) {
    const pageCount = Math.max(1, Math.ceil(prepared.length / maxLines));
    const page = ((panel.page % pageCount) + pageCount) % pageCount;
    panel.page = page;
    const first = page * maxLines;
    if (pageCount > 1 && pageChrome?.bottom.length) {
      pageChrome.bottom[0] = panelKeyBar(data, panel.tab, width, (page + 1) + '/' + pageCount);
    }
    if (pageCount > 1) prepared.splice(0, prepared.length, ...prepared.slice(first, first + maxLines));
    if (first) delete options.measure?.peerSummaryRow;
  }
  const fitted = fitLinesToViewport(prepared, maxLines, width);
  if (hint === OVERVIEW_HINT && options.measure?.overviewRows?.some(row =>
    row.selected && row.session.id === data.overviewSelfSessionId && row.line < fitted.length)) {
    hint = SELF_HINT;
  }
  const { peerSummaryRow: peerRow, peerSummaryColumn = 0, peerSummaryWidth: peerWidth } = options.measure!;
  peerButton = peerRow !== undefined && peerWidth && peerRow < fitted.length && fitted[peerRow] === prepared[peerRow]
    ? { row: peerRow + top + 1, start: peerSummaryColumn + 1, width: peerWidth } : undefined;
  // The one/two-row overview composes notices with the target and quota itself.
  const notice = options.measure?.overviewNoticeHandled ? null : data.uiNotice ?? null;
  const feedback = !panel && maxLines === 1 && notice && !overlayOpen && !data.overviewSearching && data.labelDraft === undefined
    ? fitSingleNotice(data, options, fitted[0] ?? '', notice) : undefined;
  const lines = truncateLines(
    feedback ? applyStatusHint([feedback.line], width, maxLines, feedback.controls, null)
      : applyStatusHint(fitted, width, maxLines, hint, notice, options.measure?.overviewSummaryRow, data.uiNoticeShort),
    width
  );
  if (pageChrome) {
    headerButtons = undefined;
    if (notice && !options.measure?.overviewNoticeHandled) {
      const feedback = colors.dim(fitNotice(notice, width, data.uiNoticeShort));
      if (lines.length < maxLines) lines.push(feedback);
      else if (pageChrome.bottom.length) pageChrome.bottom[0] = feedback;
    }
    lines.unshift(...pageChrome.top);
    if (pageChrome.bottom.length) {
      while (lines.length < height - pageChrome.bottom.length) lines.push('');
      lines.push(...pageChrome.bottom);
    }
  }
  // Only the layout knows which columns identify a row. A clipped project or
  // a blank group marker can still precede a fully visible title and target.
  paintedOverviewRows.clear();
  paintedHistoryRows.clear();
  selectedRow = undefined;
  for (const { line, index } of options.measure?.historyRows ?? []) {
    if (line >= fitted.length || fitted[line] !== prepared[line]) continue;
    paintedHistoryRows.set(top + line + 1, { index, width: visualLength(fitted[line]) });
  }
  for (const { session, line, selected } of options.measure?.overviewRows ?? []) {
    if (line >= fitted.length || fitted[line] !== prepared[line]) continue;
    paintedOverviewRows.set(top + line + 1, { id: session.id, tmuxSession: session.tmuxSession,
      ...(session.tmuxPane ? { tmuxPane: session.tmuxPane } : {}) });
    if (selected) selectedRow = top + line + 1;
  }
  // Report the space required by this frame without a second render.
  return paintRows(lines, width, height, maxLines, options.measure?.wantedRows ?? lines.length, clearScrollback, panel);
}

function paintRows(lines: string[], width: number, height: number, maxLines: number,
  wantedRows: number, clearScrollback: boolean, panel?: PanelView) {
  const rendered: RenderedFrame = { wantedRows, height };

  const tty = Boolean(panel || process.stdout.isTTY);
  const previous = lastStdoutFrame;
  const clear = !previous || previous.width !== width || previous.height !== height || previous.tty !== tty;
  if (!clear && previous.lines.length === lines.length && lines.every((line, i) => line === previous.lines[i])) {
    frameStats.skippedFrames++;
    return rendered;
  }

  let frameOut = SYNC_START;
  let updatedRows = 0;
  if (!hasEverRendered && clearScrollback) frameOut += CLEAR_SCROLLBACK;
  if (clear) frameOut += HIDE_CURSOR + CLEAR_SCREEN;
  if (tty) {
    // Absolute row addresses keep an unexpectedly wide glyph from moving
    // following rows. Disable right-edge wrapping only during this write.
    frameOut += '\x1b[?7l';
    const rows = clear ? lines.length : Math.max(previous.lines.length, lines.length);
    for (let i = 0; i < rows; i++) {
      const line = lines[i] ?? '';
      if (!clear && line === (previous.lines[i] ?? '')) continue;
      updatedRows++;
      frameOut += `\x1b[${i + 1};1H` + CLEAR_LINE + line;
    }
    frameOut += '\x1b[?7h';
  } else {
    // Pipe consumers need a complete, independently decodable snapshot.
    updatedRows = maxLines;
    frameOut += CURSOR_HOME;
    for (let i = 0; i < maxLines; i++) {
      frameOut += CLEAR_LINE + (lines[i] ?? '') + (i < maxLines - 1 ? '\n' : '');
    }
  }
  (panel?.terminal ?? process.stdout).write(frameOut + SYNC_END);
  frameStats.paintedRows += updatedRows;
  hasEverRendered = true;
  lastStdoutFrame = { width, height, tty, lines };
  return rendered;
}
