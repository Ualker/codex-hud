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
const width = 'HUD CTX 100% used 5h 100% 7d 100% left'.length;
const fits = '#{e|>=:#{status-right-length},' + width + '}';
export const compactLayout = '#{&&:' + singlePane + ',#{&&:' + fits + ',#{m:*status-right*,#{status-format[0]}}}}';
interface ScreenCheck { visible: VisibleFooter; compact: boolean; height?: number; fits?: boolean; picker?: boolean }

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
      ' #{&&:#{?@codex_hud_compact,1,0},' + compactSelected + '} ' + compactLayout;
    const { stdout } = await exec('tmux', ['-u', 'display-message', '-pt', main, meta,
      ';', 'capture-pane', '-pt', main, '-S', String(start)], { timeout: 1500, maxBuffer: 128 * 1024 });
    const lines = stdout.split('\n');
    const [owner, rows, mode, dead, claim, pane, cursor, x, y, compact, room] = lines.shift()!.split(' ');
    if (owner !== String(pid) || dead !== '0' || claim !== channel || pane !== main || !/^[1-9]\d*$/.test(rows)) return result;
    result.height = Number(rows);
    result.fits = room === '1';
    result.compact = compact === '1';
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
  lastRequestAt?: number;
  requestBuild: 'current' | 'outdated' | 'unknown';
};

export function describeFooter(provider: FooterHealth['provider'], launch: FooterHealth['launch'],
  visible: VisibleFooter, request: unknown, build: string | null, compact = false): FooterHealth {
  const r = request as { at?: number; build?: string } | undefined;
  const at = typeof r?.at === 'number' && r.at > 0 && r.at <= Date.now() ? r.at : undefined;
  const comparable = recentDiagnostic(at) && typeof r?.build === 'string' && /^[a-f0-9]{64}$/.test(r.build) && build;
  return { provider, launch, visible, compact, lastRequestAt: at,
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
    ' · footer ' + footer.visible + (footer.compact ? ' + tmux usage' : '') +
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
