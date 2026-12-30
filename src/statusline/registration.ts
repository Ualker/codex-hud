import { realpathSync } from 'node:fs';
import { basename, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { installedBuild } from '../../scripts/build-identity.mjs';
import { isRecord } from '../protocol/tool-call.js';
import { effectiveIcons, footerColors, metricOrder, stableHeight } from '../utils/terminal-style.js';
import { styleKeys } from '../observer/settings.js';
import { readRegularText } from '../utils/regular-file.js';

// Pin the executing files at process startup. A later install must not let
// an old MCP child report the new build just because dist changed on disk.
export const { id: providerBuild, version: providerVersion } = installedBuild(fileURLToPath(new URL('../../', import.meta.url)));

export const WINDOWS_RUNTIME_ENV = [
  'USERPROFILE', 'HOME', 'LOCALAPPDATA', 'APPDATA', 'SystemRoot', 'ComSpec', 'PATHEXT', 'COLUMNS', 'LINES',
] as const;

export function registration(command: string, popup: boolean, socket?: string, platform = process.platform) {
  const args = [fileURLToPath(new URL('server.js', import.meta.url))];
  if (socket) args.push('--tmux', socket);
  if (popup) args.push('--popup');
  const platformEnv = platform === 'win32' ? WINDOWS_RUNTIME_ENV : [];
  return {
    command, args,
    // A shared daemon's terminal settings describe the process that started
    // it. Each renderer reports the display settings of its own window.
    env_vars: ['CODEX_HOME', 'CODEX_SESSIONS_PATH', ...platformEnv, ...(socket
      ? ['CODEX_HUD_LANG', 'CODEX_HUD_HIDE_TITLES', 'CODEX_HUD_AGENT_INACTIVITY_TIMEOUT_MS']
      : [...styleKeys, 'CODEX_HUD_PANEL_KEYS', 'TERM'])],
  };
}

// A targeted reload can find the same executable through a different PATH
// (e.g. Homebrew's bin/node and Cellar). Compare the actual runtime and keep
// the registered spelling, since the daemon only updates .args.
function registeredCommand(command: string, existing: unknown) {
  const saved = isRecord(existing) ? existing.command : undefined;
  if (typeof saved !== 'string' || saved === command || !isAbsolute(saved) || !isAbsolute(command)) return command;
  try {
    if (realpathSync.native(saved) === process.execPath && realpathSync.native(command) === process.execPath) return saved;
  } catch { /* An unresolved path cannot establish ownership. */ }
  return command;
}

// The daemon reuses stdio children for unchanged registrations. Version only
// our own command. Custom arguments, env and other sockets remain foreign.
export function managedRegistration(command: string, popup: boolean, socket: string, existing: unknown) {
  if (!providerBuild) throw new Error('Cannot verify the installed HUD build');
  const base = registration(registeredCommand(command, existing), popup, socket);
  const args = isRecord(existing) && Array.isArray(existing.args) ? existing.args : [];
  const tagged = args.at(-2) === '--build' && typeof args.at(-1) === 'string' && /^[a-f0-9]{64}$/.test(args.at(-1));
  const original = tagged && isRecord(existing) ? { ...existing, args: args.slice(0, -2) } : existing;
  // A pre-panel registration can lack --popup. Only migrate the exact
  // command for the same checkout, runtime, environment and tmux server.
  const beforePanel = popup && isDeepStrictEqual(original, registration(base.command, false, socket));
  if (existing !== undefined && !beforePanel && !isDeepStrictEqual(original, base)) {
    throw new Error('Different codex-hud MCP registration, left unchanged');
  }
  return { ...base, args: [...base.args, '--build', providerBuild] };
}

/** Inspect only the user file. Neither this check nor a matching build tag
 * proves what a running daemon actually loaded. Never return custom values. */
export async function registrationStatus(file: string, socket?: string) {
  let existing: unknown;
  try {
    const { parse } = await import('@iarna/toml');
    const config = parse(await readRegularText(file));
    if (isRecord(config.mcp_servers)) existing = config.mcp_servers['codex-hud'];
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable';
  }
  if (existing === undefined) return 'missing';
  if (!socket || !providerBuild) return 'unknown';
  try {
    const expected = managedRegistration(process.execPath, true, socket, existing);
    return isDeepStrictEqual(expected, existing) ? 'current' : 'update-needed';
  } catch {
    return 'different';
  }
}

// Embedded launches pass a single override and never edit the user file.
if (process.argv[1] && basename(process.argv[1]) === 'registration.js' && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  effectiveIcons(process.env);
  stableHeight(process.env.CODEX_HUD_FOOTER_HEIGHT);
  metricOrder(process.env.CODEX_HUD_METRICS);
  footerColors(process.env.CODEX_HUD_COLORS);
  const server = registration(process.execPath, process.argv[2] === '--popup');
  const entries = Object.entries(server).map(([key, value]) => key + '=' + JSON.stringify(value));
  process.stdout.write('mcp_servers.codex-hud={' + entries.join(',') + '}');
}
