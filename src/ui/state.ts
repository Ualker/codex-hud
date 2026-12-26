import { execFile } from 'node:child_process';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import type { HudData, SessionOverviewItem, HudDisplayMode, OverviewFilter, TurnPhase } from '../types.js';
import { sessionTitle } from '../utils/privacy.js';
import { exactSession } from '../utils/tmux-server.js';
import { sanitizeTerminalText } from '../render/colors.js';
import { compactSessionTitle } from '../render/session-title.js';
import { editorGraphemes } from './line-editor.js';
import { attentionKind } from '../utils/detector-phases.js';
import { getCodexDataNamespace } from '../utils/codex-path.js';
import { bindingIssues, DIAGNOSTICS_OPTION, recentDiagnostic } from '../utils/diagnostics-contract.js';
import { hudBindingRowId, isHudBindingOwnerAlive } from '../collectors/open-huds.js';
const exec = promisify(execFile);
export async function saveWorkingDirectory(session: string | undefined, cwd: string): Promise<void> {
  if (!session) return;
  await exec('tmux', ['set-option', '-t', exactSession(session), '@codex_hud_cwd', cwd], { timeout: 1500 });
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
  const key = name + ':' + session;
  const value = Buffer.from(JSON.stringify(state)).toString('base64');
  const previous = uiWrites.get(key);
  if (previous?.value === value) return previous.result;
  const write = async (): Promise<boolean> => {
    for (let attempt = 0; uiWrites.get(key)?.result === result; attempt++) {
      try {
        // tmux -q reports success even if the target disappeared.
        await exec('tmux', ['set-option', '-t', exactSession(session), name, value], { timeout: 1500, maxBuffer: 16384 });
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
export async function loadUiState(session?: string): Promise<{ preferences: UiPreferences; receipts: unknown }> {
  let preferences: unknown;
  let receipts: unknown;
  if (session) {
    const format = `#{${option}}\t#{${receiptsOption}}`;
    try {
      const { stdout } = await exec('tmux', ['display-message', '-p', '-t', exactSession(session), format],
        { timeout: 1500, maxBuffer: 2 * 16384 + 2 });
      const [ui, read] = stdout.trimEnd().split('\t');
      preferences = decodeOption(ui);
      receipts = decodeOption(read);
      if (preferences) uiWrites.set(option + ':' + session, { value: ui, result: Promise.resolve(true) });
      else uiWrites.delete(option + ':' + session);
    } catch { /* An unavailable tmux session uses the launch defaults. */ }
  }
  const env = seeds();
  const saved = preferences as {
    preferences?: unknown;
    seeds?: Record<string, string>;
  } | undefined;
  const values = { ...normalizePreferences(saved?.preferences) };
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && (!saved?.seeds || saved.seeds[key] !== value))
      Object.assign(values, { [key]: value });
  }
  return { preferences: normalizePreferences(values), receipts };
}
export function savePreferences(session: string | undefined, preferences: UiPreferences): Promise<boolean> {
  return writeUiState(session, option, { version: 1, preferences, seeds: seeds() });
}
export function needsAttention(row: SessionOverviewItem): boolean {
  return attentionKind(row.turnActivity?.phase, row.pendingQuestionCount, row.unavailable) !== undefined;
}
export function isWorkingPhase(phase?: TurnPhase): boolean {
  return phase === 'thinking' || phase === 'running-tool' || phase === 'responding';
}
/** Open bindings already passed the collector's owner and pane checks. */
export function isLiveOverviewTarget(row: SessionOverviewItem): boolean {
  if (!row.tmuxSession || row.turnActivity?.phase === 'exited') return false;
  return !row.targets || row.targets.some(target => target.tmuxSession === row.tmuxSession && !target.codexExited);
}
function matchesFilter(row: SessionOverviewItem, filter: OverviewFilter, selected?: string): boolean {
  if (filter === 'all') return true;
  if (filter === 'attention') return needsAttention(row);
  if (filter === 'unread') return Boolean(row.unread) || row.id === selected;
  if (filter === 'live') return isLiveOverviewTarget(row);
  if (filter === 'active') {
    // Reading a completion should not remove the row under the user's cursor.
    if (row.id === selected || row.pinned || row.unread) return true;
    return needsAttention(row) || (!row.freshPrompt && !row.neverStarted && isWorkingPhase(row.turnActivity?.phase));
  }
  if (row.unavailable || row.neverStarted || row.freshPrompt) return false;
  const phase = row.turnActivity?.phase;
  if (phase === 'awaiting-approval' || (row.pendingQuestionCount ?? 0) > 0) return filter === 'waiting';
  return filter === 'running' ? isWorkingPhase(phase) : filter === 'completed' && phase === 'idle';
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

const CMUX_SOCKET_KEYS = ['CMUX_SOCKET_PATH', 'CMUX_SOCKET_CAPABILITY', 'CMUX_SOCKET_PASSWORD'] as const;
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
  const completeScope = scopes.find(scope => Boolean(scope.vars.CMUX_SOCKET_PATH) && hasSocketCredential(scope.vars));
  if (completeScope) {
    Object.assign(resolved, completeScope.vars);
    credPane = completeScope.pane;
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
  if (credPane) {
    childEnv.TMUX_PANE = credPane;
  } else {
    // Credentials came from tmux global env or process.env rather than a
    // session env; avoid letting cmux_live_router.sh wipe them against an
    // unrelated pane's empty session env.
    delete childEnv.TMUX;
    delete childEnv.TMUX_PANE;
  }
  return childEnv;
}

async function execCmux(args: string[], env: NodeJS.ProcessEnv, maxBuffer?: number) {
  const explicit = process.env.CMUX_LIVE_TMUX_CONTEXT_REAL_CLI;
  const candidates = explicit ? [explicit] : ['cmux', path.join(os.homedir(), '.local', 'bin', 'cmux')];
  if (!explicit && process.env.CMUX_BUNDLED_CLI_PATH) {
    candidates.push(process.env.CMUX_BUNDLED_CLI_PATH);
  }
  let lastError: unknown;
  for (const bin of candidates) {
    try {
      return await exec(bin, args, { timeout: 2000, env, ...(maxBuffer ? { maxBuffer } : {}) });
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

/** Fallback when surface.tty drifted: read immutable CMUX_SURFACE_ID from the outer tmux client process env. */
async function readClientSurfaceId(pid: string): Promise<string | undefined> {
  if (!/^\d+$/.test(pid)) return undefined;
  try {
    const { stdout } = await exec('ps', ['eww', '-p', pid, '-o', 'command='], { timeout: 1500, maxBuffer: 1024 * 1024 });
    let panelId: string | undefined;
    for (const token of stdout.split(/\s+/)) {
      if (token.startsWith('CMUX_SURFACE_ID=')) {
        const value = token.slice('CMUX_SURFACE_ID='.length);
        if (value) return value;
      } else if (!panelId && token.startsWith('CMUX_PANEL_ID=')) {
        const value = token.slice('CMUX_PANEL_ID='.length);
        if (value) panelId = value;
      }
    }
    return panelId;
  } catch {
    return undefined;
  }
}

/** A tmux client belongs to the outer terminal's TTY, not the HUD pane's PTY. */
async function focusCmuxTerminal(pane: string, bindingStillCurrent: () => Promise<boolean>): Promise<boolean> {
  const clientArgs = ['-u', 'list-clients', '-t', pane, '-F', '#{client_pid}\t#{client_tty}\t#{CMUX_SURFACE_ID}'];
  const client = await exec('tmux', clientArgs, { timeout: 1500 });
  const clients = client.stdout.trimEnd().split('\n');
  const [pid, tty, surface] = clients[0].split('\t');
  if (clients.length !== 1 || !pid || !tty?.startsWith('/dev/')) return false;

  const cmuxEnv = await resolveCmuxExecEnv(pane);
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
    const clientSurface = await readClientSurfaceId(pid);
    if (clientSurface) {
      const surfaceMatches = terminals.filter(
        terminal => terminal.runtime_surface_ready === true && terminal.surface_id === clientSurface
      );
      if (surfaceMatches.length === 1) target = surfaceMatches[0];
    }
  }
  if (!target || !target.workspace_id) return false;
  // The RPC may overlap a detach, TTY reuse, /resume or a HUD restart.
  const [latestClient, sameBinding] = await Promise.all([exec('tmux', clientArgs, { timeout: 1500 }), bindingStillCurrent()]);
  if (latestClient.stdout !== client.stdout || !sameBinding) return false;
  const args = ['focus-panel', '--panel', target.surface_id, '--workspace', target.workspace_id];
  if (target.window_id) args.push('--window', target.window_id);
  await execCmux(args, cmuxEnv);
  return true;
}

async function readFocusTarget(pane: string, tmuxSession: string, expected?: string) {
  // One tmux observation ties the advertised owner, main pane and outer tab together.
  const format = ['#{session_name}', '#{session_id}', '#{@codex_hud_main_pane}', '#{pane_dead}', '#{window_active}',
    '#{CMUX_WORKSPACE_ID}', '#{CMUX_SURFACE_ID}', '#{@codex_hud_bound}', `#{${DIAGNOSTICS_OPTION}}`].join('\t');
  const { stdout } = await exec('tmux', ['-u', 'display-message', '-p', '-t', pane, format], { timeout: 1500 });
  const [name, session, main, dead, active, workspace, surface, encoded = '', diagnostics = ''] = stdout.trimEnd().split('\t');
  if (name !== tmuxSession || !/^\$\d+$/.test(session) || main !== pane || dead !== '0') return null;
  let ownerPid: number | undefined, ownerStartedAt: number | undefined;
  if (expected) {
    if (!/^[A-Za-z0-9+/]+=*$/.test(encoded)) return null;
    const value = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
    if (value.tmuxSession !== tmuxSession || value.namespace !== getCodexDataNamespace() || value.codexExited === true ||
      !(typeof value.sessionId === 'string' || (value.sessionId === null && value.freshPrompt === true)) ||
      hudBindingRowId(value) !== expected || !await isHudBindingOwnerAlive(value)) return null;
    ownerPid = value.ownerPid;
    ownerStartedAt = value.ownerStartedAt;
    // A failed publish can leave a live PID advertising its previous thread.
    // Legacy HUDs may not publish diagnostics. When present, both records
    // must agree and belong to the selected pane at the time of activation.
    if (diagnostics && ownerPid !== undefined) {
      if (!/^[A-Za-z0-9+/]+=*$/.test(diagnostics)) return null;
      const runtime = JSON.parse(Buffer.from(diagnostics, 'base64').toString('utf8'));
      if (runtime.namespace !== value.namespace || !recentDiagnostic(Date.parse(runtime.updatedAt)) ||
          bindingIssues({ session: tmuxSession, main: pane, namespace: value.namespace }, runtime, value).length) return null;
    }
  }
  return { session, active, workspace, surface, ownerPid, ownerStartedAt, encoded: expected ? encoded : '',
    diagnostics: expected && ownerPid !== undefined ? diagnostics : '' };
}

const previousOption = '@codex_hud_previous';

/** A return address travels with the destination HUD, including cmux jumps.
 * Only the original pane in this namespace can satisfy the saved thread ID. */
export async function focusPreviousSession(currentId: string | undefined): Promise<boolean> {
  const session = process.env.CODEX_HUD_TMUX_SESSION;
  if (!session || !currentId) return false;
  try {
    const { stdout } = await exec('tmux', ['show-option', '-qv', '-t', exactSession(session), previousOption],
      { timeout: 1500, maxBuffer: 16384 });
    const saved = decodeOption(stdout.trim()) as Record<string, unknown> | undefined;
    if (!saved || saved.namespace !== getCodexDataNamespace() || saved.to !== currentId ||
        typeof saved.session !== 'string' || saved.session === session || typeof saved.id !== 'string' || !saved.id ||
        typeof saved.pane !== 'string' || !/^%\d+$/.test(saved.pane)) return false;
    return focusSession(saved.session, saved.id, currentId, saved.pane);
  } catch {
    return false;
  }
}

/** Validate the advertised binding again at activation time; never jump on a stale row. */
export async function focusSession(
  tmuxSession: string | undefined, expectedSessionId?: string, fromId?: string, expectedPane?: string
): Promise<boolean> {
  if (!tmuxSession)
    return false;
  try {
    const { stdout } = await exec('tmux', ['show-option', '-qv', '-t', exactSession(tmuxSession), '@codex_hud_main_pane'], { timeout: 1500 });
    const pane = stdout.trim();
    if (!/^%\d+$/.test(pane) || (expectedPane && pane !== expectedPane))
      return false;
    const initial = await readFocusTarget(pane, tmuxSession, expectedSessionId);
    if (!initial) return false;
    const verify = async () => {
      const current = await readFocusTarget(pane, tmuxSession, expectedSessionId);
      return current && current.session === initial.session && current.ownerPid === initial.ownerPid &&
        current.ownerStartedAt === initial.ownerStartedAt ? current : null;
    };
    const commands: string[] = [];
    let target = initial;
    if (tmuxSession !== process.env.CODEX_HUD_TMUX_SESSION) {
      // A renderer can outlive a reattach. Read the current client of its own
      // pane before considering a tmux switch, even when it started outside cmux.
      const source = process.env.TMUX_PANE || process.env.CODEX_HUD_TMUX_SESSION;
      const sourceTarget = source ? ['-t', source] : [];
      const listing = await exec('tmux', ['-u', 'list-clients', ...sourceTarget, '-F', '#{client_name}\t#{CMUX_SURFACE_ID}\t#{CMUX_WORKSPACE_ID}'], { timeout: 1500 });
      const clients = listing.stdout.trimEnd().split('\n');
      if (clients.length !== 1 || !clients[0]) return false;
      const [client, sourceSurface, sourceWorkspace] = clients[0].split('\t');
      if (initial.surface || initial.workspace || sourceSurface || sourceWorkspace) {
        if (!await focusCmuxTerminal(pane, async () => (await verify()) !== null)) return false;
      } else {
        const quotedClient = "'" + client.replaceAll("'", "'\\''") + "'";
        commands.push(`switch-client -c ${quotedClient} -t ${pane}`);
      }
      const current = await verify();
      if (!current) return false;
      target = current;
    }
    if (target.active === '0') commands.push(`select-window -t ${pane}`);
    commands.push(`select-pane -t ${pane}`);
    const from = process.env.CODEX_HUD_TMUX_SESSION;
    const fromPane = process.env.CODEX_HUD_MAIN_PANE;
    if (from && from !== tmuxSession && expectedSessionId && fromPane && /^%\d+$/.test(fromPane)) {
      // Keep this inside the guarded switch. A failed jump must not replace
      // an earlier return address. No title, label or path is stored.
      if (fromId) {
        const address = Buffer.from(JSON.stringify({ namespace: getCodexDataNamespace(), session: from,
          id: fromId, pane: fromPane, to: expectedSessionId })).toString('base64');
        commands.push(`set-option -t ${pane} ${previousOption} ${address}`);
      } else {
        commands.push(`set-option -qu -t ${pane} ${previousOption}`);
      }
    }
    // Check the exact latest publication inside the server before switching
    // a client or handing its keyboard to this pane.
    const checks = [`#{==:#{session_id},${target.session}}`, `#{==:#{@codex_hud_main_pane},${pane}}`, '#{==:#{pane_dead},0}'];
    if (target.encoded) checks.push(`#{==:#{@codex_hud_bound},${target.encoded}}`);
    if (target.diagnostics) checks.push(`#{==:#{${DIAGNOSTICS_OPTION}},${target.diagnostics}}`);
    const guard = checks.reduce((a, b) => `#{&&:${a},${b}}`);
    const result = await exec('tmux', ['if-shell', '-F', '-t', pane, guard, commands.join(' ; '),
      'display-message -p unavailable'], { timeout: 1500 });
    return result.stdout.trim() !== 'unavailable';
  }
  catch {
    return false;
  }
}
