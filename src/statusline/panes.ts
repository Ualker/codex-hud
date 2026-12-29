import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { isRecord } from '../protocol/tool-call.js';
import { bindingIssues, observerMatches, recentDiagnostic } from '../utils/diagnostics-contract.js';
import { getCodexDataNamespace } from '../utils/codex-path.js';
import { isFooterColors, isMetricOrder, metrics } from '../utils/terminal-style.js';
import { collectSharedSnapshot } from '../utils/shared-snapshot.js';
import { AsyncSnapshotCache } from '../utils/async-snapshot-cache.js';
import { validThreadId } from './snapshot.js';
import type { TerminalStyle } from '../render/colors.js';
import type { ActivityEndpoint } from '../panel/endpoint.js';

const exec = promisify(execFile);
const root = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const namespace = getCodexDataNamespace();
export type Pane = {
  main: string; thread: string; tui: number; width: number; height: number;
  hideTitles: boolean; style?: TerminalStyle; problem?: string; embedded: boolean; keys?: string;
  observer?: ActivityEndpoint; liveDetails?: boolean;
};

const format = ['session_name', 'session_id', 'pane_id', '@codex_hud_main_pane', '@codex_hud_pane',
  '@codex_hud_root', '@codex_hud_namespace', 'pane_pid', 'pane_width', 'pane_height', 'pane_dead', '@codex_hud_layout',
  '@codex_hud_bound', '@codex_hud_diagnostics', '@codex_hud_hide_titles', '@codex_hud_supervisor',
  '@codex_hud_provider', '@codex_hud_keys', 'prefix', '@codex_hud_channel', '@codex_hud_unmanaged',
  '@codex_hud_external_viewer'].map(key => '#{' + key + '}').join('\t');

export function publishedStyle(style: unknown): TerminalStyle | undefined {
  if (!isRecord(style) || typeof style.color !== 'boolean' || typeof style.ascii !== 'boolean') return;
  const result: TerminalStyle = { color: style.color, ascii: style.ascii };
  if (isMetricOrder(style.metrics)) result.metrics = style.metrics;
  if (isFooterColors(style.colors)) result.colors = style.colors;
  for (const key of ['light', 'highContrast', 'chinese', 'nerd', 'stableHeight'] as const) {
    const value = style[key];
    if (typeof value === 'boolean') result[key] = value;
  }
  return result;
}

export function parsePanes(rows: string): Pane[] {
  const panes: Pane[] = [];
  for (const row of rows.split('\n')) {
    const [session, sid, id, main, hud, dir, ns, pid, width, height, dead, layout, bound, diagnostics, privacy, supervisor,
      provider, keys, prefix, channel, retired, viewer] = row.split('\t');
    if (!id || main !== id || ns !== namespace || !dir || retired || dead === '1') continue;
    try { if (realpathSync(dir) !== root) continue; } catch { continue; }
    const pane: Pane = { main, width: Number(width), height: Number(height), hideTitles: privacy !== '0', thread: '', tui: 0,
      ...(layout === 'native' && { keys: prefix === 'C-b' && /^(H|S|HS)$/.test(keys) ? keys : '-' }),
      embedded: provider === 'embedded' || provider === 'external' };
    panes.push(pane);
    try {
      const b = JSON.parse(Buffer.from(bound, 'base64').toString());
      const d = JSON.parse(Buffer.from(diagnostics, 'base64').toString());
      const binding = d.binding;
      const issues = bindingIssues({ session, sid, main, namespace }, d, b);
      pane.thread = b.sessionId;
      pane.tui = binding.tuiPid;
      pane.style = publishedStyle(d.terminalStyle);
      if (issues.length) pane.problem = issues[0].code;
      else if (d.namespace !== namespace || !recentDiagnostic(Date.parse(d.updatedAt)) ||
          binding.reliability !== 'verified' || !validThreadId(pane.thread) ||
          ![pane.tui, binding.tuiStartedAt, Number(pid), d.pid, pane.width, pane.height].every(n => Number.isSafeInteger(n) && n > 0) ||
          !/^\$\d+$/.test(sid) || !/^%\d+$/.test(main) || dead !== '0') {
        pane.problem = 'unverified live binding';
      } else if (layout === 'native' ? (hud || !observerMatches(d, pid, supervisor)) : (layout || !/^%\d+$/.test(hud) || main === hud)) {
        pane.problem = 'wrong publisher pane';
      } else if (!layout && !provider && binding.source === 'in-process-connection') {
        // Older split sessions predate the provider flag. A local CLI also
        // has a process UUID, but its thread cannot be probed via the daemon.
        pane.embedded = true;
      } else if (!binding.daemonProcessUuid) pane.problem = 'no shared Codex daemon';
      else if (layout === 'native' && d.footerApi === 1 && /^[0-9a-f]{32}$/.test(channel)) {
        pane.observer = { channel, main, pid: d.pid, birth: binding.tuiStartedAt };
        pane.liveDetails = d.panelOpen !== false || viewer === '1';
      }
    } catch { pane.problem = 'missing HUD diagnostics'; }
  }
  // Only a live shared client can send frames to this server. A stale row
  // keeps its own diagnostic and cannot invalidate a verified route.
  const owners = new Map<string, Pane>();
  for (const p of panes) {
    if (p.problem || p.embedded) continue;
    const owner = owners.get(p.thread);
    if (owner) p.problem = owner.problem = 'ambiguous thread';
    else owners.set(p.thread, p);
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
export type Route = (Pick<Pane, 'thread' | 'width' | 'height' | 'tui' | 'hideTitles' | 'style' | 'keys' | 'observer' | 'liveDetails'> & { ambiguous?: false })
  | { thread: string; width: number; height: number; style: TerminalStyle; hideTitles: true; keys: '-'; ambiguous: true;
    tui?: never; observer?: never; liveDetails?: never };

export function routesForPanes(panes: Pane[]): Route[] {
  const routes: Route[] = [];
  const shared = new Map<string, Pane[]>();
  for (const pane of panes) {
    if (pane.embedded) continue;
    const { thread, width, height, tui, hideTitles, style, keys, observer, problem, liveDetails } = pane;
    if (!problem) routes.push({ thread, width, height, tui, hideTitles, style, keys, observer, liveDetails });
    if (problem !== 'ambiguous thread') continue;
    const group = shared.get(thread) ?? [];
    group.push(pane);
    shared.set(thread, group);
  }
  // Codex identifies only the thread. Share the smallest usable layout,
  // never a window's activity endpoint, private title or Details file.
  for (const [thread, group] of shared) {
    const all = (flag: keyof TerminalStyle) => group.every(p => p.style?.[flag] === true);
    const light = all('light');
    const color = all('color') && (light || group.every(p => !p.style?.light));
    const ascii = !color || group.some(p => p.style?.ascii !== false);
    const orders = group.map(p => p.style?.metrics ?? metrics);
    const common = orders.every(order => order.join() === orders[0].join())
      ? orders[0] : metrics.filter(metric => orders.every(order => order.includes(metric)));
    routes.push({ thread, width: Math.min(...group.map(p => p.width)), height: Math.min(...group.map(p => p.height)),
      hideTitles: true, keys: '-', ambiguous: true, style: {
        color, ascii, light, nerd: !ascii && all('nerd'), chinese: all('chinese'), stableHeight: all('stableHeight'),
        highContrast: group.some(p => p.style?.highContrast),
        ...(common !== metrics && { metrics: common }),
      } });
  }
  return routes;
}

export const routeTtlMs = 750;
export const resizeGraceMs = 30;
const settlingTtlMs = 225;
export function paneRoutes(socket: string) {
  const key = 'footer-' + createHash('sha256').update(JSON.stringify([7, namespace, root, socket])).digest('hex').slice(0, 16);
  const revive = (value: unknown): Route[] | null =>
    Array.isArray(value) && value.every(r =>
      isRecord(r) && typeof r.thread === 'string' && validThreadId(r.thread) &&
      [r.width, r.height].every(n => Number.isSafeInteger(n) && Number(n) > 0) &&
      (r.style === undefined || (isRecord(r.style) && typeof r.style.color === 'boolean' &&
        typeof r.style.ascii === 'boolean' && (r.style.metrics === undefined || isMetricOrder(r.style.metrics)) &&
        (r.style.colors === undefined || isFooterColors(r.style.colors)))) &&
      (r.ambiguous === true ? r.observer === undefined && r.tui === undefined && r.hideTitles === true && r.keys === '-'
        : r.ambiguous === undefined && Number.isSafeInteger(r.tui) && Number(r.tui) > 0) &&
      (r.observer === undefined || (isRecord(r.observer) &&
        typeof r.observer.channel === 'string' && /^[0-9a-f]{32}$/.test(r.observer.channel) &&
        typeof r.observer.main === 'string' && /^%\d+$/.test(r.observer.main) &&
        [r.observer.pid, r.observer.birth].every(n => Number.isSafeInteger(n) && Number(n) > 0))) &&
      (r.liveDetails === undefined || typeof r.liveDetails === 'boolean') &&
      typeof r.hideTitles === 'boolean' && (r.keys === undefined || typeof r.keys === 'string')) ? value : null;
  return new AsyncSnapshotCache<Route[]>([], () =>
    collectSharedSnapshot(key, settlingTtlMs, revive, async () => routesForPanes(await listPanes(socket))),
  { ttlMs: settlingTtlMs, staleAfterMs: 3500, errorRetryMs: 250 });
}

// All frames on this connection share one grace period per in-flight lookup.
// Otherwise a stalled tmux would cost another 30 ms for each queued thread.
const gracePeriods = new WeakMap<Promise<Route[]>, Promise<void>>();
async function waitForResize(refresh: Promise<Route[]>) {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([refresh, new Promise<void>(resolve => { timer = setTimeout(resolve, resizeGraceMs); })]);
  } finally { clearTimeout(timer); }
}

// An idle Codex can wait a whole redraw interval before asking again. Use
// a just-finished resize on this frame, but never wait out a stuck tmux call.
export async function routeForFrame(routes: AsyncSnapshotCache<Route[]>, thread: string, settling = false): Promise<Route | undefined> {
  const health = routes.getHealth();
  const last = health.lastSuccessAt?.getTime();
  const age = last ? Date.now() - last : Infinity;
  const missing = settling && !routes.get().some(p => p.thread === thread);
  if (age < 0 || age >= (missing ? settlingTtlMs : routeTtlMs) || health.status === 'error') {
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
