import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { composer, sessionListHint } from '../migration/screen.js';
import { recentDiagnostic } from '../utils/diagnostics-contract.js';
import { guard } from '../utils/tmux-server.js';

const exec = promisify(execFile);
export type VisibleFooter = 'native' | 'classic' | 'failed' | 'unknown';
export const compactFormat = '#{@codex_hud_compact}';
// Escape the literal format stored in status-right for if-shell -F.
export const compactSelected = '#{==:#{status-right},##{@codex_hud_compact#}}';
const singlePane = guard({ session_windows: 1, window_panes: 1, window_linked: 0, session_grouped: 0,
  status: 'on', 'status-position': 'bottom', pane_dead: 0, '@codex_hud_unmanaged': '' });
// Reserve a stable width for the full reading so the shorter "Binding"
// placeholder never causes a narrow status line to toggle on and off.
export const fullWidth = 'HUD CTX 100% used 5h 100% 7d 100% left'.length;
export const shortWidth = 'CTX 100% 5h 100% 7d 100% left'.length;
const minWidth = 'C100% 5h100% 7d100% left'.length;
// Accept the built-in left/list/right template only. A conditional or
// literal reference to status-right is not evidence of a visible slot.
// Reserve the configured left limit without expanding a user's #() jobs.
const standard = '#{m/r:^..align=left .*status-left-length.:status-left.*nolist align=right .*status-right-length.:status-right.*pop-default.*norange default.$,#{status-format[0]}}';
const viewport = '#{?#{&&:#{client_width},#{e|<:#{client_width},#{pane_width}}},#{client_width},#{pane_width}}';
const budget = '#{e|-:' + viewport + ',#{?status-left,#{status-left-length},0}}';
const fits = '#{e|>=:#{status-right-length},' + fullWidth + '}';
export function compactLayout(cells = minWidth) {
  return '#{&&:' + singlePane + ',#{&&:' + standard + ',#{&&:' + fits + ',#{e|>=:' + budget + ',' + Math.max(minWidth, cells) + '}}}}';
}
interface ScreenCheck {
  visible: VisibleFooter; compact: boolean; owned?: boolean; height?: number; room?: number; picker?: boolean;
  blocked?: 'layout' | 'width';
}

// Public diagnostics contain only this classification. A menu, selection,
// draft or unfamiliar Codex layout cannot prove that the footer was lost.
export async function inspectFooter(main: string, pid: number, height: number, channel: string): Promise<ScreenCheck> {
  const result: ScreenCheck = { visible: 'unknown', compact: false };
  if (!/^%\d+$/.test(main) || !Number.isSafeInteger(pid) || pid <= 0 ||
      !Number.isSafeInteger(height) || height < 1 || !/^[a-f0-9]{32}$/.test(channel)) return result;
  const start = Math.max(0, height - 10);
  try {
    // -S is relative to the top of the visible pane. Read a maximum of
    // ten rows on a stable screen and reject a resize in either direction.
    const meta = ['pane_pid', 'pane_height', 'pane_in_mode', 'pane_dead', '@codex_hud_channel',
      '@codex_hud_main_pane', 'cursor_flag', 'cursor_x', 'cursor_y'].map(k => '#{' + k + '}').join(' ') +
      ' #{&&:#{?@codex_hud_compact,1,0},' + compactSelected + '} ' + compactLayout() +
      ' ' + budget + ' #{w:#{@codex_hud_compact}} ' + fits;
    const { stdout } = await exec('tmux', ['-u', 'display-message', '-pt', main, meta,
      ';', 'capture-pane', '-pt', main, '-S', String(start)], { timeout: 1500, maxBuffer: 128 * 1024 });
    const lines = stdout.split('\n');
    const [owner, rows, mode, dead, claim, pane, cursor, x, y, compact, ok, room, size, right] = lines.shift()!.split(' ');
    if (owner !== String(pid) || dead !== '0' || claim !== channel || pane !== main || !/^[1-9]\d*$/.test(rows)) return result;
    result.height = Number(rows);
    result.owned = compact === '1';
    if (ok === '1' && Number(room) >= minWidth) result.room = Number(room);
    else result.blocked = right !== '1' || Number(room) < minWidth ? 'width' : 'layout';
    result.compact = result.owned && !!result.room && Number(size) > 0 && Number(size) <= result.room;
    if (rows !== String(height) || mode !== '0' || height < 7 || lines.length !== height - start + 1) return result;
    while (lines.at(-1) === '') lines.pop();
    result.picker = cursor === '0' && sessionListHint(lines);
    result.visible = composer({ lines, x: Number(x), y: Number(y) - start, cursor: cursor === '1' }) ?? 'unknown';
  } catch { /* Interrupted capture: no evidence of a regression. */ }
  return result;
}

export type FooterHealth = {
  provider: 'shared' | 'embedded';
  launch: 'migrated' | 'override' | 'unknown';
  visible: VisibleFooter;
  compact: boolean;
  compactBlocked?: ScreenCheck['blocked'];
  ambiguous?: boolean;
  lastRequestAt?: number;
  requestBuild: 'current' | 'outdated' | 'unknown';
};

export function describeFooter(provider: FooterHealth['provider'], launch: FooterHealth['launch'],
  screen: ScreenCheck, request: unknown, build: string | null): FooterHealth {
  const { visible, compact, blocked } = screen;
  const r = request as { at?: number; build?: string } | undefined;
  const at = typeof r?.at === 'number' && r.at > 0 && r.at <= Date.now() ? r.at : undefined;
  const comparable = recentDiagnostic(at) && typeof r?.build === 'string' && /^[a-f0-9]{64}$/.test(r.build) && build;
  return { provider, launch, visible, compact, lastRequestAt: at,
    ...(launch === 'migrated' && provider === 'shared' && visible === 'classic' && blocked && { compactBlocked: blocked }),
    requestBuild: comparable ? r!.build === build ? 'current' : 'outdated' : 'unknown' };
}

export function footerIssue(footer: FooterHealth, pane: string) {
  if (footer.visible === 'classic') {
    const fix = footer.launch === 'migrated' && footer.provider === 'shared'
      ? 'At an empty prompt, run codex-hud --migrate --target ' + pane + ' --dry-run, then repeat without --dry-run.'
      : 'Check /statusline and your launch options.';
    return { code: 'footer-default', message: 'Codex is showing its default footer. ' + fix };
  }
  if (footer.visible === 'failed') return { code: 'footer-failed', message: 'Codex could not display the complete HUD footer.' };
  if (footer.requestBuild === 'outdated') {
    return { code: 'footer-outdated', message: 'The last footer request used a different build. Check codex-hud --reload-native --dry-run.' };
  }
}

export function footerLine(pane: string, footer: FooterHealth): string {
  const seen = footer.lastRequestAt ? Math.floor((Date.now() - footer.lastRequestAt) / 1000) + 's ago' : 'not observed';
  return '  ' + pane + ' · ' + footer.provider + ' · ' + footer.launch +
    ' · footer ' + footer.visible + (footer.compact ? ' + tmux usage' :
      footer.compactBlocked ? ' · tmux usage blocked by ' + footer.compactBlocked : '') +
    (footer.ambiguous ? ' · multiple windows, private details disabled' : '') +
    ' · last request ' + seen + ' · provider build ' + footer.requestBuild;
}

export function summarizeFooters(panes: { diagnosticsFresh: boolean; runtime: Record<string, unknown> | null; footer?: FooterHealth }[]) {
  const footers = { native: 0, classic: 0, failed: 0, unknown: 0, migrated: 0, compact: 0,
    builds: { current: 0, outdated: 0, unknown: 0 } };
  let observers = 0;
  for (const pane of panes) {
    if (!pane.diagnosticsFresh) continue;
    if (pane.runtime?.role === 'observer') observers++;
    const f = pane.footer;
    if (!f) continue;
    footers[f.visible]++;
    footers.builds[f.requestBuild]++;
    if (f.launch === 'migrated') footers.migrated++;
    if (f.compact) footers.compact++;
  }
  return { observers, footers };
}
