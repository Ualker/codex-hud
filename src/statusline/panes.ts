import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { isRecord } from '../protocol/tool-call.js';
import { bindingIssues, observerMatches, recentDiagnostic, supervisorFormat } from '../utils/diagnostics-contract.js';
import { getCodexDataNamespace } from '../utils/codex-path.js';
import { collectSharedSnapshot } from '../utils/shared-snapshot.js';
import { AsyncSnapshotCache } from '../utils/async-snapshot-cache.js';
import { validThreadId } from './snapshot.js';
import type { TerminalStyle } from '../render/colors.js';

const exec = promisify(execFile);
const root = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const namespace = getCodexDataNamespace();
export type Pane = {
  main: string; thread: string; tui: number; width: number;
  hideTitles: boolean; style?: TerminalStyle; problem?: string; embedded: boolean; keys?: string;
};

const format = ['session_name', 'session_id', 'pane_id', '@codex_hud_main_pane', '@codex_hud_pane',
  '@codex_hud_root', '@codex_hud_namespace', 'pane_pid', 'pane_width', 'pane_dead', '@codex_hud_layout',
  '@codex_hud_bound', '@codex_hud_diagnostics', '@codex_hud_hide_titles', '@codex_hud_supervisor',
  '@codex_hud_provider', '@codex_hud_keys', 'prefix'].map(key =>
    key === '@codex_hud_supervisor' ? supervisorFormat : '#{' + key + '}').join('\t');

export function parsePanes(rows: string): Pane[] {
  const panes: Pane[] = [];
  for (const row of rows.split('\n')) {
    const [session, sid, id, main, hud, dir, ns, pid, width, dead, layout, bound, diagnostics, privacy, supervisor, provider, keys, prefix] = row.split('\t');
    if (!id || main !== id || ns !== namespace || !dir) continue;
    try { if (realpathSync(dir) !== root) continue; } catch { continue; }
    const pane: Pane = { main, width: Number(width), hideTitles: privacy !== '0', thread: '', tui: 0,
      ...(layout === 'native' && { keys: prefix === 'C-b' && /^(H|S|HS)$/.test(keys) ? keys : '-' }),
      embedded: provider === 'embedded' || provider === 'external' };
    panes.push(pane);
    try {
      const b = JSON.parse(Buffer.from(bound, 'base64').toString());
      const d = JSON.parse(Buffer.from(diagnostics, 'base64').toString());
      const binding = d.binding;
      const issues = bindingIssues({ session, main, namespace }, d, b);
      pane.thread = b.sessionId;
      pane.tui = binding.tuiPid;
      const style = d.terminalStyle;
      if (typeof style?.color === 'boolean' && typeof style.ascii === 'boolean') {
        pane.style = { color: style.color, ascii: style.ascii };
        for (const key of ['light', 'highContrast', 'chinese'] as const) {
          if (typeof style[key] === 'boolean') pane.style[key] = style[key];
        }
      }
      if (issues.length) pane.problem = issues[0].code;
      else if (d.namespace !== namespace || !recentDiagnostic(Date.parse(d.updatedAt)) ||
          binding.reliability !== 'verified' || !validThreadId(pane.thread) ||
          ![pane.tui, binding.tuiStartedAt, Number(pid), d.pid, pane.width].every(n => Number.isSafeInteger(n) && n > 0) ||
          !/^\$\d+$/.test(sid) || !/^%\d+$/.test(main) || dead !== '0') {
        pane.problem = 'unverified live binding';
      } else if (layout === 'native' ? (hud || !observerMatches(d, pid, supervisor)) : (layout || !/^%\d+$/.test(hud) || main === hud)) {
        pane.problem = 'wrong publisher pane';
      } else if (!layout && !provider && binding.source === 'in-process-connection') {
        // Older split sessions predate the provider flag. A local CLI also
        // has a process UUID, but its thread cannot be probed via the daemon.
        pane.embedded = true;
      } else if (!binding.daemonProcessUuid) pane.problem = 'no shared Codex daemon';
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
export type Route = Pick<Pane, 'thread' | 'width' | 'tui' | 'hideTitles' | 'style' | 'keys'>;
const routeTtlMs = 750;
export function paneRoutes(socket: string) {
  const key = 'footer-' + createHash('sha256').update(JSON.stringify([namespace, root, socket])).digest('hex').slice(0, 16);
  const revive = (value: unknown): Route[] | null =>
    Array.isArray(value) && value.every(r =>
      isRecord(r) && typeof r.thread === 'string' && validThreadId(r.thread) &&
      Number.isSafeInteger(r.width) && Number(r.width) > 0 && Number.isSafeInteger(r.tui) && Number(r.tui) > 0 &&
      typeof r.hideTitles === 'boolean' && (r.keys === undefined || typeof r.keys === 'string')) ? value : null;
  return new AsyncSnapshotCache<Route[]>([], () =>
    collectSharedSnapshot(key, routeTtlMs, revive, async () => (await listPanes(socket)).filter(p => !p.problem && !p.embedded)
      .map(({ thread, width, tui, hideTitles, style, keys }) => ({ thread, width, tui, hideTitles, style, keys }))),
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
