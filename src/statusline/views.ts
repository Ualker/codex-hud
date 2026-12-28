import { BRANCH_TTL_MS, footerBranch } from '../collectors/git.js';
import { readActivity } from '../panel/endpoint.js';
import { isRecord } from '../protocol/tool-call.js';
import { terminalStyle } from '../render/colors.js';
import { AsyncSnapshotCache } from '../utils/async-snapshot-cache.js';
import { createActivityReader, type Activity } from './activity.js';
import type { Popup } from './details.js';
import { routeForFrame, type Route } from './panes.js';
import { providerBuild } from './registration.js';
import { renderStatusline, toUiTree } from './render.js';
import { OutputRate, type Reading, type Snapshot } from './snapshot.js';

interface Display {
  routes?: AsyncSnapshotCache<Route[]>;
  terminalSize: () => { width: number; height?: number } | undefined;
  popup?: (owner: number) => Popup;
  report: (source: string) => void;
}

// A cold observer first resolves the daemon and the tmux client. Even on
// local sessions this can take several seconds. Never delay Codex's frame.
const bindingGraceMs = 5000;

function validActivity(value: unknown): value is Activity {
  const count = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n >= 0;
  if (!isRecord(value) || !Object.keys(value).every(k =>
    ['mcps', 'skills', 'startedAt', 'ttftMs', 'agents', 'plan'].includes(k))) return false;
  return [value.mcps, value.skills, value.startedAt, value.ttftMs].every(n => n === undefined || count(n)) &&
    (value.agents === undefined || (Array.isArray(value.agents) && value.agents.every(a => typeof a === 'string'))) &&
    (value.plan === undefined || (isRecord(value.plan) && count(value.plan.done) && count(value.plan.total)));
}

class ThreadView {
  private popup?: Popup;
  private readonly lifetime = new AbortController();
  private wasIdle = false;
  private readonly rate = new OutputRate();
  private readonly activity: AsyncSnapshotCache<Activity>;
  private readonly git: AsyncSnapshotCache<string | undefined>;
  private fallback?: () => Promise<Activity>;
  readonly started = Date.now();
  private pending = false;
  private unavailable = false;

  constructor(readonly id: string, readonly cwd: string, private readonly display: Display,
    readonly owner: string, route?: Route) {
    this.activity = new AsyncSnapshotCache<Activity>({}, () => this.read(route),
      { ttlMs: 200, staleAfterMs: 6000, errorRetryMs: 3000 });
    this.git = new AsyncSnapshotCache<string | undefined>(undefined, () => footerBranch(cwd, !!display.routes, this.lifetime.signal),
      { ttlMs: BRANCH_TTL_MS });
  }

  private async read(route?: Route): Promise<Activity> {
    // During /resume give the new route and the observer's cold scan a
    // chance to settle. The first frame already has Codex's own live data.
    const settling = this.display.routes && Date.now() - this.started < bindingGraceMs;
    this.pending = false;
    if (!route && settling) {
      this.pending = true;
      return {};
    }
    if (route?.observer) {
      try {
        const value = await readActivity(route.observer, this.id, route.tui, providerBuild);
        if (this.lifetime.signal.aborted) return {};
        if (validActivity(value)) {
          this.unavailable = false;
          this.fallback = undefined;
          return value;
        }
        if (value === null && settling) {
          this.unavailable = false;
          this.pending = true;
          return {};
        }
        if (value !== null) this.display.report('observer activity');
      } catch {
        if (this.lifetime.signal.aborted) return {};
        this.display.report('observer activity');
      }
      this.unavailable = true;
    }
    // Embedded, older and temporarily unavailable observers keep an
    // independent cursor. Never resolve a different session by directory.
    this.fallback ??= createActivityReader(this.id, this.lifetime.signal);
    return this.fallback();
  }

  close() {
    this.lifetime.abort();
    try { this.popup?.close(); }
    catch { this.display.report('details popup'); }
    this.popup = undefined;
  }

  render(snapshot: Snapshot, route?: Route) {
    // Respond from the current snapshot immediately. Slow reads never hold
    // the MCP request open or populate another thread's cache.
    const { routes, terminalSize, popup, report } = this.display;
    const now = Date.now();
    const idle = snapshot.thread.agent.state === 'ready';
    const health = this.activity.getHealth();
    let bindingStatus: Reading['bindingStatus'];
    if (route?.ambiguous) bindingStatus = 'ambiguous';
    else if (routes && !route) bindingStatus = now - this.started < bindingGraceMs ? 'pending' : 'unavailable';
    else if (this.unavailable) bindingStatus = 'unavailable';
    else if (this.pending) bindingStatus = 'pending';
    const transition = idle !== this.wasIdle;
    this.wasIdle = idle;
    if (transition || !idle || this.pending || !health.lastSuccessAt || now - health.lastSuccessAt.getTime() > 4000 || this.activity.get().agents?.length) {
      void this.activity.refresh(transition).catch(() => { if (!this.lifetime.signal.aborted) report('thread history'); });
    }
    void this.git.refresh().catch(() => { if (!this.lifetime.signal.aborted) report('Git branch'); });
    const current = health.status === 'fresh' ? this.activity.get() : {};
    const data: Reading = {
      ...current, now, keys: routes ? route?.keys : process.env.CODEX_HUD_PANEL_KEYS, tps: this.rate.update(snapshot.thread, now),
      bindingStatus,
      branch: this.git.getHealth().status === 'fresh' ? this.git.get() : undefined,
    };
    if (popup) {
      const owner = routes ? route?.tui : process.ppid;
      try {
        // The view lifetime already includes the owner and pane generation.
        if (owner) this.popup ??= popup(owner);
        const visible = route?.hideTitles ? { ...snapshot, thread: { ...snapshot.thread, name: undefined } } : snapshot;
        data.details = this.popup?.publish(visible, data, route?.style);
      } catch { report('details popup'); }
    }
    const size = routes ? route : terminalSize();
    const columns = size ? Math.max(1, size.width - 4) : routes ? 32 : 56;
    return toUiTree(renderStatusline(snapshot, data, columns, route?.style ?? terminalStyle, size?.height));
  }
}

// Shared stdio can interleave frames from unrelated chats. Keep bounded
// per-thread collectors, never a previous caller's request or pane settings.
const maxViews = 64;
const idleMs = 120_000;
export class FooterViews {
  private readonly views = new Map<string, { thread: ThreadView; expiry: NodeJS.Timeout }>();

  constructor(private readonly display: Display) {}

  private retire(key: string) {
    const view = this.views.get(key);
    if (!view) return;
    this.views.delete(key);
    clearTimeout(view.expiry);
    view.thread.close();
  }

  close() {
    for (const key of this.views.keys()) this.retire(key);
  }

  async render(state: Snapshot) {
    const { id, workspace } = state.thread;
    const { routes, report } = this.display;
    const key = routes ? id : '';
    const started = this.views.get(key)?.thread.started;
    const settling = !started || Date.now() - started < bindingGraceMs;
    const route = routes && await routeForFrame(routes, id, settling).catch(() => {
      report('tmux pane map');
      return undefined;
    });

    // Embedded Codex owns one terminal, including after /new.
    // Transfer neither the rate window nor in-flight history reads to a
    // replacement client, even if the PID and thread are reused.
    const owner = route?.ambiguous ? 'ambiguous' :
      route ? [route.tui, route.observer?.channel, route.observer?.birth].join('/') : '';
    let view = this.views.get(key);
    if (view && view.thread.id === id && view.thread.cwd === workspace.cwd && view.thread.owner === owner) {
      this.views.delete(key);
      view.expiry.refresh();
    } else {
      this.retire(key);
      if (this.views.size >= maxViews) this.retire(this.views.keys().next().value!);
      const thread = new ThreadView(id, workspace.cwd, this.display, owner, route);
      view = { thread, expiry: setTimeout(() => this.retire(key), idleMs).unref() };
    }
    this.views.set(key, view);
    return view.thread.render(state, route);
  }
}
