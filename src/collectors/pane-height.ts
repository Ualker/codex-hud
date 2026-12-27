/**
 * tmux side of the content-fitted pane height.
 *
 * The wrapper stores the sizing policy on the tmux session (`@codex_hud_*`
 * options). Resize hooks preserve a manual height; the HUD publishes its
 * target before requesting a resize so its own changes are not mistaken for
 * a drag. Check the window before resizing, then guard against changes in tmux.
 */

import { execFile } from 'child_process';

import { startProbe } from '../utils/probe-latency.js';
import { exactSession } from '../utils/tmux-server.js';

const TMUX_TIMEOUT_MS = 8000;
export const FIT_HEIGHT_OPTION = '@codex_hud_fit_height';

export interface PaneHeightSettings {
  /** The wrapper's adaptive policy is on (no explicit CODEX_HUD_HEIGHT). */
  adaptive: boolean;
  /** Absent for the wrapper's layout-dependent automatic minimum. */
  minRows?: number;
  maxRows: number;
  initialRows?: number;
  manualRows?: number;
  collapsedFrom?: number;
}

function tmux(args: readonly string[]): Promise<string | null> {
  return new Promise((resolve) => {
    const finishProbe = startProbe('tmux');
    execFile(
      'tmux',
      args,
      { encoding: 'utf8', timeout: TMUX_TIMEOUT_MS },
      (error, stdout) => {
        finishProbe();
        resolve(error ? null : stdout);
      }
    );
  });
}

/** Parse `tmux show-options` output (`@name value` per line). */
export function parsePaneHeightSettings(
  output: string
): PaneHeightSettings | null {
  const values = new Map<string, string>();
  for (const line of output.split('\n')) {
    const match = /^(@codex_hud_[a-z_]+)\s+"?([^"]*)"?\s*$/.exec(line.trim());
    if (match) {
      values.set(match[1], match[2]);
    }
  }
  const adaptive = values.get('@codex_hud_height_adaptive');
  if (adaptive === undefined) {
    return null;
  }
  const minimum = values.get('@codex_hud_height_min');
  const minRows = minimum === 'auto' ? undefined : Number(minimum ?? '5');
  const maxRows = Number(values.get('@codex_hud_height_max') ?? '12');
  if (
    !Number.isInteger(maxRows) ||
    maxRows < 1 ||
    (minRows !== undefined && (!Number.isInteger(minRows) || minRows < 1 || (adaptive === '1' && maxRows < minRows)))
  ) {
    return null;
  }
  const initialRows = Number(values.get('@codex_hud_height'));
  const manualRows = Number(values.get('@codex_hud_manual_height'));
  const collapsedFrom = Number(values.get('@codex_hud_collapsed'));
  return {
    adaptive: adaptive === '1', maxRows,
    ...(minRows === undefined ? {} : { minRows }),
    ...(Number.isInteger(initialRows) && initialRows > 0 ? { initialRows } : {}),
    ...(Number.isInteger(manualRows) && manualRows > 0 ? { manualRows } : {}),
    ...(Number.isSafeInteger(collapsedFrom) && collapsedFrom > 0 ? { collapsedFrom } : {}),
  };
}

export async function readPaneHeightSettings(
  tmuxSession: string
): Promise<PaneHeightSettings | null> {
  const output = await tmux(['show-options', '-t', exactSession(tmuxSession)]);
  return output === null ? null : parsePaneHeightSettings(output);
}

export interface PaneHeightApplyResult {
  applied: boolean;
  actualRows?: number;
  manualRestore?: boolean;
}

// A horizontal split of the Codex pane leaves a single shared border with
// the HUD. Only resize that row if its panes still span the whole border
// at the same height. Staggered or nested vertical splits need a manual drag.
function spansBorder(boxes: string, top: number, height: number, left: number, width: number): boolean {
  const row = boxes.split('.').map(box => box.split('/').map(Number))
    .filter(([h, y, x]) => h === height && y === top && x >= left && x < left + width)
    .sort((a, b) => a[2] - b[2]);
  let edge = left;
  for (const [, , x, w] of row) {
    if (x !== edge || !(w > 0)) return false;
    edge += w + 1;
  }
  return edge === left + width + 1;
}

/**
 * Changed content resumes fitting. Publish its target and clear the manual
 * override before resizing, so the hook recognizes this as a program resize.
 */
export async function applyPaneHeightMeasured(
  tmuxSession: string,
  paneId: string,
  rows: number,
  observedRows: number,
  options: { collapsed?: boolean } = {}
): Promise<PaneHeightApplyResult> {
  // tmux parses the branch as a command list. Only interpolate pane IDs
  // and positive integers; the session name stays in an argv value.
  if (!/^%\d+$/.test(paneId) || !Number.isSafeInteger(rows) || rows < 1 ||
      !Number.isSafeInteger(observedRows) || observedRows < 1) return { applied: false };
  const target = `${exactSession(tmuxSession)}.${paneId}`;
  // Only the space shared with the adjacent main pane is available. A
  // vertically stacked third pane must not be counted towards Codex's floor.
  const box = '#{pane_height}/#{pane_top}/#{pane_left}/#{pane_width}';
  const main = '#{P:#{?#{==:#{@codex_hud_main_pane},#{pane_id}},' + box + ',}}';
  const { collapsed } = options;
  // Resizing a hidden split cancels tmux zoom. Include zoom in the guard
  // too, in case the user switches to the native footer after this read.
  const layout = ['#{window_zoomed_flag}', '#{window_height}', box, main, '#{@codex_hud_height_adaptive}',
    '#{@codex_hud_manual_height}', '#{@codex_hud_collapsed}',
    ...(collapsed === undefined ? [] : ['#{P:' + box + '.}'])].join('|');
  const snapshot = (await tmux(['display-message', '-p', '-t', target, layout]))?.trim();
  if (!snapshot || !/^[0-9/|.]+$/.test(snapshot)) return { applied: false };
  const [zoomed, window, hud, codex, adaptive, manual, saved, boxes] = snapshot.split('|');
  if (zoomed !== '0') return { applied: false };
  const windowRows = Number(window);
  if (!Number.isSafeInteger(windowRows) || !hud || (collapsed !== false && (windowRows < 3 || !codex))) return { applied: false };
  const [height, top, left, width] = hud.split('/').map(Number);
  const [mainHeight, mainTop, mainLeft, mainWidth] = (codex ?? '').split('/').map(Number);
  if (height !== observedRows) return { applied: false };
  const adjacent = mainHeight > 0 && (top === mainTop + mainHeight + 1 || mainTop === top + height + 1) &&
    ((left === mainLeft && width === mainWidth) || (boxes && mainLeft >= left && mainLeft < left + width &&
      spansBorder(boxes, mainTop, mainHeight, left, width)));
  // A changed layout must never trap the user in a one-row pane. If its
  // former neighbour is gone, release the lock without resizing other panes.
  if (collapsed === true && (!adjacent || saved)) return { applied: false };
  if (collapsed === false && Number(saved) !== rows) return { applied: false };
  if (collapsed === undefined && (adaptive !== '1' || saved)) return { applied: false };
  const explicit = collapsed === false && (adaptive === '0' || Number(manual) > 0);
  const limit = adjacent ? Math.max(1, height + mainHeight - (explicit ? 1 : 4)) : height;
  const manualRestore = collapsed === false && !adjacent;
  const fitted = manualRestore ? height : collapsed ? 1 : Math.min(rows, limit);
  const owned = `#{&&:#{==:#{pane_id},${paneId}},#{==:#{@codex_hud_pane},${paneId}}}`;
  const guard = `#{&&:${owned},#{==:${layout},${snapshot}}}`;
  // A drag or fixed-height reload between paint and this command takes
  // precedence. Check the geometry and update it in one tmux command queue.
  const command: string[] = [];
  if (collapsed === undefined) {
    command.push(`set-option -q -t ${paneId} ${FIT_HEIGHT_OPTION} ${rows}`,
      `set-option -qu -t ${paneId} @codex_hud_manual_height`);
  } else if (collapsed) {
    command.push(`set-option -q -t ${paneId} @codex_hud_collapsed ${observedRows}`);
  } else {
    command.push(`set-option -qu -t ${paneId} @codex_hud_collapsed`);
  }
  command.push(
    `set-option -q -t ${paneId} @codex_hud_height ${fitted}`,
    ...(observedRows === fitted ? [] : [`resize-pane -t ${paneId} -y ${fitted}`]),
    `display-message -p -t ${paneId} "resized #{pane_height}"`,
  );
  // The colon introduces a window, the dot a pane. With "session:%id"
  // tmux 3.7c tested the focused Codex pane instead of the HUD.
  const output = await tmux(['if-shell', '-F', '-t', target, guard, command.join(' ; ')]);
  const match = /^resized(?:\s+(\d+))?$/.exec(output?.trim() ?? '');
  if (!match) return { applied: false };
  const actualRows = match[1] ? Number(match[1]) : undefined;
  return {
    applied: true,
    ...(manualRestore ? { manualRestore: true } : {}),
    ...(actualRows !== undefined && Number.isInteger(actualRows) && actualRows > 0 ? { actualRows } : {}),
  };
}

export async function applyPaneHeight(
  tmuxSession: string,
  paneId: string,
  rows: number,
  observedRows: number
): Promise<boolean> {
  const result = await applyPaneHeightMeasured(tmuxSession, paneId, rows, observedRows);
  return result.applied;
}
