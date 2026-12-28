import { execFileSync } from 'node:child_process';
import { guard } from '../utils/tmux-server.js';
import { styleKeys } from './settings.js';

// A tmux command block is parsed only once. Do not send user-provided data
// through a shell, a format expansion, the process list or the preview.
export function quote(value: string) {
  if (/[\r\n\0]/.test(value)) throw new Error('Expected a single-line environment value');
  return '"' + value.replace(/[\\"$]/g, '\\$&') + '"';
}

export function apply(main: string, checks: Record<string, string>, commands: string[]) {
  const condition = guard(checks);
  const input = "if-shell -F -t " + main + " '" + condition + "' {\n" + commands.join('\n') +
    '\ndisplay-message -p applied\n}\n';
  const result = execFileSync('tmux', ['-u', 'source-file', '-'], {
    input, encoding: 'utf8', timeout: 3500, stdio: ['pipe','pipe','pipe'],
  });
  if (result.trim() !== 'applied') throw new Error('Pane changed while saving HUD settings');
}

export function preferences(main: string, encoded: string, env: NodeJS.ProcessEnv, update?: { node: string; path: string }) {
  const values: Record<string, string> = {
    settings: encoded, hide_titles: env.CODEX_HUD_HIDE_TITLES === '1' ? '1' : '0',
    ...(update && { node: update.node, path: update.path }),
  };
  const commands = Object.entries(values).map(([key, value]) =>
    'set-option -t ' + main + ' @codex_hud_' + key + ' ' + quote(value));
  // An embedded provider inherits the pane's environment. Mask stale values
  // left in a long-running tmux server without exporting labels or commands.
  for (const key of styleKeys) {
    commands.push(env[key] ? 'set-environment -t ' + main + ' ' + key + ' ' + quote(env[key]) :
      'set-environment -r -t ' + main + ' ' + key);
  }
  return commands;
}
