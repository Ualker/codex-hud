import { createHash } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import type { SessionFinder } from '../collectors/session-finder.js';
import { tmux, type startObserver } from './settings.js';

// Do not interpolate paths, tmux commands or untrusted format fragments.
export function guard(fields: Record<string, string | number>) {
  return Object.entries(fields).map(([key, value]) => {
    if (!/^[\w%$/+=@-]*$/.test(String(value))) throw new Error('Invalid HUD registration');
    return '#{==:#{' + key + '},' + value + '}';
  }).reduce((left, right) => '#{&&:' + left + ',' + right + '}');
}

// Both publishers independently derive the same connection from the pane.
// The public binding stays with the original renderer until the final swap.
export function proof(binding: Record<string, unknown>, build: string) {
  return createHash('sha256').update(JSON.stringify([build, binding.paneId, binding.sessionId,
    binding.tuiPid, binding.tuiStartedAt, binding.daemonProcessUuid, binding.daemonConnectionId])).digest('hex');
}

export async function awaitHandoff(observer: ReturnType<typeof startObserver>, channel: string,
  finder: SessionFinder, build: string | null) {
  const { main, mainPid, job, supervisor } = observer;
  if (!job || !build) throw new Error('Missing adoption identity');
  const owned = guard({ pane_pid: mainPid, '@codex_hud_job': job.token, '@codex_hud_supervisor': supervisor });
  const until = Date.now() + 60_000;
  let ready = '';
  while (Date.now() < until) {
    const state = tmux('if-shell', '-F', '-t', main, owned,
      "display-message -p -t " + main + " '#{@codex_hud_layout}:#{@codex_hud_pane}'", '');
    if (ready && state === 'native:') return true;
    // The controller releases the reservation when the prompt, provider
    // or pane changes. A nonzero tmux job exit opens view-mode on the TUI.
    if (!state) return false;
    if (!/^:%\d+$/.test(state)) break;
    if (!ready) {
      await finder.check(true);
      const binding = finder.getDiagnostics();
      if (binding.reliability === 'verified' && binding.sessionId && binding.tuiPid && binding.source === 'daemon-connection') {
        ready = process.pid + '-' + proof(binding, build);
        if (tmux('if-shell', '-F', '-t', main, owned, 'set-option -p -t ' + main + ' @codex_hud_channel ' +
          channel + ' ; set-option -p -t ' + main + ' @codex_hud_ready ' + ready + ' ; display-message -p ready', '') !== 'ready') break;
      }
    }
    await wait(ready ? 150 : 400);
  }
  throw new Error('Migration expired or cancelled');
}
