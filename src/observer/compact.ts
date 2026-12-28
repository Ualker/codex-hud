import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { liveWindows } from '../collectors/rate-limit-windows.js';
import { daemonCaughtUp, type SessionFinder } from '../collectors/session-finder.js';
import { quotaRemaining } from '../render/colors.js';
import { formatRateWindow } from '../render/lines/quota-line.js';
import { compactFormat, compactLayout, compactSelected, fullWidth, inspectFooter, shortWidth } from '../statusline/health.js';
import type { HudData } from '../types.js';
import { recentDiagnostic } from '../utils/diagnostics-contract.js';
import { logHudError } from '../utils/hud-log.js';
import { guard } from '../utils/tmux-server.js';
import type { startObserver } from './settings.js';

const exec = promisify(execFile);
type Binding = ReturnType<SessionFinder['getDiagnostics']>;
type Owner = ReturnType<typeof startObserver>;

// Only numbers and known units enter tmux's command and format parsers.
// Even the worst case ("100%" in every field) fits status-right's 40 cells.
export function compactUsage(data: Pick<HudData, 'rateLimits' | 'contextUsage' | 'session' | 'paneFreshSession' | 'pendingBytes'>,
  thread: string | null | undefined, now = Date.now(), room = fullWidth) {
  const percent = thread && data.session?.id === thread && !data.paneFreshSession ? data.contextUsage?.percent : undefined;
  const ctx = percent != null && Number.isInteger(percent) && percent >= 0 && percent <= 100 ? percent + '%' : '-';
  const live = liveWindows(data.rateLimits, now);
  const windows = [300, 10080].flatMap(minutes => {
    const w = live.find(q => q.window_minutes === minutes);
    return w && Number.isFinite(w.used_percent) ? [formatRateWindow(minutes) + ' ' + quotaRemaining(w.used_percent!) + '%'] : [];
  });
  const pending = thread === undefined || data.pendingBytes;
  if (room < shortWidth) {
    const heading = pending ? 'Bind' : 'C' + ctx;
    return heading + (windows.length ? ' ' + windows.map(w => w.replace(' ', '')).join(' ') + ' left' : '');
  }
  const heading = room < fullWidth ? (pending ? 'Binding' : 'CTX ' + ctx) :
    pending ? 'HUD Binding' : 'HUD CTX ' + ctx + (ctx === '-' ? '' : ' used');
  return heading + (windows.length ? ' ' + windows.join(' ') + ' left' : '');
}

// Migrated processes lack the CLI override. Dismissing /resume can reset
// their provider without a thread change or any new rollout event.
export class CompactFooter {
  private readonly owner: string;
  private height: number;
  private nextCheck = 0;
  private running = false;
  private active = false;
  private last = '';
  private announced = false;
  private detectedAt = 0;
  private confirmed = '';

  constructor(private readonly pane: Owner, private readonly channel: string) {
    if (!pane.job) throw new Error('Expected a migrated HUD');
    this.height = pane.height;
    this.owner = guard({ pid: pane.job.server, pane_id: pane.main, pane_pid: pane.mainPid,
      '@codex_hud_main_pane': pane.main, '@codex_hud_job': pane.job.token, '@codex_hud_layout': 'native',
      '@codex_hud_provider': 'shared', '@codex_hud_supervisor': pane.supervisor, '@codex_hud_channel': channel });
  }

  tick(data: HudData, binding: Binding, requestedAt?: number) {
    const now = Date.now();
    if (this.running || now < this.nextCheck) return;
    // Normal shared frames already establish liveness. Poll only a silent
    // provider or an existing fallback, at most once every three seconds.
    if (!this.active && requestedAt && now - requestedAt < 5500) return;
    const verified = !data.codexExited && binding.paneId === this.pane.main && !binding.error &&
      binding.reliability === 'verified' && !!binding.tuiPid && !!binding.tuiStartedAt &&
      (binding.source === 'daemon-connection' || binding.source === 'session-ready') && recentDiagnostic(binding.lastCheckAt);
    if (!verified && !this.active) return;
    this.running = true;
    this.nextCheck = now + 3000;
    return this.refresh(data, verified ? binding : undefined)
      .catch(() => logHudError('footer', 'Cannot update tmux usage, will retry'))
      .finally(() => { this.running = false; });
  }

  private async refresh(data: HudData, binding?: Binding) {
    const { main, mainPid } = this.pane;
    const screen = await inspectFooter(main, mainPid, this.height, this.channel);
    if (!screen.height) return;
    this.height = screen.height;
    this.active = !!screen.owned;
    // Never open a fallback for a menu, selection or unsent draft. Once
    // active, continue updating it until we see a restored native footer.
    if (!binding || screen.visible === 'native' || !screen.room) {
      if (this.active) {
        await exec('tmux', ['if-shell', '-F', '-t', main, '#{&&:' + this.owner + ',' + compactSelected + '}',
          'set-option -u -t ' + main + ' status-right ; set-option -puq -t ' + main + ' @codex_hud_compact', ''],
        { timeout: 1500 });
      }
      this.active = this.announced = false;
      this.last = this.confirmed = '';
      return;
    }
    if (!this.active && screen.visible !== 'classic') return;
    // Esc and selecting a different thread can produce the exact same
    // composer. Wait for the daemon log to catch up before using CTX.
    const stream = [binding.daemonProcessUuid, binding.daemonConnectionId, binding.tuiPid, binding.tuiStartedAt].join('/');
    if (!this.active || screen.picker || (this.confirmed && this.confirmed !== stream)) {
      this.detectedAt = 0;
      this.confirmed = '';
    }
    // While the picker is open, background events still belong to the
    // old view. Start the check only once the composer returns.
    if (screen.visible === 'classic') this.detectedAt ||= Date.now();
    if (this.detectedAt && !this.confirmed && await daemonCaughtUp(binding, this.detectedAt)) this.confirmed = stream;
    const value = compactUsage(data, this.confirmed === stream ? binding.sessionId : undefined, Date.now(), screen.room);
    if (screen.compact && this.last === value) return;
    const safe = '#{&&:' + this.owner + ',' + compactLayout(value.length) + '}';
    // -o cannot replace a session-local option, including a deliberately
    // empty one. Remove only the exact format we installed on recovery.
    const { stdout } = await exec('tmux', ['-u', 'if-shell', '-F', '-t', main, safe,
      "set-option -qo -t " + main + " status-right '" + compactFormat + "'", '',
      ';', 'if-shell', '-F', '-t', main, '#{&&:' + safe + ',' + compactSelected + '}',
      "set-option -p -t " + main + " @codex_hud_compact '" + value + "' ; display-message -p active", '',
      ...(!this.announced ? [';', 'if-shell', '-F', '-t', main, this.owner, "display-message -d 3500 -t " + main +
        " 'Restore HUD from another terminal with codex-hud --migrate --target #{pane_id} --dry-run'", ''] : [])],
    { timeout: 1500 });
    this.active = stdout.trim() === 'active';
    this.last = value;
    this.announced = true;
  }
}
