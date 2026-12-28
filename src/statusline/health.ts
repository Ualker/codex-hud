import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { hasRibbon, nativeUsageRow } from './format.js';
import { recentDiagnostic } from '../utils/diagnostics-contract.js';

const exec = promisify(execFile);
export type VisibleFooter = 'native' | 'classic' | 'failed' | 'unknown';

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
  if (nativeUsageRow(footer[footer.length === 2 ? 0 : 1] ?? '')) return 'native';
  if (hasRibbon(footer[0])) return 'failed';
  if (footer.length === 2 && !/Initializing status line/.test(footer[0])) return 'classic';
  // A long directory wraps across two or three lines in the default footer.
  const rows = footer.slice(0, -1);
  if (rows.length >= 2 && rows.length <= 3 && rows.every(s => /^  \S/.test(s)) &&
      / · ~?\//.test(rows.map(s => s.trim()).join(' '))) return 'classic';
  return 'unknown';
}

// Screen contents stay local. Only the classification enters diagnostics.
export async function inspectFooter(main: string, pid: number, height: number, channel: string): Promise<VisibleFooter> {
  if (!/^%\d+$/.test(main) || !Number.isSafeInteger(pid) || pid <= 0 ||
      !Number.isSafeInteger(height) || height < 7 || !/^[a-f0-9]{32}$/.test(channel)) return 'unknown';
  const start = Math.max(0, height - 10);
  try {
    // -S is relative to the top of the visible pane. Read a maximum of
    // ten rows on a stable screen and reject a resize in either direction.
    const meta = ['pane_pid', 'pane_height', 'pane_in_mode', 'pane_dead', '@codex_hud_channel',
      '@codex_hud_main_pane', 'cursor_flag', 'cursor_x', 'cursor_y'].map(k => '#{' + k + '}').join(' ');
    const { stdout } = await exec('tmux', ['-u', 'display-message', '-pt', main, meta,
      ';', 'capture-pane', '-pt', main, '-S', String(start)], { timeout: 1500, maxBuffer: 128 * 1024 });
    const lines = stdout.split('\n');
    const [owner, rows, mode, dead, claim, pane, cursor, x, y] = lines.shift()!.split(' ');
    if (owner !== String(pid) || dead !== '0' || claim !== channel || pane !== main || rows !== String(height) ||
        mode !== '0' || lines.length !== height - start + 1) return 'unknown';
    while (lines.at(-1) === '') lines.pop();
    return classifyFooter({ lines, x: Number(x), y: Number(y) - start, cursor: cursor === '1' });
  } catch { /* Interrupted capture: no evidence of a regression. */ }
  return 'unknown';
}

export type FooterHealth = {
  provider: 'shared' | 'embedded';
  launch: 'override' | 'unknown';
  visible: VisibleFooter;
  ambiguous?: boolean;
  lastRequestAt?: number;
  requestBuild: 'current' | 'outdated' | 'unknown';
};

export function describeFooter(provider: FooterHealth['provider'], launch: FooterHealth['launch'],
  visible: VisibleFooter, request: unknown, build: string | null): FooterHealth {
  const r = request as { at?: number; build?: string } | undefined;
  const at = typeof r?.at === 'number' && r.at > 0 && r.at <= Date.now() ? r.at : undefined;
  const comparable = recentDiagnostic(at) && typeof r?.build === 'string' && /^[a-f0-9]{64}$/.test(r.build) && build;
  return { provider, launch, visible, lastRequestAt: at,
    requestBuild: comparable ? r!.build === build ? 'current' : 'outdated' : 'unknown' };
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
  return '  ' + pane + ' · ' + footer.provider + ' · ' + footer.launch +
    ' · footer ' + footer.visible +
    (footer.ambiguous ? ' · multiple windows, private details disabled' : '') +
    ' · last request ' + seen + ' · provider build ' + footer.requestBuild;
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
