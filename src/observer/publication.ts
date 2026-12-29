import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { exactSession, guard } from '../utils/tmux-server.js';
import { quote } from './options.js';
import type { startObserver } from './settings.js';

const exec = promisify(execFile);
type Owner = ReturnType<typeof startObserver>;
let publisher: { sid: string; main: string; checks: Record<string, string | number>; renamed(name: string): void } | undefined;

/** The observer publishes to one server, pane and generation for its lifetime.
 * A user can rename the session, reuse the old name or move the pane. */
export function ownSession(owner: Owner, channel: string, renamed: (name: string) => void) {
  const { sid, main, mainPid, supervisor, namespace } = owner;
  publisher = { sid, main, renamed, checks: {
    session_id: sid, pane_id: main, pane_pid: mainPid, pane_dead: '0',
    '@codex_hud_layout': 'native', '@codex_hud_main_pane': main, '@codex_hud_pane': '',
    '@codex_hud_namespace': namespace, '@codex_hud_unmanaged': '',
    '@codex_hud_supervisor': supervisor, '@codex_hud_channel': channel,
  } };
}

export function publisherId() { return publisher?.sid; }

/** Verify and write in a single tmux command queue. The reply includes the
 * current display name so idle observers need no extra rename polling. */
export async function writeSessionOptions(session: string, values: Record<string, string>, timeout: number,
  following: string[] = [], expected?: Record<string, string>): Promise<string> {
  const entries = Object.entries(values);
  const opts = { timeout, maxBuffer: 1024 * 1024 };
  const owner = publisher;
  if (!owner) {
    // Standalone split renderers have no supervisor or channel.
    const target = exactSession(session);
    const args = entries.flatMap(([key, value], i) => [...(i ? [';'] : []), 'set-option', '-t', target, key, value]);
    if (expected) {
      const command = entries.map(([key, value]) =>
        "set-option -t '" + target.replace(/'/g, "'\\''") + "' " + key + ' ' + (value ? quote(value) : "''")).join(' ; ');
      return (await exec('tmux', ['if-shell', '-F', '-t', target, guard(expected), command], opts)).stdout;
    }
    return (await exec('tmux', [...args, ...following], opts)).stdout;
  }
  const { main, checks } = owner;
  const commands = entries.map(([key, value]) => 'set-option -t ' + main + ' ' + key + ' ' + quote(value));
  commands.push("display-message -p -t " + main + " 'saved:#{session_name}'");
  const { stdout } = await exec('tmux', ['-u', 'if-shell', '-F', '-t', main, guard({ ...checks, ...expected }),
    commands.join(' ; '), '', ...following], opts);
  const end = stdout.indexOf('\n');
  if (end < 0 || !stdout.startsWith('saved:')) throw new Error('HUD no longer owns the registered pane');
  const name = stdout.slice(6, end);
  if (name && name !== process.env.CODEX_HUD_TMUX_SESSION) owner.renamed(name);
  return stdout.slice(end + 1);
}
