import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { isRecord } from '../protocol/tool-call.js';
import { bindingIssues, recentDiagnostic } from '../utils/diagnostics-contract.js';
import { getCodexDataNamespace } from '../utils/codex-path.js';
import { collectSharedSnapshot } from '../utils/shared-snapshot.js';
import { AsyncSnapshotCache } from '../utils/async-snapshot-cache.js';
import { validThreadId } from './snapshot.js';
import type { TerminalStyle } from '../render/colors.js';

const exec = promisify(execFile);
const root = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const namespace = getCodexDataNamespace();
export type Pane = {
  session: string; sid: string; main: string; hud: string; thread: string;
  pid: number; tui: number; started: number; owner: number; tty: string;
  width: number; zoom: boolean; mode: boolean; active: boolean; busy: boolean;
  marker: string; hideTitles: boolean; style?: TerminalStyle; problem?: string;
};

const format = ['session_name', 'session_id', 'pane_id', '@codex_hud_main_pane', '@codex_hud_pane',
  '@codex_hud_root', '@codex_hud_namespace', 'pane_pid', 'pane_tty', 'pane_width', 'window_panes',
  'window_zoomed_flag', 'pane_in_mode', 'pane_active', 'pane_dead', '@codex_hud_native',
  '@codex_hud_bound', '@codex_hud_diagnostics', '@codex_hud_hide_titles'].map(key => '#{' + key + '}').join('\t');

export function parsePanes(rows: string): Pane[] {
  const panes: Pane[] = [];
  for (const row of rows.split('\n')) {
    const [session, sid, id, main, hud, dir, ns, pid, tty, width, count, zoom, mode, active, dead, marker, bound, diagnostics, privacy] = row.split('\t');
    if (!id || main !== id || ns !== namespace || !dir) continue;
    try { if (realpathSync(dir) !== root) continue; } catch { continue; }
    const pane: Pane = { session, sid, main, hud, pid: Number(pid), tty, width: Number(width), zoom: zoom === '1',
      mode: mode !== '0', active: active === '1', marker, hideTitles: privacy !== '0',
      thread: '', owner: 0, tui: 0, started: 0, busy: false };
    panes.push(pane);
    try {
      const b = JSON.parse(Buffer.from(bound, 'base64').toString());
      const d = JSON.parse(Buffer.from(diagnostics, 'base64').toString());
      const binding = d.binding;
      const issues = bindingIssues({ session, main, namespace }, d, b);
      pane.thread = b.sessionId;
      pane.owner = d.pid;
      pane.tui = binding.tuiPid;
      pane.started = binding.tuiStartedAt;
      const style = d.terminalStyle;
      if (typeof style?.color === 'boolean' && typeof style.ascii === 'boolean') {
        pane.style = { color: style.color, ascii: style.ascii };
        for (const key of ['light', 'highContrast', 'chinese'] as const) {
          if (typeof style[key] === 'boolean') pane.style[key] = style[key];
        }
      }
      pane.busy = Boolean(b.approvalNeeded || b.likelyInterrupted);
      if (issues.length) pane.problem = issues[0].code;
      else if (d.namespace !== namespace || !recentDiagnostic(Date.parse(d.updatedAt)) ||
          binding.reliability !== 'verified' || !validThreadId(pane.thread) ||
          ![pane.tui, pane.started, pane.pid, pane.owner, pane.width].every(n => Number.isSafeInteger(n) && n > 0) ||
          !/^\$\d+$/.test(sid) || !/^%\d+$/.test(main) || !/^%\d+$/.test(hud) || main === hud || dead !== '0') {
        pane.problem = 'unverified live binding';
      } else if (count !== '2') pane.problem = 'expected only the main and HUD panes';
      else if (!binding.daemonProcessUuid) pane.problem = 'no shared Codex daemon';
    } catch { pane.problem = 'missing HUD diagnostics'; }
  }
  for (const p of panes) {
    if (p.thread && panes.some(other => other !== p && other.thread === p.thread)) p.problem = 'ambiguous thread';
  }
  return panes;
}

export async function listPanes(socket: string): Promise<Pane[]> {
  // tmux 3.2 replaces tabs with underscores in a non-UTF-8 Docker exec.
  const { stdout } = await exec('tmux', ['-u', '-S', socket, 'list-panes', '-a', '-F', format],
    { timeout: 2500, maxBuffer: 4 * 1024 * 1024 });
  return parsePanes(stdout);
}

// One asynchronous tmux inventory per socket and TTL, shared by MCP workers.
// Cache only routing information. No screen contents, paths or conversation text.
export type Route = Pick<Pane, 'thread' | 'width' | 'tui' | 'hideTitles' | 'style'>;
const routeTtlMs = 750;
export function paneRoutes(socket: string) {
  const key = 'footer-' + createHash('sha256').update(JSON.stringify([namespace, root, socket])).digest('hex').slice(0, 16);
  const revive = (value: unknown): Route[] | null =>
    Array.isArray(value) && value.every(r =>
      isRecord(r) && typeof r.thread === 'string' && validThreadId(r.thread) &&
      Number.isSafeInteger(r.width) && Number(r.width) > 0 && Number.isSafeInteger(r.tui) && Number(r.tui) > 0 &&
      typeof r.hideTitles === 'boolean') ? value : null;
  return new AsyncSnapshotCache<Route[]>([], () =>
    collectSharedSnapshot(key, routeTtlMs, revive, async () => (await listPanes(socket)).filter(p => !p.problem)
      .map(({ thread, width, tui, hideTitles, style }) => ({ thread, width, tui, hideTitles, style }))),
  { ttlMs: routeTtlMs, staleAfterMs: 3500, errorRetryMs: 250 });
}

// All frames on this connection share one grace period per in-flight lookup.
// Otherwise a stalled tmux would cost another 30 ms for each queued thread.
const gracePeriods = new WeakMap<Promise<Route[]>, Promise<void>>();
async function waitForResize(refresh: Promise<Route[]>) {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([refresh, new Promise<void>(resolve => { timer = setTimeout(resolve, 30); })]);
  } finally { clearTimeout(timer); }
}

// An idle Codex can wait a whole redraw interval before asking again. Use
// a just-finished resize on this frame, but never wait out a stuck tmux call.
export async function routeForFrame(routes: AsyncSnapshotCache<Route[]>, thread: string): Promise<Route | undefined> {
  const last = routes.getHealth().lastSuccessAt?.getTime();
  const age = last ? Date.now() - last : Infinity;
  if (age < 0 || age >= routeTtlMs) {
    const refresh = routes.refresh();
    let grace = gracePeriods.get(refresh);
    if (!grace) {
      grace = waitForResize(refresh);
      gracePeriods.set(refresh, grace);
    }
    await grace;
  }
  return routes.getHealth().status === 'fresh' ? routes.get().find(p => p.thread === thread) : undefined;
}
