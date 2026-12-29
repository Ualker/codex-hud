import { createHash } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import type { SessionFinder } from '../collectors/session-finder.js';
import { guard } from '../utils/tmux-server.js';
import { tmux, type startObserver } from './settings.js';

// The controller and the replacement must agree on the same Codex
// connection, observer build and window settings before publication.
export function reloadProof(binding: Record<string, unknown>, build: string, settingsId: string) {
  return createHash('sha256').update(JSON.stringify([build, settingsId, binding.paneId, binding.sessionId, binding.reliability,
    binding.tuiPid, binding.tuiStartedAt, binding.daemonProcessUuid, binding.daemonConnectionId])).digest('hex');
}

// These pane-local options are never read as committed session preferences.
// Only a candidate spawned by the supervisor may consume its reservation.
export const stagedKeys = ['reload', 'candidate', 'next_settings', 'next_node', 'next_path'];
export function discard(main: string) {
  return stagedKeys.map(key => 'set-option -puq -t ' + main + ' @codex_hud_' + key);
}

export async function awaitReload(observer: ReturnType<typeof startObserver>, channel: string,
  finder: SessionFinder, build: string | null) {
  const { main, mainPid, supervisor, reload } = observer;
  if (!reload || !build) throw new Error('Missing reload identity');
  const owned = guard({ session_id: observer.sid, pane_pid: mainPid, '@codex_hud_supervisor': supervisor, '@codex_hud_layout': 'native' });
  const pending = guard({ '@codex_hud_reload': reload });
  const deadline = Date.now() + 25_000;
  let ready = '';
  while (Date.now() < deadline) {
    const state = tmux('if-shell', '-F', '-t', main, owned, "display-message -p -t " + main +
      " '#{@codex_hud_reload}:#{@codex_hud_channel}'", '');
    if (ready && state === ':' + channel) return true;
    if (state !== reload + ':') return false;
    if (!ready) {
      await finder.check(true);
      const binding = finder.getDiagnostics();
      if (!binding.error && binding.reliability !== 'pending' && (binding.sessionId || binding.awaitingSessionId)) {
        ready = [process.pid, channel, reloadProof(binding, build, observer.settingsId)].join('-');
        const response = tmux('if-shell', '-F', '-t', main, '#{&&:' + owned + ',' + pending + '}',
          'set-option -p -t ' + main + ' @codex_hud_candidate ' + ready + ' ; display-message -p ready', '');
        if (response !== 'ready') return false;
      }
    }
    await wait(ready ? 75 : 300);
  }
  return false;
}
