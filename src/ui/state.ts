import { execFile } from 'node:child_process';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import type { HudData, SessionOverviewItem, HudDisplayMode, OverviewFilter } from '../types.js';
import { sessionTitle } from '../utils/privacy.js';
import { exactSession, publisherPane } from '../utils/tmux-server.js';
import { sanitizeTerminalText } from '../render/colors.js';
import { compactSessionTitle } from '../render/session-title.js';
import { editorGraphemes } from './line-editor.js';
import { attentionKind, isWorkingPhase } from '../utils/detector-phases.js';
import { getCodexDataNamespace } from '../utils/codex-path.js';
import { bindingIssues, observerMatches, DIAGNOSTICS_OPTION, recentDiagnostic, sameSession } from '../utils/diagnostics-contract.js';
import { publisherId, writeSessionOptions } from '../observer/publication.js';
import { hudBindingRowId, isHudBindingOwnerAlive, listOpenHudBindings } from '../collectors/open-huds.js';
import { historyKey, historyOption, readHistory, recordVisit, type HistoryAddress, type HistoryEntry } from './session-history.js';
const exec = promisify(execFile);
export async function saveWorkingDirectory(session: string | undefined, cwd: string): Promise<void> {
  if (!session) return;
  await writeSessionOptions(session, { '@codex_hud_cwd': cwd }, 1500);
}
export interface UiPreferences {
  mode: HudDisplayMode;
  details: 'compact' | 'full';
  tools: 'targets' | 'full' | 'off';
  layout: 'standard' | 'coexist';
  label: string;
  filter: OverviewFilter;
  group: 'status' | 'project';
  pinned: string[];
}
export type PreferenceSources = Record<keyof UiPreferences, 'env' | 'preferences' | 'default'>;
const option = '@codex_hud_ui';
const keys = { mode: 'CODEX_HUD_MODE', details: 'CODEX_HUD_DETAILS', tools: 'CODEX_HUD_TOOL_DETAILS', layout: 'CODEX_HUD_LAYOUT', label: 'CODEX_HUD_LABEL' } as const;
const choices = {
  mode: ['single', 'overview'], details: ['compact', 'full'], tools: ['targets', 'full', 'off'],
  layout: ['standard', 'coexist'], group: ['status', 'project'],
  filter: ['all', 'attention', 'running', 'waiting', 'completed', 'live', 'active', 'unread'],
} as const;
export function normalizePreferences(raw: unknown): UiPreferences {
  const defaults: UiPreferences = { mode: 'single', details: 'compact', tools: 'targets', layout: 'standard', label: '',
    filter: 'all', group: 'status', pinned: [] };
  if (!raw || typeof raw !== 'object')
    return defaults;
  const values = raw as Record<string, unknown>;
  for (const key of Object.keys(choices) as (keyof typeof choices)[]) {
    if ((choices[key] as readonly unknown[]).includes(values[key]))
      Object.assign(defaults, { [key]: values[key] });
  }
  if (typeof values.label === 'string')
    defaults.label = editorGraphemes(sanitizeTerminalText(values.label)).join('');
  if (Array.isArray(values.pinned)) {
    // Keep the encoded tmux preference well inside the 16 KiB read budget.
    defaults.pinned = [...new Set(values.pinned.filter((id): id is string =>
      typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id)))].slice(0, 32);
  }
  return defaults;
}
function seeds(): Record<string, string | undefined> { return Object.fromEntries(Object.entries(keys).map(([k, v]) => [k, process.env[v]])); }

export const receiptsOption = '@codex_hud_read';
type UiOption = typeof option | typeof receiptsOption;
function decodeOption(encoded?: string): unknown {
  if (!encoded || encoded.length > 16384) return;
  try { return JSON.parse(Buffer.from(encoded, 'base64').toString('utf8')); }
  catch { return; } // Ignore a malformed option without discarding its sibling.
}

/** Serialize per option. A newer snapshot supersedes queued writes and retries. */
const uiWrites = new Map<string, { value: string; result: Promise<boolean> }>();
export function writeUiState(session: string | undefined, name: UiOption, state: unknown): Promise<boolean> {
  if (!session) return Promise.resolve(false);
  const key = name + ':' + (publisherId() ?? session);
  const value = Buffer.from(JSON.stringify(state)).toString('base64');
  const previous = uiWrites.get(key);
  if (previous?.value === value) return previous.result;
  const write = async (): Promise<boolean> => {
    for (let attempt = 0; uiWrites.get(key)?.result === result; attempt++) {
      try {
        // tmux -q reports success even if the target disappeared.
        await writeSessionOptions(session, { [name]: value }, 1500);
        return uiWrites.get(key)?.result === result;
      } catch (error) {
        if (uiWrites.get(key)?.result !== result) return false;
        if (attempt > 0) {
          uiWrites.delete(key);
          throw error;
        }
        await delay(180);
      }
    }
    return false;
  };
  const result: Promise<boolean> = (previous?.result ?? Promise.resolve()).then(write, write);
  uiWrites.set(key, { value, result });
  return result;
}

/** A single startup snapshot. Both options are base64 so an empty field stays unambiguous. */
export async function loadUiState(session?: string, sid = publisherId()): Promise<{ preferences: UiPreferences; receipts: unknown; sources: PreferenceSources }> {
  let preferences: unknown;
  let receipts: unknown;
  if (session) {
    const format = `#{${option}}\t#{${receiptsOption}}`;
    try {
      const { stdout } = await exec('tmux', ['display-message', '-p', '-t', exactSession(sid ?? session), format],
        { timeout: 1500, maxBuffer: 2 * 16384 + 2 });
      const [ui, read] = stdout.trimEnd().split('\t');
      preferences = decodeOption(ui);
      receipts = decodeOption(read);
      if (preferences) uiWrites.set(option + ':' + (sid ?? session), { value: ui, result: Promise.resolve(true) });
      else uiWrites.delete(option + ':' + (sid ?? session));
    } catch { /* An unavailable tmux session uses the launch defaults. */ }
  }
  const env = seeds();
  const saved = preferences as {
    preferences?: unknown;
    seeds?: Record<string, string>;
  } | undefined;
  const prior = saved?.preferences as Partial<UiPreferences> | undefined;
  const values = normalizePreferences(prior);
  const sources = {} as PreferenceSources;
  for (const key of [...Object.keys(choices), 'label', 'pinned'] as (keyof UiPreferences)[]) {
    const value = prior?.[key];
    const valid = key === 'pinned' ? Array.isArray(value) : key === 'label' ? typeof value === 'string' :
      (choices[key] as readonly unknown[]).includes(value);
    sources[key] = valid ? 'preferences' : 'default';
  }
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && ((key === 'tools' && value === 'off') || !saved?.seeds || saved.seeds[key] !== value)) {
      Object.assign(values, { [key]: value });
      const field = key as keyof typeof keys;
      sources[field] = field === 'label' || (choices[field] as readonly string[]).includes(value) ? 'env' : 'default';
    }
  }
  return { preferences: normalizePreferences(values), receipts, sources };
}
export function savePreferences(session: string | undefined, preferences: UiPreferences): Promise<boolean> {
  return writeUiState(session, option, { version: 1, preferences, seeds: seeds() });
}
/** Retain known alerts while catching up, never infer ordinary work or
 * completion from a partial read. Only pane approvals survive a log error. */
export function overviewStatus(row: SessionOverviewItem) {
  const ready = row.neverStarted || row.freshPrompt;
  const readable = !ready && !row.unavailable;
  const current = readable && !row.refreshing;
  const questions = readable ? row.pendingQuestionCount ?? 0 : 0;
  const attention = ready ? undefined : attentionKind(row.turnActivity?.phase, questions, row.unavailable);
  const turn = current || attention === 'approvals' || (readable && attention === 'issues') ? row.turnActivity : undefined;
  const phase = ready ? 'ready' : attention === 'approvals' ? 'awaiting-approval'
    : row.unavailable ? 'unavailable' : row.refreshing && !attention ? 'updating'
    : questions && (!turn || turn.phase === 'idle') ? 'waiting' : turn?.phase;
  return { current, turn, questions, attention, phase } as const;
}
export function needsAttention(row: SessionOverviewItem): boolean {
  return overviewStatus(row).attention !== undefined;
}
/** Open bindings already passed the collector's owner and pane checks. */
export function isLiveOverviewTarget(row: SessionOverviewItem): boolean {
  if (!row.tmuxSession || row.turnActivity?.phase === 'exited') return false;
  return !row.targets || row.targets.some(target => target.tmuxSession === row.tmuxSession &&
    target.tmuxPane === row.tmuxPane && !target.codexExited);
}
export function matchesFilter(row: SessionOverviewItem, filter: OverviewFilter, selected?: string): boolean {
  if (filter === 'all') return true;
  if (filter === 'attention') return needsAttention(row);
  if (filter === 'unread') return Boolean(row.unread) || row.id === selected;
  if (filter === 'live') return isLiveOverviewTarget(row);
  const { turn, attention } = overviewStatus(row);
  if (filter === 'active') {
    // Reading a completion should not remove the row under the user's cursor.
    if (row.id === selected || row.pinned || row.unread) return true;
    return !!attention || isWorkingPhase(turn?.phase);
  }
  if (attention) return filter === 'waiting' && attention !== 'issues';
  return filter === 'running' ? isWorkingPhase(turn?.phase) : filter === 'completed' && turn?.phase === 'idle';
}
export function filteredSessions(rows: SessionOverviewItem[], filter: OverviewFilter, query = '', selected?: string): SessionOverviewItem[] {
  const needle = query.trim().normalize().toLowerCase();
  if (!needle && filter === 'all') return rows;
  const matches = (value?: string) => value?.normalize().toLowerCase().includes(needle);
  return rows.filter(row => {
    if (!matchesFilter(row, filter, selected)) return false;
    if (!needle) return true;
    const title = sessionTitle(row.title);
    return [title, row.label, row.projectName, row.tmuxSession, row.tmuxPane, row.id].some(matches) ||
      matches(compactSessionTitle(title, row.cwd, row.label));
  });
}
export function moveSelection(rows: SessionOverviewItem[], selected: string | undefined, delta: number): string | undefined {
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
  if (selected !== undefined) return rows.find(row => row.id === selected);
  return rows.find(row => row.id === current) ?? rows.find(row => row.tmuxSession) ?? rows[0];
}

/** The search editor owns its cursor. A read row retained under the ordinary
 * cursor must not leak into the editor's preview, navigation or confirmation. */
export function resolveOverviewSelection(sessions: SessionOverviewItem[], data: Pick<HudData,
  'overviewFilter' | 'overviewSearch' | 'overviewSelectionId' | 'overviewSelfSessionId' |
  'overviewSearching' | 'overviewSearchSelectionId'>) {
  const cursor = data.overviewSearching ? undefined : data.overviewSelectionId;
  const rows = filteredSessions(sessions, data.overviewFilter ?? 'all', data.overviewSearch, cursor);
  const selectionId = data.overviewSearching
    ? data.overviewSearchSelectionId ?? (data.overviewSearch?.trim() ? rows[0]?.id : undefined)
    : cursor;
  return { rows, selectionId, selected: selectedSession(rows, selectionId, data.overviewSelfSessionId) };
}

/** Scan from the actual cursor, including when it is on a quiet row.
 * Looking up the cursor in an already filtered list would restart at row 1. */
export function nextAttention(rows: SessionOverviewItem[], selected: string | undefined, delta: 1 | -1): string | undefined {
  let index = rows.findIndex(row => row.id === selected);
  if (index === -1 && delta < 0) index = 0;
  for (let remaining = rows.length; remaining > 0; remaining--) {
    index = (index + delta + rows.length) % rows.length;
    if (needsAttention(rows[index])) return rows[index].id;
  }
}

interface CmuxTerminal {
  tty: string;
  workspace_id: string;
  surface_id: string;
  window_id?: string;
  runtime_surface_ready: boolean;
}

const CMUX_SOCKET_KEYS = [
  'CMUX_SOCKET_PATH',
  'CMUX_SOCKET_CAPABILITY',
  'CMUX_SOCKET_PASSWORD',
  'CMUX_TUI_SOCKET',
  'CMUX_MUX_SOCKET',
  'CMUX_TUI_SESSION_ID',
] as const;
type CmuxSocketKey = typeof CMUX_SOCKET_KEYS[number];

async function readTmuxSocketEnv(args: string[]): Promise<Partial<Record<CmuxSocketKey, string>>> {
  try {
    const { stdout } = await exec('tmux', ['-u', 'show-environment', ...args], { timeout: 1500 });
    const vars: Partial<Record<CmuxSocketKey, string>> = {};
    for (const line of stdout.split('\n')) {
      const idx = line.indexOf('=');
      if (idx <= 0) continue;
      const key = line.slice(0, idx) as CmuxSocketKey;
      if ((CMUX_SOCKET_KEYS as readonly string[]).includes(key)) {
        const value = line.slice(idx + 1);
        if (value) vars[key] = value;
      }
    }
    return vars;
  } catch {
    return {};
  }
}

function hasSocketCredential(vars: Partial<Record<CmuxSocketKey, string>>): boolean {
  return Boolean(vars.CMUX_SOCKET_CAPABILITY || vars.CMUX_SOCKET_PASSWORD);
}

function hasCmuxV2Socket(vars: Partial<Record<CmuxSocketKey, string>>): boolean {
  return Boolean(vars.CMUX_TUI_SOCKET || vars.CMUX_MUX_SOCKET);
}

/**
 * Read live cmux socket credentials dynamically from tmux session/global env
 * (falling back to process.env) for a single cmux invocation, without keeping
 * credentials in the long-lived HUD process env.
 */
async function resolveCmuxExecEnv(targetPane: string): Promise<NodeJS.ProcessEnv> {
  const sourceTarget = process.env.TMUX_PANE || process.env.CODEX_HUD_TMUX_SESSION;
  const distinctSource = sourceTarget && sourceTarget !== targetPane ? sourceTarget : undefined;
  const [sourceVars, targetVars, globalVars] = await Promise.all([
    distinctSource ? readTmuxSocketEnv(['-t', distinctSource]) : Promise.resolve({} as Partial<Record<CmuxSocketKey, string>>),
    readTmuxSocketEnv(['-t', targetPane]),
    readTmuxSocketEnv(['-g']),
  ]);
  const procVars: Partial<Record<CmuxSocketKey, string>> = {};
  for (const key of CMUX_SOCKET_KEYS) {
    if (process.env[key]) procVars[key] = process.env[key];
  }

  const scopes: Array<{ vars: Partial<Record<CmuxSocketKey, string>>; pane?: string }> = [];
  if (distinctSource) scopes.push({ vars: sourceVars, pane: /^%\d+$/.test(distinctSource) ? distinctSource : undefined });
  scopes.push({ vars: targetVars, pane: /^%\d+$/.test(targetPane) ? targetPane : undefined });
  scopes.push({ vars: globalVars });
  scopes.push({ vars: procVars });

  const resolved: Partial<Record<CmuxSocketKey, string>> = {};
  let credPane: string | undefined;
  const completeScope =
    scopes.find(scope => Boolean(scope.vars.CMUX_SOCKET_PATH) && hasSocketCredential(scope.vars)) ||
    scopes.find(scope => hasCmuxV2Socket(scope.vars));
  if (completeScope) {
    Object.assign(resolved, completeScope.vars);
    if (hasSocketCredential(completeScope.vars)) {
      credPane = completeScope.pane;
    }
  } else {
    for (const key of CMUX_SOCKET_KEYS) {
      for (const scope of scopes) {
        if (scope.vars[key]) {
          resolved[key] = scope.vars[key];
          if (!credPane && (key === 'CMUX_SOCKET_CAPABILITY' || key === 'CMUX_SOCKET_PASSWORD') && scope.pane) {
            credPane = scope.pane;
          }
          break;
        }
      }
    }
  }

  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const key of CMUX_SOCKET_KEYS) {
    if (resolved[key]) childEnv[key] = resolved[key];
    else delete childEnv[key];
  }
  delete childEnv.CMUX_LAUNCH_CREDENTIAL;
  delete childEnv.CMUX_TUI_SHELL_STATE;
  delete childEnv.CMUX_TUI_TERMINAL_ID;
  if (credPane) {
    childEnv.TMUX_PANE = credPane;
  } else {
    // Credentials came from tmux global env or process.env rather than a
    // session env (or cmux 2.0 daemon sockets need no per-pane capability);
    // avoid letting cmux_live_router.sh wipe them against an unrelated pane.
    delete childEnv.TMUX;
    delete childEnv.TMUX_PANE;
  }
  return childEnv;
}

async function execCmux(args: string[], env: NodeJS.ProcessEnv, maxBuffer?: number, signal?: AbortSignal) {
  const explicit = process.env.CMUX_LIVE_TMUX_CONTEXT_REAL_CLI;
  const candidates = explicit ? [explicit] : ['cmux', path.join(os.homedir(), '.local', 'bin', 'cmux')];
  if (!explicit && process.env.CMUX_BUNDLED_CLI_PATH) {
    candidates.push(process.env.CMUX_BUNDLED_CLI_PATH);
  }
  let lastError: unknown;
  for (const bin of candidates) {
    try {
      return await exec(bin, args, { timeout: 2000, env, signal, ...(maxBuffer ? { maxBuffer } : {}) });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        lastError = error;
        continue;
      }
      throw error;
    }
  }
  throw lastError;
}

/** A switch-client can overwrite the session environment, but not the attaching client's original identity. */
async function readClientCmuxId(pid: string, kind: 'surface' | 'terminal'): Promise<string | undefined> {
  if (!/^\d+$/.test(pid)) return undefined;
  try {
    const { stdout } = await exec('ps', ['eww', '-p', pid, '-o', 'command='], { timeout: 1500, maxBuffer: 1024 * 1024 });
    const prefix = kind === 'terminal' ? 'CMUX_TUI_TERMINAL_ID=' : 'CMUX_SURFACE_ID=';
    let panelId: string | undefined;
    for (const token of stdout.split(/\s+/)) {
      if (token.startsWith(prefix)) {
        const value = token.slice(prefix.length);
        if (value) return value;
      } else if (kind === 'surface' && !panelId && token.startsWith('CMUX_PANEL_ID=')) {
        const value = token.slice('CMUX_PANEL_ID='.length);
        if (value) panelId = value;
      }
    }
    return panelId;
  } catch {
    return undefined;
  }
}

async function cmuxFocusArgs(cmuxEnv: NodeJS.ProcessEnv, pid: string, tty: string, surface: string, terminal?: string) {
  if (terminal) {
    if (await readClientCmuxId(pid, 'terminal') !== terminal) return;
    const { stdout } = await execCmux(['--json', 'terminal', 'list'], cmuxEnv, 4 * 1024 * 1024);
    const rows = JSON.parse(stdout);
    if (!Array.isArray(rows)) return;
    const matches = rows.filter(row => row?.id === terminal);
    const tabs = matches[0]?.tab_ids;
    if (matches.length !== 1 || matches[0].running !== true || !Array.isArray(tabs) || tabs.length !== 1 ||
        typeof tabs[0] !== 'string' || !/^tab_[a-zA-Z0-9_-]+$/.test(tabs[0])) return;
    return ['tab', tabs[0], 'focus'];
  }
  const result = await execCmux(['rpc', 'debug.terminals', '{}'], cmuxEnv, 4 * 1024 * 1024);
  const { terminals }: { terminals: CmuxTerminal[] } = JSON.parse(result.stdout);
  // Moving a tab to another workspace preserves its surface ID and client TTY.
  const ttyName = tty.slice('/dev/'.length);
  const ttyMatches = terminals.filter(terminal => terminal.runtime_surface_ready === true && terminal.tty === ttyName);
  let target: CmuxTerminal | undefined;
  if (ttyMatches.length === 1) {
    if (surface && ttyMatches[0].surface_id === surface) {
      target = ttyMatches[0];
    }
  } else if (ttyMatches.length === 0) {
    const clientSurface = await readClientCmuxId(pid, 'surface');
    if (clientSurface) {
      const surfaceMatches = terminals.filter(
        terminal => terminal.runtime_surface_ready === true && terminal.surface_id === clientSurface
      );
      if (surfaceMatches.length === 1) target = surfaceMatches[0];
    }
  }
  if (!target || !target.workspace_id) return;
  const args = ['focus-panel', '--panel', target.surface_id, '--workspace', target.workspace_id];
  if (target.window_id) args.push('--window', target.window_id);
  return args;
}

/** A tmux client belongs to the outer terminal's TTY, not the HUD pane's PTY. */
async function focusCmuxTerminal(pane: string, terminal: string | undefined, bindingStillCurrent: () => Promise<boolean>, signal: AbortSignal) {
  const clientArgs = ['-u', 'list-clients', '-t', pane, '-F', '#{client_pid}\t#{client_tty}\t#{CMUX_SURFACE_ID}\t#{client_created}'];
  const client = await exec('tmux', clientArgs, { timeout: 1500 });
  const clients = client.stdout.trimEnd().split('\n');
  const [pid, tty, surface, created] = clients[0].split('\t');
  if (clients.length !== 1 || !pid || !tty?.startsWith('/dev/')) return false;
  const cmuxEnv = await resolveCmuxExecEnv(pane);
  const args = await cmuxFocusArgs(cmuxEnv, pid, tty, surface, terminal);
  if (!args) return false;
  // The RPC may overlap a detach, TTY reuse, /resume or a HUD restart.
  const [latestClient, sameBinding] = await Promise.all([exec('tmux', clientArgs, { timeout: 1500 }), bindingStillCurrent()]);
  if (latestClient.stdout !== client.stdout || !sameBinding || signal.aborted) return false;
  await execCmux(args, cmuxEnv, undefined, signal);
  return { key: clientKey(pid, created) };
}

async function readFocusTarget(pane: string, tmuxSession: string, expected?: string) {
  // One tmux observation ties the advertised owner, main pane and outer tab together.
  const format = ['#{session_name}', '#{session_id}', '#{@codex_hud_main_pane}', '#{pane_dead}', '#{window_active}',
    '#{CMUX_WORKSPACE_ID}', '#{CMUX_SURFACE_ID}', '#{@codex_hud_bound}', `#{${DIAGNOSTICS_OPTION}}`,
    publisherPane, `#{${historyOption}}`, '#{CMUX_TUI_TERMINAL_ID}', '#{pane_pid}', '#{@codex_hud_supervisor}'].join('\t');
  const { stdout } = await exec('tmux', ['-u', 'display-message', '-p', '-t', pane, format], { timeout: 1500 });
  const [name, session, main, dead, active, workspace, surface, encoded = '', diagnostics = '', hud = '', history = '', terminal, panePid, supervisor] =
    stdout.trimEnd().split('\t');
  if (name !== tmuxSession || !/^\$\d+$/.test(session) || main !== pane || dead !== '0') return null;
  let ownerPid: number | undefined, ownerStartedAt: number | undefined;
  if (expected) {
    if (!/^[A-Za-z0-9+/]+=*$/.test(encoded)) return null;
    const value = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
    if (!sameSession(value, tmuxSession, session) || value.namespace !== getCodexDataNamespace() || value.codexExited === true ||
      !(typeof value.sessionId === 'string' || (value.sessionId === null && value.freshPrompt === true)) ||
      hudBindingRowId(value) !== expected || !await isHudBindingOwnerAlive(value)) return null;
    ownerPid = value.ownerPid;
    ownerStartedAt = value.ownerStartedAt;
    // A failed publish can leave a live PID advertising its previous thread.
    // Legacy HUDs may not publish diagnostics. When present, both records
    // must agree and belong to the selected pane at the time of activation.
    if (hud === pane && (!diagnostics || !ownerPid || !ownerStartedAt)) return null;
    if (diagnostics && ownerPid !== undefined) {
      if (!/^[A-Za-z0-9+/]+=*$/.test(diagnostics)) return null;
      const runtime = JSON.parse(Buffer.from(diagnostics, 'base64').toString('utf8'));
      if (hud === pane && !observerMatches(runtime, panePid, supervisor)) return null;
      if (runtime.namespace !== value.namespace || !recentDiagnostic(Date.parse(runtime.updatedAt)) ||
          bindingIssues({ session: tmuxSession, sid: session, main: pane, namespace: value.namespace }, runtime, value).length) return null;
    }
  }
  return { session, active, workspace, surface, terminal, ownerPid, ownerStartedAt, hud, history, encoded: expected ? encoded : '',
    diagnostics: expected && ownerPid !== undefined ? diagnostics : '' };
}

function clientKey(pid: string, created: string): string | undefined {
  return /^\d+$/.test(pid) && /^\d+$/.test(created) ? pid + ':' + created : undefined;
}

function every(checks: string[]): string {
  return checks.reduce((a, b) => `#{&&:${a},${b}}`);
}

/** A panel lease carries the client that actually opened it. Re-read the
 * client list before every navigation. A missing claim is single-client only. */
async function readSender(expected?: string) {
  const source = process.env.TMUX_PANE || process.env.CODEX_HUD_TMUX_SESSION;
  const format = ['#{client_name}', '#{CMUX_SURFACE_ID}', '#{CMUX_WORKSPACE_ID}', '#{client_pid}',
    '#{client_created}', '#{session_id}', '#{session_name}', '#{@codex_hud_main_pane}', publisherPane,
    `#{${historyOption}}`, '#{session_attached_list}', '#{L:1}', '#{@codex_hud_bound}', '#{CMUX_TUI_TERMINAL_ID}'].join('\t');
  const { stdout } = await exec('tmux', ['-u', 'list-clients', ...(source ? ['-t', source] : []), '-F', format], { timeout: 1500 });
  const clients = stdout.trimEnd().split('\n');
  const matching = expected ? clients.filter(line => {
    const [, , , pid, created] = line.split('\t');
    return clientKey(pid, created) === expected;
  }) : clients;
  if (matching.length !== 1 || !matching[0]) return;
  const [client, surface, workspace, pid, created, session, name, main, hud, history = '', attached, loop, bound = '', terminal] =
    matching[0].split('\t');
  const key = clientKey(pid, created);
  if (!key || (clients.length > 1 && !loop) || !/^[\w./-]+$/.test(client) || !/^\$\d+$/.test(session) ||
      (publisherId() ? session !== publisherId() : process.env.CODEX_HUD_TMUX_SESSION && name !== process.env.CODEX_HUD_TMUX_SESSION) ||
      (process.env.CODEX_HUD_MAIN_PANE && main !== process.env.CODEX_HUD_MAIN_PANE) ||
      (process.env.TMUX_PANE && hud && hud !== process.env.TMUX_PANE)) return;
  // Re-evaluate the sender inside the same tmux command that activates the
  // destination. A preflight alone leaves a race with a manual switch-client.
  const sessionChecks = [`#{==:#{session_id},${session}}`];
  if (!expected || !loop) {
    sessionChecks.push('#{==:#{session_attached},1}');
    if (attached) sessionChecks.push(`#{==:#{session_attached_list},${client}}`);
  }
  if (/^%\d+$/.test(hud)) sessionChecks.push(`#{==:${publisherPane},${hud}}`);
  if (/^%\d+$/.test(main)) sessionChecks.push(`#{==:#{@codex_hud_main_pane},${main}}`);
  if (/^[A-Za-z0-9+/]+=*$/.test(bound)) sessionChecks.push(`#{==:#{@codex_hud_bound},${bound}}`);
  // Within a client loop tmux's session_id still refers to the format
  // target. Nest the loop inside the source session and compare the
  // client's *own* session so a manual switch always wins.
  if (loop) sessionChecks.push(`#{m:*1*,#{L:${every([
    `#{==:#{client_name},${client}}`, `#{==:#{client_pid},${pid}}`, `#{==:#{client_created},${created}}`,
    '#{==:#{client_session},#{session_name}}',
  ])}}}`);
  const checks = [`#{m:*1*,#{S:${every(sessionChecks)}}}`];
  const binding = decodeOption(bound) as { namespace: string; tmuxSession: string; sessionId: string | null } | undefined;
  const address = (id?: string): HistoryAddress | undefined => id && binding && sameSession(binding, name, session) &&
    binding.namespace === getCodexDataNamespace() && hudBindingRowId(binding) === id && main === process.env.CODEX_HUD_MAIN_PANE &&
    hud === process.env.TMUX_PANE && /^%\d+$/.test(main) && /^%\d+$/.test(hud)
    ? { id, tmuxSession: name, tmuxPane: hud, main } : undefined;
  return { client, surface, workspace, terminal, key, session, history, address, checks };
}

function trail(sender: NonNullable<Awaited<ReturnType<typeof readSender>>>, id?: string): HistoryEntry[] {
  const from = sender.address(id);
  return from ? readHistory(sender.history, historyKey(getCodexDataNamespace(), sender.key, from)) : [];
}

export async function recentSessions(currentId?: string, client?: string): Promise<HistoryEntry[]> {
  if (!currentId) return [];
  try {
    const sender = await readSender(client);
    const entries = sender ? trail(sender, currentId) : [];
    if (!entries.length) return [];
    // One inventory for the entire list. Activation checks the exact
    // destination again, including diagnostics and the main pane.
    const live = await listOpenHudBindings();
    return entries.filter(item => live.some(binding => !binding.codexExited && binding.tmuxSession === item.tmuxSession &&
      binding.tmuxPane === item.tmuxPane && hudBindingRowId(binding) === item.id));
  } catch {
    return [];
  }
}

let navigation: AbortController | undefined;
export function cancelNavigation(): void {
  navigation?.abort();
  navigation = undefined;
}

function beginNavigation(): AbortSignal {
  cancelNavigation();
  navigation = new AbortController();
  return navigation.signal;
}

/** A displayed history item may expire, or the client may have changed
 * between opening the list and pressing Enter. Validate its exact trail. */
export async function focusPreviousSession(currentId: string | undefined, selected?: HistoryEntry, client?: string): Promise<boolean> {
  const signal = beginNavigation();
  if (!currentId) return false;
  const sender = await readSender(client).catch(() => undefined);
  if (!sender || signal.aborted) return false;
  // Quick return must never silently skip a stale entry and open the next
  // one. Only the picker lets the user explicitly choose an older target.
  const entries = trail(sender, currentId);
  const row = selected ? entries.find(item => item.origin === selected.origin && item.at === selected.at &&
    item.tmuxSession === selected.tmuxSession && item.id === selected.id && item.tmuxPane === selected.tmuxPane &&
    item.main === selected.main) : entries[0];
  if (!row || signal.aborted) return false;
  return focusSession(row.tmuxSession, row.id, currentId, row.tmuxPane, { previous: row, client });
}

/** Validate the advertised binding again at activation time; never jump on a stale row. */
export async function focusSession(
  tmuxSession: string | undefined, expectedSessionId?: string, fromId?: string, expectedHud?: string,
  { previous, client }: { previous?: HistoryEntry; client?: string } = {}
): Promise<boolean> {
  const signal = beginNavigation();
  if (!tmuxSession) return false;
  try {
    const { stdout } = await exec('tmux', ['show-option', '-qv', '-t', exactSession(tmuxSession), '@codex_hud_main_pane'],
      { timeout: 1500, signal });
    const pane = stdout.trim();
    if (!/^%\d+$/.test(pane) || (previous && pane !== previous.main)) return false;
    const initial = await readFocusTarget(pane, tmuxSession, expectedSessionId);
    if (!initial || signal.aborted || (expectedHud && initial.hud !== expectedHud)) return false;
    const commands: string[] = [];
    const checks = [`#{==:#{session_id},${initial.session}}`, `#{==:#{@codex_hud_main_pane},${pane}}`, '#{==:#{pane_dead},0}'];
    let target = initial;
    let destinationClient: string | undefined;
    let sender: Awaited<ReturnType<typeof readSender>>;
    if (tmuxSession !== process.env.CODEX_HUD_TMUX_SESSION) {
      const source = await readSender(client);
      if (!source || signal.aborted || (fromId && process.env.CODEX_HUD_MAIN_PANE && !source.address(fromId)) ||
          (previous && !trail(source, fromId).some(row =>
        row.origin === previous.origin && row.at === previous.at && row.id === previous.id &&
        row.tmuxPane === previous.tmuxPane && row.main === previous.main))) return false;
      sender = source;
      checks.push(...source.checks);
      const verify = async () => {
        const [current, live] = await Promise.all([readFocusTarget(pane, tmuxSession, expectedSessionId), readSender(client)]);
        if (signal.aborted || !current || !live || live.session !== source.session || live.key !== source.key ||
            live.client !== source.client || live.surface !== source.surface || live.workspace !== source.workspace ||
            live.terminal !== source.terminal || current.terminal !== initial.terminal ||
            current.session !== initial.session || current.ownerPid !== initial.ownerPid ||
            current.ownerStartedAt !== initial.ownerStartedAt || current.hud !== initial.hud) return;
        return current;
      };
      if (initial.terminal || source.terminal || initial.surface || initial.workspace || source.surface || source.workspace) {
        if (source.terminal && !initial.terminal) return false;
        const cmux = await focusCmuxTerminal(pane, initial.terminal, async () => !!await verify(), signal);
        if (!cmux) return false;
        destinationClient = cmux.key;
      } else {
        commands.push(`switch-client -c '${source.client}' -t ${pane}`);
        destinationClient = source.key;
      }
      const current = await verify();
      if (!current) return false;
      target = current;
    }
    if (target.active === '0') commands.push(`select-window -t ${pane}`);
    commands.push(`select-pane -t ${pane}`);
    if (sender && destinationClient && expectedSessionId && /^%\d+$/.test(target.hud)) {
      const to = { id: expectedSessionId, tmuxSession, tmuxPane: target.hud, main: pane };
      const key = historyKey(getCodexDataNamespace(), destinationClient, to);
      const next = recordVisit(target.history, key, tmuxSession, sender.address(fromId), trail(sender, fromId));
      if (next !== target.history) {
        // Another client may have visited the same destination since our read.
        if (/^[A-Za-z0-9+/]*=*$/.test(target.history))
          checks.push(`#{==:#{${historyOption}},${target.history}}`);
        commands.push(next ? `set-option -t ${pane} ${historyOption} ${next}` : `set-option -qu -t ${pane} ${historyOption}`);
      }
    }
    if (/^%\d+$/.test(target.hud)) checks.push(`#{==:${publisherPane},${target.hud}}`);
    if (target.encoded) checks.push(`#{==:#{@codex_hud_bound},${target.encoded}}`);
    if (target.diagnostics) checks.push(`#{==:#{${DIAGNOSTICS_OPTION}},${target.diagnostics}}`);
    const result = await exec('tmux', ['if-shell', '-F', '-t', pane, every(checks), commands.join(' ; '),
      'display-message -p unavailable'], { timeout: 1500, signal });
    return !signal.aborted && result.stdout.trim() !== 'unavailable';
  } catch {
    return false;
  }
}
