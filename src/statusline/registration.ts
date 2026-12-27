import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function registration(command: string, popup: boolean, socket?: string) {
  const args = [fileURLToPath(new URL('server.js', import.meta.url))];
  if (socket) args.push('--tmux', socket);
  if (popup) args.push('--popup');
  return {
    command, args,
    // A shared daemon's terminal settings describe the process that started
    // it. Each renderer reports the display settings of its own window.
    env_vars: ['CODEX_HOME', 'CODEX_SESSIONS_PATH', 'CODEX_HUD_LANG',
      'CODEX_HUD_HIDE_TITLES', 'CODEX_HUD_AGENT_INACTIVITY_TIMEOUT_MS',
      ...(socket ? [] : ['CODEX_HUD_ASCII', 'CODEX_HUD_THEME', 'CODEX_HUD_TMUX_STYLE',
        'CODEX_HUD_HIGH_CONTRAST', 'COLORFGBG', 'NO_COLOR', 'TERM'])],
  };
}

// Embedded launches pass a single override and never edit the user file.
if (process.argv[1]?.endsWith('/registration.js') && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const server = registration(process.execPath, process.argv[2] === '--popup');
  const entries = Object.entries(server).map(([key, value]) => key + '=' + JSON.stringify(value));
  process.stdout.write('mcp_servers.codex-hud={' + entries.join(',') + '}');
}
