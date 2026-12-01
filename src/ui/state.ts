import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { SessionOverviewItem, HudDisplayMode } from '../types.js';
import { sanitizeTerminalText } from '../render/colors.js';
import { getCodexDataNamespace } from '../utils/codex-path.js';
import { hudBindingRowId, isHudBindingOwnerAlive } from '../collectors/open-huds.js';
const exec = promisify(execFile);
export async function saveWorkingDirectory(session: string | undefined, cwd: string): Promise<void> {
  if (!session) return;
  await exec('tmux', ['set-option', '-q', '-t', session, '@codex_hud_cwd', cwd], { timeout: 1500 });
}
export type OverviewFilter = 'all' | 'attention';
export interface UiPreferences {
  mode: HudDisplayMode;
  details: 'compact' | 'full';
  tools: 'targets' | 'full' | 'off';
  layout: 'standard' | 'coexist';
  label: string;
  filter: OverviewFilter;
}
const option = '@codex_hud_ui';
const keys = { mode: 'CODEX_HUD_MODE', details: 'CODEX_HUD_DETAILS', tools: 'CODEX_HUD_TOOL_DETAILS', layout: 'CODEX_HUD_LAYOUT', label: 'CODEX_HUD_LABEL' } as const;
const choices = { mode: ['single', 'overview'], details: ['compact', 'full'], tools: ['targets', 'full', 'off'], layout: ['standard', 'coexist'], filter: ['all', 'attention'] } as const;
export function normalizePreferences(raw: unknown): UiPreferences {
  const defaults: UiPreferences = { mode: 'single', details: 'compact', tools: 'targets', layout: 'standard', label: '', filter: 'all' };
  if (!raw || typeof raw !== 'object')
    return defaults;
  const values = raw as Record<string, unknown>;
  for (const key of Object.keys(choices) as (keyof typeof choices)[]) {
    if ((choices[key] as readonly unknown[]).includes(values[key]))
      Object.assign(defaults, { [key]: values[key] });
  }
  if (typeof values.label === 'string')
    defaults.label = Array.from(sanitizeTerminalText(values.label)).slice(0, 80).join('');
  return defaults;
}
function seeds(): Record<string, string | undefined> { return Object.fromEntries(Object.entries(keys).map(([k, v]) => [k, process.env[v]])); }
export async function loadPreferences(session?: string): Promise<UiPreferences> {
  const env = seeds();
  let saved: {
    preferences?: unknown;
    seeds?: Record<string, string>;
  } = {};
  if (session) {
    try {
      const { stdout } = await exec('tmux', ['show-option', '-qv', '-t', session, option], { timeout: 1500, maxBuffer: 16384 });
      saved = JSON.parse(Buffer.from(stdout.trim(), 'base64').toString('utf8'));
    }
    catch { /* Missing or older preference data uses environment defaults. */ }
  }
  const values = { ...normalizePreferences(saved?.preferences) };
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && (!saved?.seeds || saved.seeds[key] !== value))
      Object.assign(values, { [key]: value });
  }
  return normalizePreferences(values);
}
const savedValues = new Map<string, string>();
let saves: Promise<unknown> = Promise.resolve();
export function savePreferences(session: string | undefined, preferences: UiPreferences): Promise<void> {
  if (!session)
    return Promise.resolve();
  const value = Buffer.from(JSON.stringify({ version: 1, preferences, seeds: seeds() })).toString('base64');
  if (savedValues.get(session) === value)
    return Promise.resolve();
  savedValues.set(session, value);
  const next = saves.then(() => exec('tmux', ['set-option', '-q', '-t', session, option, value], { timeout: 1500, maxBuffer: 16384 }));
  saves = next.catch(() => undefined);
  return next.then(() => undefined, () => { if (savedValues.get(session) === value)
    savedValues.delete(session); });
}
export function needsAttention(row: SessionOverviewItem): boolean {
  return (row.pendingQuestionCount ?? 0) > 0 || row.unavailable === true || ['awaiting-approval', 'failed', 'interrupted', 'aborted'].includes(row.turnActivity?.phase ?? '');
}
export function filteredSessions(rows: SessionOverviewItem[], filter: OverviewFilter): SessionOverviewItem[] {
  return filter === 'attention' ? rows.filter(needsAttention) : rows;
}
export function moveSelection(rows: SessionOverviewItem[], selected: string | undefined, delta: number): string | undefined {
  rows = rows.filter(row => Boolean(row.tmuxSession));
  if (!rows.length)
    return undefined;
  const index = rows.findIndex(r => r.id === selected);
  if (index < 0) return rows[delta < 0 ? rows.length - 1 : 0]?.id;
  return rows[(index + delta + rows.length) % rows.length]?.id;
}
/** An explicit selection must never silently become a different task. */
export function selectedSession(
  rows: SessionOverviewItem[], selected: string | undefined, current?: string
): SessionOverviewItem | undefined {
  if (selected !== undefined) return rows.find(row => row.tmuxSession && row.id === selected);
  return rows.find(row => row.tmuxSession && row.id === current) ?? rows.find(row => row.tmuxSession);
}

interface CmuxTerminal {
  tty: string;
  workspace_id: string;
  surface_id: string;
  window_id?: string;
  runtime_surface_ready: boolean;
}

/** A tmux client belongs to the outer terminal's TTY, not the HUD pane's PTY. */
async function focusCmuxTerminal(pane: string): Promise<boolean> {
  const clientArgs = ['-u', 'list-clients', '-t', pane, '-F', '#{client_pid}\t#{client_tty}\t#{CMUX_SURFACE_ID}'];
  const client = await exec('tmux', clientArgs, { timeout: 1500 });
  const clients = client.stdout.trimEnd().split('\n');
  const [pid, tty, surface] = clients[0].split('\t');
  if (clients.length !== 1 || !pid || !tty?.startsWith('/dev/') || !surface) return false;

  const cmux = process.env.CMUX_LIVE_TMUX_CONTEXT_REAL_CLI || process.env.CMUX_BUNDLED_CLI_PATH || 'cmux';
  const result = await exec(cmux, ['rpc', 'debug.terminals', '{}'], { timeout: 2000, maxBuffer: 4 * 1024 * 1024 });
  const { terminals }: { terminals: CmuxTerminal[] } = JSON.parse(result.stdout);
  // Moving a tab to another workspace preserves its surface ID and client TTY.
  const matches = terminals.filter(terminal => terminal.runtime_surface_ready === true && terminal.tty === tty.slice('/dev/'.length));
  if (matches.length !== 1) return false;
  const target = matches[0];
  if (target.surface_id !== surface || !target.workspace_id) return false;
  // The RPC may have overlapped another detach/attach, including TTY reuse.
  if ((await exec('tmux', clientArgs, { timeout: 1500 })).stdout !== client.stdout) return false;
  const args = ['focus-panel', '--panel', target.surface_id, '--workspace', target.workspace_id];
  if (target.window_id) args.push('--window', target.window_id);
  await exec(cmux, args, { timeout: 2000 });
  return true;
}

/** Validate the advertised binding again at activation time; never jump on a stale row. */
export async function focusSession(tmuxSession: string | undefined, expectedSessionId?: string): Promise<boolean> {
  if (!tmuxSession)
    return false;
  try {
    const { stdout } = await exec('tmux', ['show-option', '-qv', '-t', tmuxSession, '@codex_hud_main_pane'], { timeout: 1500 });
    const pane = stdout.trim();
    if (!/^%\d+$/.test(pane))
      return false;
    if (expectedSessionId) {
      const bound = await exec('tmux', ['show-option', '-qv', '-t', tmuxSession, '@codex_hud_bound'], { timeout: 1500 });
      const value = JSON.parse(Buffer.from(bound.stdout.trim(), 'base64').toString('utf8'));
      const rowId = typeof value.sessionId === 'string' || (value.sessionId === null && value.freshPrompt === true)
        ? hudBindingRowId({ sessionId: value.sessionId, tmuxSession }) : null;
      if (rowId !== expectedSessionId || value.tmuxSession !== tmuxSession ||
        value.namespace !== getCodexDataNamespace() || !await isHudBindingOwnerAlive(value))
        return false;
    }
    const format = '#{session_name}\t#{pane_dead}\t#{window_active}\t#{CMUX_WORKSPACE_ID}\t#{CMUX_SURFACE_ID}';
    // Non-UTF-8 tmux command clients sanitize field separators into underscores.
    const target = await exec('tmux', ['-u', 'display-message', '-p', '-t', pane, format], { timeout: 1500 });
    const [owner, dead, windowActive, workspace = '', surface = ''] = target.stdout.trimEnd().split('\t');
    if (owner !== tmuxSession || dead !== '0') return false;

    if (tmuxSession !== process.env.CODEX_HUD_TMUX_SESSION) {
      // A renderer can outlive a reattach. Read the current client of its own
      // pane before considering a tmux switch, even when it started outside cmux.
      const source = process.env.TMUX_PANE || process.env.CODEX_HUD_TMUX_SESSION;
      const sourceTarget = source ? ['-t', source] : [];
      const listing = await exec('tmux', ['-u', 'list-clients', ...sourceTarget, '-F', '#{client_name}\t#{CMUX_SURFACE_ID}\t#{CMUX_WORKSPACE_ID}'], { timeout: 1500 });
      const clients = listing.stdout.trimEnd().split('\n');
      if (clients.length !== 1 || !clients[0]) return false;
      const [client, sourceSurface, sourceWorkspace] = clients[0].split('\t');
      if (surface || workspace || sourceSurface || sourceWorkspace) {
        if (!await focusCmuxTerminal(pane)) return false;
      } else {
        await exec('tmux', ['switch-client', '-c', client, '-t', pane], { timeout: 1500 });
      }
    }
    if (windowActive === '0') await exec('tmux', ['select-window', '-t', pane], { timeout: 1500 });
    await exec('tmux', ['select-pane', '-t', pane], { timeout: 1500 });
    return true;
  }
  catch {
    return false;
  }
}
