import { BRANCH_TTL_MS, footerBranch } from '../collectors/git.js';
import { terminalStyle } from '../render/colors.js';
import { AsyncSnapshotCache } from '../utils/async-snapshot-cache.js';
import { createActivityReader, type Activity } from './activity.js';
import type { Popup } from './details.js';
import { routeForFrame, type Route } from './panes.js';
import { renderStatusline, toUiTree } from './render.js';
import { OutputRate, type Reading, type Snapshot } from './snapshot.js';

interface Display {
  routes?: AsyncSnapshotCache<Route[]>;
  width: () => number;
  popup?: (owner: number) => Popup;
  report: (source: string) => void;
}

class ThreadView {
  private popup?: Popup;
  private popupOwner?: number;
  private wasIdle = false;
  private readonly rate = new OutputRate();
  private readonly activity: AsyncSnapshotCache<Activity>;
  private readonly git: AsyncSnapshotCache<string | undefined>;

  constructor(readonly id: string, readonly cwd: string, private readonly display: Display) {
    this.activity = new AsyncSnapshotCache<Activity>({}, createActivityReader(id),
      { ttlMs: 200, staleAfterMs: 6000, errorRetryMs: 3000 });
    this.git = new AsyncSnapshotCache<string | undefined>(undefined, () => footerBranch(cwd, !!display.routes), { ttlMs: BRANCH_TTL_MS });
  }

  close() {
    try { this.popup?.close(); }
    catch { this.display.report('details popup'); }
    this.popup = undefined;
    this.popupOwner = undefined;
  }

  render(snapshot: Snapshot, route?: Route) {
    // Respond from the current snapshot immediately. Slow reads never hold
    // the MCP request open or populate another thread's cache.
    const { routes, width, popup, report } = this.display;
    const now = Date.now();
    const idle = snapshot.thread.agent.state === 'ready';
    const health = this.activity.getHealth();
    const transition = idle !== this.wasIdle;
    this.wasIdle = idle;
    if (transition || !idle || !health.lastSuccessAt || now - health.lastSuccessAt.getTime() > 4000 || this.activity.get().agents?.length) {
      void this.activity.refresh(transition).catch(() => report('thread history'));
    }
    void this.git.refresh().catch(() => report('Git branch'));
    const current = health.status === 'fresh' ? this.activity.get() : {};
    const data: Reading = {
      ...current, now, keys: routes ? route?.keys : process.env.CODEX_HUD_PANEL_KEYS, tps: this.rate.update(snapshot.thread, now),
      branch: this.git.getHealth().status === 'fresh' ? this.git.get() : undefined,
    };
    if (popup) {
      const owner = routes ? route?.tui : process.ppid;
      try {
        if (owner !== this.popupOwner) {
          this.close();
          this.popupOwner = owner;
          if (owner) this.popup = popup(owner);
        }
        const visible = route?.hideTitles ? { ...snapshot, thread: { ...snapshot.thread, name: undefined } } : snapshot;
        data.details = this.popup?.publish(visible, data, route?.style?.chinese);
      } catch { report('details popup'); }
    }
    const columns = routes ? (route ? Math.max(1, route.width - 4) : 32) : width();
    return toUiTree(renderStatusline(snapshot, data, columns, route?.style ?? terminalStyle));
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
    const route = routes && await routeForFrame(routes, id).catch(() => {
      report('tmux pane map');
      return undefined;
    });

    // Embedded Codex owns one terminal, including after /new.
    const key = routes ? id : '';
    let view = this.views.get(key);
    if (view && view.thread.id === id && view.thread.cwd === workspace.cwd) {
      this.views.delete(key);
      view.expiry.refresh();
    } else {
      this.retire(key);
      if (this.views.size >= maxViews) this.retire(this.views.keys().next().value!);
      const thread = new ThreadView(id, workspace.cwd, this.display);
      view = { thread, expiry: setTimeout(() => this.retire(key), idleMs).unref() };
    }
    this.views.set(key, view);
    return view.thread.render(state, route);
  }
}
