import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { hasRibbon, nativeUsageRow, provisionalUsage } from './format.js';
import { frameHealth, type FrameHealth } from './telemetry.js';
import { tmuxServer } from '../utils/tmux-server.js';
import { listPanes } from './panes.js';

const exec = promisify(execFile);
export type VisibleFooter = 'native' | 'classic' | 'failed' | 'unknown';
type CaptureIssue = 'copy-mode' | 'capture-timeout' | 'capture-failed' | 'pane-changed';
export type FooterReason = CaptureIssue | 'narrow' | 'composer' | 'overlay' | 'unrecognized' | 'initializing';
type FooterObservation = { visible: VisibleFooter; transitioning?: boolean; reason?: FooterReason };
export type PanelSample =
  | { state: 'clear'; shared?: (thread: string, tui: number, birth: number) => Promise<boolean> }
  | { state: 'switching' }
  | { state: 'unknown'; reason: CaptureIssue };

// Codex paints the new transcript before asking the provider for its
// first frame. The old observer can still be perfectly healthy here.
function initializing(line: string) {
  return /^Initializing(?: status line(?:…|\.\.\.)?|(?: status)?(?:…|\.\.\.))$/.test(line.trim());
}

// Classify only the footer below the active, empty composer. A quoted
// prompt in the transcript, a selection or an unfamiliar menu is inconclusive.
export function classifyFooter({ lines, x, y, cursor }: {
  lines: string[]; x: number; y: number; cursor: boolean;
}): VisibleFooter {
  if (!cursor || x !== 2 || lines[y] !== '› Ask Codex to do anything' || lines.length - y < 3 ||
      lines.length - y > 7 || !/^[─ ]*$/.test(lines[y - 1]) || !/^[─ ]*$/.test(lines[y + 1])) return 'unknown';
  const footer = lines.slice(y + 2);
  if (!/(?:for shortcuts|esc to interrupt|\? shortcuts|for agents)/.test(footer.at(-1) ?? '')) return 'unknown';
  if (/^Status line (?:failed|unavailable)/.test(footer[0].trim())) return 'failed';
  // A short terminal puts usage first. A clipped model ribbon on its own
  // is still a failure, never evidence that the user chose the default.
  if (provisionalUsage(footer[0]) || nativeUsageRow(footer[footer.length === 2 ? 0 : 1] ?? '')) return 'native';
  if (hasRibbon(footer[0])) return 'failed';
  if (footer.length === 2 && !initializing(footer[0])) return 'classic';
  // A long directory wraps across two or three lines in the default footer.
  const rows = footer.slice(0, -1);
  if (rows.length >= 2 && rows.length <= 3 && rows.every(s => /^  \S/.test(s)) &&
      / · ~?\//.test(rows.map(s => s.trim()).join(' '))) return 'classic';
  return 'unknown';
}

// Only a negative hint. Never identify the owner from visible text. A
// draft may move the cursor, but cannot restore a stale session's actions.
export function transitionVisible(lines: string[]) {
  // Codex wraps the banner at word boundaries in 19/24-column splits.
  // Only join contiguous fragments. Do not pull a standalone match out
  // of older transcript rows, or treat a quoted prompt as a status.
  const tail = lines.slice(-4).map(line => line.trim());
  for (let i = 0; i < tail.length; i++) {
    if (!tail[i]) continue;
    let row = tail[i];
    for (let j = i; j < Math.min(tail.length, i + 3); j++) {
      if (j !== i) {
        if (!tail[j]) break;
        row += ' ' + tail[j];
      }
      if (i === 0 && tail.length === 4 && j === i) continue;
      if (initializing(row) || provisionalUsage(row)) return true;
      const clipped = / Bind(?:i|in)?(?:…|\.\.\.)$/.exec(row);
      if (clipped && nativeUsageRow(row.slice(0, clipped.index))) return true;
    }
  }
  return false;
}

interface Screen { lines: string[]; x: number; y: number; cursor: boolean; width: number }

// Screen contents stay local. A single call samples at most ten visible
// rows even when a popup opens while its main terminal is being resized.
async function sample(main: string, pid: number, channel: string, height?: number, supervisor?: number): Promise<Screen | CaptureIssue> {
  if (!/^%\d+$/.test(main) || !Number.isSafeInteger(pid) || pid <= 0 ||
      (height !== undefined && (!Number.isSafeInteger(height) || height < 7)) || !/^[a-f0-9]{32}$/.test(channel)) return 'pane-changed';
  // tmux 3.2a treats a format passed straight to capture-pane -S as
  // zero. Expand the start row in tmux's command parser (-C) for this
  // exact pane, including when the popup has a different height.
  const start = '#{?#{>:#{pane_height},10},#{e|-:#{pane_height},10},0}';
  try {
    const meta = ['pane_pid', 'pane_height', 'pane_in_mode', 'pane_dead', '@codex_hud_channel',
      '@codex_hud_main_pane', 'cursor_flag', 'cursor_x', 'cursor_y', '@codex_hud_supervisor', 'pane_width']
      .map(k => '#{' + k + '}').join(' ');
    const { stdout } = await exec('tmux', ['-u', 'display-message', '-pt', main, meta,
      ';', 'run-shell', '-C', '-t', main, 'capture-pane -pt ' + main + ' -S ' + start], { timeout: height ? 1500 : 450, maxBuffer: 128 * 1024 });
    const lines = stdout.split('\n');
    const [owner, rows, mode, dead, claim, pane, cursor, x, y, parent, width] = lines.shift()!.split(' ');
    if (owner !== String(pid) || dead !== '0' || claim !== channel || pane !== main ||
        (height !== undefined && rows !== String(height)) || (supervisor !== undefined && parent !== String(supervisor)) ||
        lines.length !== Math.min(Number(rows), 10) + 1) return 'pane-changed';
    if (mode !== '0') return 'copy-mode';
    while (lines.at(-1) === '') lines.pop();
    return { lines, width: Number(width), x: Number(x), y: Number(y) - Math.max(0, Number(rows) - 10), cursor: cursor === '1' };
  } catch (error) {
    return error instanceof Error && 'killed' in error && error.killed ? 'capture-timeout' : 'capture-failed';
  }
}

export async function inspectFooter(main: string, pid: number, height: number, channel: string): Promise<FooterObservation> {
  const screen = await sample(main, pid, channel, height);
  if (typeof screen === 'string') return { visible: 'unknown', reason: screen };
  const visible = classifyFooter(screen);
  if (transitionVisible(screen.lines)) return { visible, transitioning: true, ...(visible === 'unknown' && { reason: 'initializing' as const }) };
  if (visible !== 'unknown') return { visible };
  // Never export the draft, menu label or terminal contents.
  const reason = screen.width < 28 ? 'narrow' : !screen.cursor ? 'overlay' :
    screen.lines[screen.y]?.startsWith('› ') && screen.x !== 2 ? 'composer' : 'unrecognized';
  return { visible, reason };
}

export async function panelTransition(owner: { main: string; mainPid: number; supervisor: number }, channel: string): Promise<PanelSample> {
  const screen = await sample(owner.main, owner.mainPid, channel, undefined, owner.supervisor);
  if (typeof screen === 'string') return { state: 'unknown', reason: screen };
  if (transitionVisible(screen.lines)) return { state: 'switching' };
  // A shared thread deliberately sends no per-pane IPC. Only query live
  // routes if the panel is otherwise waiting for such a confirmation.
  return { state: 'clear', async shared(thread, tui, birth) {
    const server = tmuxServer(process.env.TMUX);
    if (!server) return false;
    try {
      const panes = await listPanes(server.slice(0, server.lastIndexOf(',')));
      return panes.some(p => p.main === owner.main && p.thread === thread && p.tui === tui &&
        p.problem === 'ambiguous thread' && p.observer?.channel === channel &&
        p.observer.pid === process.pid && p.observer.birth === birth);
    } catch { return false; }
  } };
}

export type FooterHealth = FrameHealth & FooterObservation & {
  provider: 'shared' | 'embedded';
  launch: 'override' | 'unknown';
  ambiguous?: boolean;
};

export function describeFooter(provider: FooterHealth['provider'], launch: FooterHealth['launch'],
  observation: FooterObservation, request: unknown, build: string | null): FooterHealth {
  // A recent request may still belong to the previous thread.
  return { provider, launch, ...observation, ...frameHealth(observation.transitioning ? undefined : request, build) };
}

export function footerStatus({ visible, transitioning, reason }: FooterObservation) {
  return 'footer ' + visible + (reason ? ' (' + reason + ')' : '') + (transitioning ? ' · binding pending' : '');
}

export function footerIssue(footer: FooterHealth) {
  if (footer.visible === 'classic') {
    return { code: 'footer-default', message: 'Codex is showing its default footer. Check /statusline and your launch options.' };
  }
  if (footer.visible === 'failed') return { code: 'footer-failed', message: 'Codex could not display the complete HUD footer.' };
  if (footer.requestBuild === 'outdated') {
    return { code: 'footer-outdated', message: 'The last footer request used a different build. Check codex-hud --reload-native --dry-run.' };
  }
}

export function footerLine(pane: string, footer: FooterHealth): string {
  const seen = footer.lastRequestAt ? Math.floor((Date.now() - footer.lastRequestAt) / 1000) + 's ago' : 'not observed';
  const build = !footer.requestFresh && footer.lastSeenBuild !== 'unknown'
    ? 'last seen ' + footer.lastSeenBuild + ' (stale)' : footer.requestBuild;
  const phase = footer.phase ? ' · activity ' + footer.phase : '';
  const quota = footer.quota?.windows.map(w => w.name + ' ' + w.left + '%').join(', ');
  return '  ' + pane + ' · ' + footer.provider + ' · ' + footer.launch +
    ' · ' + footerStatus(footer) +
    (footer.ambiguous ? ' · multiple windows, private details disabled' : '') +
    ' · last request ' + seen + ' · provider build ' + build + phase + (quota ? ' · native left ' + quota : '');
}

export function summarizeFooters(panes: { diagnosticsFresh: boolean; runtime: Record<string, unknown> | null; footer?: FooterHealth }[]) {
  const footers = { native: 0, classic: 0, failed: 0, unknown: 0,
    builds: { current: 0, outdated: 0, unknown: 0 } };
  let observers = 0;
  for (const pane of panes) {
    if (!pane.diagnosticsFresh) continue;
    if (pane.runtime?.role === 'observer') observers++;
    const f = pane.footer;
    if (!f) continue;
    footers[f.visible]++;
    footers.builds[f.requestBuild]++;
  }
  return { observers, footers };
}
