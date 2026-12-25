/**
 * Main renderer module
 * Phase 3: Updated to use new LayoutConfig system
 */

import type { HudData, RenderOptions, LayoutConfig, LayoutMode, SessionOverviewItem } from '../types.js';
import { renderHud } from './header.js';
import { compactHeaderControls, markHiddenRows } from './viewport.js';
import type { MouseControl } from '../utils/mouse-input.js';
import {
  advanceSpinnerFrame,
  colors,
  padEnd,
  sanitizeTerminalText,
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

let lastStdoutFrame: string | null = null;
let hasEverRendered = false;
// The hint is the only on-screen record of the hotkeys, so it must describe
// the binding this session actually has. It used to teach only the clunky
// path (focus the pane first) even when the wrapper had installed a global
// toggle that works from the Codex pane.
const STATUS_HINT = `[view] [?] help · ${process.env.CODEX_HUD_TOGGLE_KEY || 'Ctrl+T'} view · t tools · d details · r rename · i info`;
const OVERVIEW_HINT = '[view] [?] help · / search · j/k select · Enter open · p pin · i info';
let headerButtons: { start: number; width: number; hasHelp: boolean } | undefined;
let peerButton: { row: number; start: number; width: number } | undefined;
type OverviewTarget = Pick<SessionOverviewItem, 'id' | 'tmuxSession'>;
const paintedOverviewRows = new Map<number, OverviewTarget>();
let selectedRow: number | undefined;

/** Mouse row numbers are one-based, like SGR mouse reports. */
export function displayedOverviewRowAt(row: number): OverviewTarget | undefined {
  return paintedOverviewRows.get(row);
}

export function displayedOverviewRow(): OverviewTarget | undefined {
  return selectedRow === undefined ? undefined : displayedOverviewRowAt(selectedRow);
}

export function headerControlAt(column: number, row: number): MouseControl | null {
  if (peerButton?.row === row && column >= peerButton.start && column < peerButton.start + peerButton.width) {
    return 'attention';
  }
  if (row !== 1 || !headerButtons) return null;
  const offset = column - headerButtons.start;
  if (offset >= 0 && offset < '[view]'.length) return 'view';
  if (headerButtons.hasHelp && offset >= 7 && offset < 10) return 'help';
  return null;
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
  headerButtons = undefined;
  peerButton = undefined;
  paintedOverviewRows.clear();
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
export function renderFallbackFrame(summary: string): void {
  invalidateRenderedFrame();
  try {
    const width = getTerminalWidth();
    const height = Math.max(1, getTerminalHeight());
    const icon = process.env.CODEX_HUD_ASCII === '1' ? '!' : '⚠';
    const safeSummary = sanitizeTerminalText(summary);
    const text = truncateAnsi(
      colors.red(`${icon} HUD display error · retrying · ${safeSummary}`),
      width
    );
    let frameOut = SYNC_START + CURSOR_HOME;
    for (let i = 0; i < height; i++) {
      frameOut += CLEAR_LINE + (i === 0 ? text : '') + (i < height - 1 ? '\n' : '');
    }
    frameOut += SYNC_END;
    process.stdout.write(frameOut);
  } catch {
    // The fallback itself must never throw; a stale frame beats a dead pane.
  }
}

/** Keep the selected setting visible when its full label would be clipped. */
function fitNotice(notice: string, width: number): string {
  const short = notice.split(' · ')[0];
  if (visualLength(notice) <= width) return notice;
  if (visualLength(short) <= width) return short;
  const compact = short.replace(/^Tool text: /, 't ').replace(/^History\/info: /, 'd ').replace(/^Layout: /, 'c ');
  return truncateAnsi(compact, width);
}

function applyStatusHint(lines: string[], width: number, height: number, hint: string, notice: string | null,
  summaryRow?: number): string[] {
  headerButtons = undefined;
  if (!hint || lines.length === 0 || width <= 0) {
    return lines;
  }

  const firstLine = lines[0] ?? '';
  const controls = compactHeaderControls(width);
  if (!controls) return lines;
  const shownHint = !notice && visualLength(firstLine) + 1 + visualLength(hint) <= width ? hint : controls;
  const status = colors.dim(shownHint);
  const statusLen = visualLength(status);
  const nextLines = [...lines];
  // Transient feedback must not erase the access badge or a jump target.
  // Use an empty row first, otherwise use spare cells on the shortest row.
  if (notice) {
    if (lines.length < height) {
      nextLines.push(colors.dim(fitNotice(notice, width)));
    } else {
      const free = lines.map((line, index) => width - visualLength(line) - 2 - (index === 0 ? statusLen + 1 : 0));
      const room = Math.max(...free);
      const row = free.indexOf(room);
      if (room < visualLength(notice) && summaryRow !== undefined && summaryRow < nextLines.length) {
        const budget = width - (summaryRow === 0 ? statusLen + 1 : 0);
        nextLines[summaryRow] = colors.dim(fitNotice(notice, budget));
      } else if (room >= 4) {
        const fitted = fitNotice(notice, room + 1);
        nextLines[row] += (visualLength(fitted) > room ? ' ' : '  ') + colors.dim(fitted);
      }
    }
  }
  if (visualLength(nextLines[0]) + 1 + statusLen <= width) {
    headerButtons = { start: width - statusLen + 1, width: statusLen, hasHelp: shownHint.startsWith('[view] [?]') };
    nextLines[0] = padEnd(nextLines[0], width - statusLen) + status;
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
export function enableMouseReporting(): void {
  if (process.stdout.isTTY) {
    process.stdout.write(MOUSE_ON);
  }
}

export interface RenderedFrame {
  /** Rows the layout renders when nothing is compressed away. */
  wantedRows: number;
  /** Rows the pane currently has. */
  height: number;
}

/**
 * Output HUD to stdout without screen control
 * Used when running in a tmux pane
 */
export function renderToStdout(data: HudData): RenderedFrame {
  const width = getTerminalWidth();
  const height = getTerminalHeight();
  const layout = createDefaultLayout(width, height);
  const clearScrollback = process.env.CODEX_HUD_CLEAR_SCROLLBACK === '1';
  
  const maxLines = Math.max(1, height);
  const overlayOpen = Boolean(data.helpVisible || data.inspectionVisible || data.agentPage !== undefined || data.planPage !== undefined);
  const hintVisible = statusHintVisible();
  const activeHint = overlayOpen ? compactHeaderControls(width)
    : data.displayMode === 'overview' ? OVERVIEW_HINT : STATUS_HINT;
  const hint = data.labelDraft !== undefined || data.overviewSearching ? '' : hintVisible ? activeHint : compactHeaderControls(width);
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
  const prepared = renderHud(data, options);
  const fitted = fitLinesToViewport(prepared, maxLines, width);
  const { peerSummaryRow: peerRow, peerSummaryColumn = 0, peerSummaryWidth: peerWidth } = options.measure!;
  peerButton = peerRow !== undefined && peerWidth && peerRow < fitted.length && fitted[peerRow] === prepared[peerRow]
    ? { row: peerRow + 1, start: peerSummaryColumn + 1, width: peerWidth } : undefined;
  // The one/two-row overview composes notices with the target and quota itself.
  const headerNoticeFits = data.displayMode !== 'overview' || maxLines > 2;
  const notice = headerNoticeFits ? data.uiNotice ?? null : null;
  const lines = truncateLines(
    applyStatusHint(fitted, width, maxLines, hint, notice, options.measure?.overviewSummaryRow),
    width
  );
  // Only the layout knows which columns identify a row. A clipped project or
  // a blank group marker can still precede a fully visible title and target.
  paintedOverviewRows.clear();
  selectedRow = undefined;
  for (const { session, line, selected } of options.measure?.overviewRows ?? []) {
    if (line >= fitted.length || fitted[line] !== prepared[line]) continue;
    paintedOverviewRows.set(line + 1, { id: session.id, tmuxSession: session.tmuxSession });
    if (selected) selectedRow = line + 1;
  }
  // The layout reports its uncompressed height using the cells already
  // prepared for this frame; the height fitter needs no second render.
  const rendered: RenderedFrame = {
    wantedRows: options.measure?.wantedRows ?? lines.length,
    height,
  };

  const frame = `${width}x${height}\n${lines.join('\n')}`;
  if (frame === lastStdoutFrame) {
    return rendered;
  }

  const needsFullClear = lastStdoutFrame === null;
  const isFirstRender = !hasEverRendered;
  hasEverRendered = true;
  lastStdoutFrame = frame;

  // Clear the screen on the first render so the top line reliably appears in
  // new panes, and again after an invalidation (resize) to drop artifacts;
  // hide the cursor at the same time (cleanupRenderer restores it). The
  // scrollback wipe stays strictly first-render-only.
  let frameOut = SYNC_START + (isFirstRender && clearScrollback ? CLEAR_SCROLLBACK : '') + (needsFullClear ? HIDE_CURSOR + CLEAR_SCREEN : '') + CURSOR_HOME;

  const totalLines = Math.max(lines.length, maxLines);
  for (let i = 0; i < totalLines; i++) {
    const text = i < lines.length ? lines[i] : '';
    const suffix = i < totalLines - 1 ? '\n' : '';
    frameOut += CLEAR_LINE + text + suffix;
  }
  frameOut += SYNC_END;
  // One write per frame: fewer syscalls and no partially painted frame when
  // the terminal refreshes mid-update.
  process.stdout.write(frameOut);
  return rendered;
}
