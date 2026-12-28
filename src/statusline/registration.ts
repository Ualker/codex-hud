import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { currentBuildId } from '../../scripts/build-identity.mjs';
import { isRecord } from '../protocol/tool-call.js';

// Pin the executing files at process startup. A later install must not let
// an old MCP child report the new build just because dist changed on disk.
export const providerBuild = currentBuildId(fileURLToPath(new URL('../../', import.meta.url)));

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
      ...(socket ? [] : ['CODEX_HUD_PANEL_KEYS', 'CODEX_HUD_ASCII', 'CODEX_HUD_THEME', 'CODEX_HUD_TMUX_STYLE',
        'CODEX_HUD_HIGH_CONTRAST', 'COLORFGBG', 'NO_COLOR', 'TERM'])],
  };
}

// The daemon reuses stdio children for unchanged registrations. Version only
// our own exact command. Custom arguments, env and other sockets remain foreign.
export function managedRegistration(command: string, popup: boolean, socket: string, existing: unknown) {
  if (!providerBuild) throw new Error('Cannot verify the installed HUD build');
  const base = registration(command, popup, socket);
  const args = isRecord(existing) && Array.isArray(existing.args) ? existing.args : [];
  const tagged = args.at(-2) === '--build' && typeof args.at(-1) === 'string' && /^[a-f0-9]{64}$/.test(args.at(-1));
  const original = tagged && isRecord(existing) ? { ...existing, args: args.slice(0, -2) } : existing;
  // A pre-panel registration can lack --popup. Only migrate the exact
  // command for the same checkout, runtime, environment and tmux server.
  const beforePanel = popup && isDeepStrictEqual(original, registration(command, false, socket));
  if (existing !== undefined && !beforePanel && !isDeepStrictEqual(original, base)) {
    throw new Error('Different codex-hud MCP registration, left unchanged');
  }
  return { ...base, args: [...base.args, '--build', providerBuild] };
}

// Embedded launches pass a single override and never edit the user file.
if (process.argv[1]?.endsWith('/registration.js') && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const server = registration(process.execPath, process.argv[2] === '--popup');
  const entries = Object.entries(server).map(([key, value]) => key + '=' + JSON.stringify(value));
  process.stdout.write('mcp_servers.codex-hud={' + entries.join(',') + '}');
}
