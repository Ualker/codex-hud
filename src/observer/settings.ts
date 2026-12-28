import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { getCodexDataNamespace } from '../utils/codex-path.js';

// Only these settings may also enter the embedded provider's environment.
export const styleKeys = [
  'CODEX_HUD_LANG', 'CODEX_HUD_THEME', 'CODEX_HUD_TMUX_STYLE', 'CODEX_HUD_HIDE_TITLES',
  'CODEX_HUD_AGENT_INACTIVITY_TIMEOUT_MS', 'CODEX_HUD_ASCII', 'CODEX_HUD_ICONS',
  'CODEX_HUD_HIGH_CONTRAST', 'CODEX_HUD_FOOTER_HEIGHT', 'CODEX_HUD_METRICS', 'COLORFGBG', 'NO_COLOR',
];
const inherited = new Set([
  ...styleKeys, 'CODEX_HUD_LAYOUT', 'CODEX_HUD_LABEL', 'CODEX_HUD_TOOL_DETAILS', 'CODEX_HUD_DETAILS',
  'CODEX_HUD_HYPERLINKS', 'CODEX_HUD_ANIMATION', 'CODEX_HUD_SHOW_OTHER_AGENT_SKILLS',
  'CHOKIDAR_INTERVAL', 'CHOKIDAR_USEPOLLING',
]);
export const settingKeys: ReadonlySet<string> = new Set([
  ...inherited, 'CODEX_HOME', 'CODEX_SESSIONS_PATH', 'CODEX_SYSTEM_SKILLS_DIR', 'CODEX_ADMIN_SKILLS_DIR',
  'CODEX_SYSTEM_HOOKS_FILE', 'CODEX_ADMIN_HOOKS_FILE', 'CODEX_HUD_LOG_FILE', 'CODEX_HUD_NOTIFY_CMD',
]);

export function settings(env = process.env, previous?: string): string {
  const saved = previous && decodeSettings(previous);
  const entries: NodeJS.ProcessEnv = {};
  for (const key of settingKeys) {
    let value = env[key];
    // A shell-wide default is a launch preference. A targeted reload
    // retains the window's actual setting, including the standard default.
    if (!saved && key === 'CODEX_HUD_ICONS' && value === undefined) value = env.CODEX_HUD_DEFAULT_ICONS;
    if (saved) {
      // A different shell may omit display preferences. An explicit empty
      // value clears them, but privacy and polling require an explicit off.
      if (key === 'CODEX_HOME' || key === 'CODEX_SESSIONS_PATH') value = saved[key];
      else if (!value && (key === 'CODEX_HUD_HIDE_TITLES' || key === 'CHOKIDAR_USEPOLLING')) value = saved[key];
      // An explicit icon choice replaces an inherited ASCII override.
      else if (value === undefined && inherited.has(key) &&
          !(key === 'CODEX_HUD_ASCII' && env.CODEX_HUD_ICONS !== undefined)) value = saved[key];
    }
    if (key === 'CHOKIDAR_USEPOLLING' && value) {
      if (/^(1|true|on|yes)$/i.test(value)) value = '1';
      else if (/^(0|false|off|no)$/i.test(value)) value = '0';
      else throw new Error('CHOKIDAR_USEPOLLING must be a boolean (1 or 0)');
    }
    if (value) entries[key] = value;
  }
  const value = Buffer.from(JSON.stringify(entries)).toString('base64');
  if (value.length > 48 * 1024) throw new Error('HUD environment is too large');
  return value;
}

export function decodeSettings(value: string): NodeJS.ProcessEnv {
  if (!value || value.length > 48 * 1024) throw new Error('Missing or invalid HUD environment');
  const decoded = Buffer.from(value, 'base64');
  if (decoded.toString('base64') !== value) throw new Error('Invalid HUD environment encoding');
  let saved;
  try { saved = JSON.parse(decoded.toString('utf8')); }
  catch { throw new Error('Invalid HUD environment'); }
  if (!saved || typeof saved !== 'object' || Array.isArray(saved) ||
      Object.keys(saved).some(k => !settingKeys.has(k) || typeof saved[k] !== 'string' || saved[k].includes('\0'))) {
    throw new Error('Invalid HUD environment');
  }
  return saved;
}

export const root = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));

// Diagnose a changed serialized environment without copying it to reports.
export function settingsId(encoded: string) {
  return createHash('sha256').update(encoded).digest('hex');
}

export function settingsStatus(active: unknown, hidden: unknown, savedId?: string, savedHidden?: boolean) {
  if (!active) return 'unknown';
  return active === savedId && hidden === savedHidden ? 'current' : 'drift';
}

export function tmux(...args: string[]) {
  return execFileSync('tmux', ['-u', ...args], {
    encoding: 'utf8', timeout: 3500, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 4 * 1024 * 1024,
  }).replace(/\n$/, '');
}

export function startObserver() {
  const main = process.env.TMUX_PANE;
  if (!main || !/^%\d+$/.test(main)) throw new Error('Missing observer pane');
  const fields = ['pane_id', 'pane_pid', 'session_name', '@codex_hud_layout', '@codex_hud_main_pane',
    '@codex_hud_pane', '@codex_hud_supervisor', '@codex_hud_session_start', '@codex_hud_namespace',
    '@codex_hud_settings', '@codex_hud_root', '@codex_hud_job', 'pid', '@codex_hud_stage', 'pane_height',
    '@codex_hud_reload', '@codex_hud_next_settings'];
  const [pane, pid, session, layout, marker, companion, supervisor, start, namespace, saved, dir, job, server, stage, height, token, proposed] =
    tmux('display-message', '-p', '-t', main, fields.map(k => '#{' + k + '}').join('\t')).split('\t');
  const staging = !!job && !layout && /^%\d+$/.test(companion) && companion !== main;
  if (pane !== main || marker !== main || (!staging && (layout !== 'native' || companion)) || !session ||
      job !== (process.env.CODEX_HUD_JOB ?? '') || (job && !/^[a-f0-9]{32}$/.test(job)) ||
      !pid || pid !== process.env.CODEX_HUD_MAIN_PID || supervisor !== String(process.ppid) || realpathSync(dir) !== root) {
    throw new Error('Observer does not own this pane');
  }
  const reload = process.env.CODEX_HUD_RELOAD_TOKEN;
  delete process.env.CODEX_HUD_RELOAD_TOKEN;
  if (reload && (staging || reload !== token || !/^\d+-[a-f0-9]{32}$/.test(token))) {
    throw new Error('Reload reservation expired');
  }
  const encoded = reload ? proposed : staging ? stage : saved;
  const env = decodeSettings(encoded);
  for (const key of settingKeys) {
    if (env[key] !== undefined) process.env[key] = env[key];
    else delete process.env[key];
  }
  if (getCodexDataNamespace(process.env, { strict: true }) !== namespace) throw new Error('Codex data directory changed');
  process.env.CODEX_HUD_MAIN_PANE = main;
  process.env.CODEX_HUD_TMUX_SESSION = session;
  process.env.CODEX_HUD_SESSION_START = start;
  process.env.CODEX_HUD_CWD = process.cwd();
  delete process.env.CODEX_HUD_MODE;
  delete process.env.CODEX_HUD_TOGGLE_KEY;
  return { main, mainPid: Number(pid), supervisor: process.ppid, settingsId: settingsId(encoded),
    reload, staging: staging || !!reload, height: Number(height),
    job: job ? { token: job, server: Number(server) } : undefined };
}
