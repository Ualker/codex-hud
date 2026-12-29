import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { SessionFinder } from '../collectors/session-finder.js';
import { settingsId, settingsStatus, type startObserver } from '../observer/settings.js';
import { describeFooter, inspectFooter, type FooterHealth } from '../statusline/health.js';
import { listPanes } from '../statusline/panes.js';
import { memorySample, sampleCpu } from '../utils/runtime-samples.js';
import { frameHealth } from '../statusline/telemetry.js';
import type { installedBuild } from '../../scripts/build-identity.mjs';

const exec = promisify(execFile);
type Owner = ReturnType<typeof startObserver>;
type Binding = ReturnType<SessionFinder['getDiagnostics']>;

export interface WindowHealth {
  pane: string;
  thread: string | null;
  generation: string;
  build: string | null;
  version: string | null;
  recovery: boolean;
  checkedAt: number;
  cpu: ReturnType<typeof sampleCpu>;
  rss: number;
  pss?: number;
  rssSource?: string;
  result?: { footer: FooterHealth; settings: ReturnType<typeof settingsStatus> };
  failed?: boolean;
}

// Sample on demand. Never copy screen text, saved environment values or
// another window's identifiers to the panel, diagnostics or log.
async function inspect(owner: Owner, channel: string, binding: Binding, build: string | null, request: unknown) {
  const keys = ['socket_path', 'pane_pid', 'pane_height', '@codex_hud_supervisor', '@codex_hud_channel',
    '@codex_hud_provider', '@codex_hud_settings', '@codex_hud_hide_titles'];
  const { stdout } = await exec('tmux', ['-u', 'display-message', '-pt', owner.main,
    keys.map(key => '#{' + key + '}').join('\t')], { timeout: 1500, maxBuffer: 128 * 1024 });
  const [socket, pid, height, supervisor, current, provider, saved, hidden] = stdout.replace(/\n$/, '').split('\t');
  if (!socket || pid !== String(owner.mainPid) || supervisor !== String(owner.supervisor) || current !== channel ||
      (provider !== 'shared' && provider !== 'embedded')) {
    throw new Error('Window changed');
  }
  const [observation, panes] = await Promise.all([
    inspectFooter(owner.main, owner.mainPid, Number(height), channel), listPanes(socket),
  ]);
  const row = panes.find(p => p.main === owner.main);
  if (!row) throw new Error('No active window');
  const footer = describeFooter(provider, 'unknown', observation, request, build);
  if (row.problem === 'ambiguous thread' && row.thread === binding.sessionId) footer.ambiguous = true;
  const settings = settingsStatus(owner.settingsId, process.env.CODEX_HUD_HIDE_TITLES === '1', settingsId(saved), hidden !== '0');
  return { footer, settings } as const;
}

export function refreshRequest(check: WindowHealth, request: unknown) {
  if (check.result && !check.result.footer.transitioning) Object.assign(check.result.footer, frameHealth(request, check.build));
}

export function checkWindow(owner: Owner, channel: string, binding: Binding, { id: build, version }: ReturnType<typeof installedBuild>, request: unknown,
  recovery: boolean, repaint: () => void) {
  // A page owns its own result object. Leaving the page or rebinding drops
  // it, so a late reply cannot overwrite the next thread's health.
  const memory = memorySample(process.pid, process.memoryUsage.rss());
  const state: WindowHealth = {
    pane: owner.main, generation: owner.settingsId, thread: binding.sessionId, build, version, recovery,
    checkedAt: Date.now(), cpu: sampleCpu(), rss: memory.rssBytes!, pss: memory.pssBytes, rssSource: memory.rssSource,
  };
  void inspect(owner, channel, binding, build, request).then(
    result => { state.result = result; },
    () => { state.failed = true; },
  ).then(repaint);
  return state;
}
