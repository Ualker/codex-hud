import { BRANCH_TTL_MS, footerBranch } from '../collectors/git.js';
import { databaseCandidates } from '../collectors/state-databases.js';
import { queryThreadFactsFromState } from '../collectors/thread-facts.js';
import { BindingRejected, readActivity } from '../panel/endpoint.js';
import { isRecord } from '../protocol/tool-call.js';
import { terminalStyle } from '../render/colors.js';
import { recentDiagnostic } from '../utils/diagnostics-contract.js';
import { AsyncSnapshotCache } from '../utils/async-snapshot-cache.js';
import { createActivityReader, type Activity } from './activity.js';
import type { Popup } from './details.js';
import { resizeGraceMs, routeForFrame, routeTtlMs, type Route } from './panes.js';
import { providerBuild } from './registration.js';
import { renderStatusline, renderUnrouted, toUiTree } from './render.js';
import { OutputRate, quotaSnapshot, validThreadId, type NativeQuota, type Reading, type Snapshot } from './snapshot.js';

interface Display {
  routes?: AsyncSnapshotCache<Route[]>;
  terminalSize: () => { width: number; height?: number } | undefined | Promise<{ width: number; height?: number } | undefined>;
  popup?: (owner: number) => Popup;
  report: (source: string) => void;
}

function validActivity(value: unknown): value is Activity {
  const count = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n >= 0;
  if (!isRecord(value) || !Object.keys(value).every(k =>
    ['mcps', 'skills', 'startedAt', 'ttftMs', 'agents', 'plan', 'permission'].includes(k))) return false;
  return [value.mcps, value.skills, value.startedAt, value.ttftMs].every(n => n === undefined || count(n)) &&
    (value.agents === undefined || (Array.isArray(value.agents) && value.agents.every(a => typeof a === 'string'))) &&
    (value.plan === undefined || (isRecord(value.plan) && count(value.plan.done) && count(value.plan.total))) &&
    (value.permission === undefined || (typeof value.permission === 'string' && value.permission.length > 0 && value.permission.length <= 64));
}

class ThreadView {
  private popup?: Popup;
  private readonly lifetime = new AbortController();
  private wasIdle = false;
  private rate = new OutputRate();
  private readonly activity: AsyncSnapshotCache<Activity>;
  private readonly git: AsyncSnapshotCache<string | undefined>;
  private fallback?: { controller: AbortController; cache: AsyncSnapshotCache<Activity> };
  private standalone?: () => Promise<Activity>;
  private readonly started = Date.now();
  private status?: Reading['bindingStatus'];
  private quota?: NativeQuota;
  private verified?: { at: number; activity: Activity };
  private failures = 0;
  private statusSince?: number;
  private sideChat?: AsyncSnapshotCache<boolean>;

  constructor(readonly id: string, readonly cwd: string, private readonly display: Display,
    readonly owner: string, route?: Route) {
    this.activity = new AsyncSnapshotCache<Activity>({}, () => this.read(route),
      { ttlMs: 200, staleAfterMs: 6000, errorRetryMs: 3000 });
    this.git = new AsyncSnapshotCache<string | undefined>(undefined, () => footerBranch(cwd, !!display.routes, this.lifetime.signal),
      { ttlMs: BRANCH_TTL_MS });
  }

  get settling() {
    return !this.sideChat?.get() && recentDiagnostic(this.started);
  }

  private releaseFallback() {
    this.fallback?.controller.abort();
    this.fallback = undefined;
  }

  private setStatus(next: Reading['bindingStatus']) {
    if (next === this.status) return;
    this.status = next;
    this.statusSince = next ? Date.now() : undefined;
  }

  private unavailable(status: 'failed' | 'pending'): Activity {
    if (status === 'pending' && this.status !== 'pending') {
      // The read that revoked ownership can finish after the last frame.
      // Cancel its trailing publication now, without waiting for a redraw.
      this.withdraw();
      this.rate = new OutputRate();
    }
    this.setStatus(status);
    this.verified = undefined;
    this.failures = 0;
    this.releaseFallback();
    return {};
  }

  private async read(route?: Route): Promise<Activity> {
    if (route?.observer) {
      let confirm: ReturnType<Popup['confirmation']>;
      let approved = false;
      try { confirm = this.popup?.confirmation(); }
      catch { this.display.report('details popup'); }
      try {
        const value = await readActivity(route.observer, this.id, route.tui, providerBuild, this.quota);
        if (this.lifetime.signal.aborted) return {};
        // Scanning and history errors also prove ownership. A refused,
        // malformed or unreachable feed cannot grant a new publication.
        if (value !== 'failed' && value !== null && !validActivity(value)) {
          this.display.report('observer activity');
          return this.unavailable('failed');
        }
        approved = true;
        if (value === 'failed') return this.unavailable('failed');
        if (value !== null) {
          this.setStatus(undefined);
          this.failures = 0;
          this.verified = { at: Date.now(), activity: value };
          this.releaseFallback();
          return value;
        }
        // A verified scan or a partial JSONL line can take arbitrarily
        // long. Never spawn a second reader while the observer is healthy.
        this.setStatus('scanning');
        this.failures = 0;
        this.releaseFallback();
        const last = this.verified;
        if (last && Date.now() >= last.at && Date.now() - last.at < 6000) return last.activity;
        this.verified = undefined;
        return {};
      } catch (error) {
        if (this.lifetime.signal.aborted) return {};
        if (error instanceof BindingRejected) return this.unavailable('pending');
        this.display.report('observer activity');
        // Losing the transport cannot undo an explicit binding refusal.
        if (this.status === 'pending') return {};
      } finally {
        try { confirm?.(approved); }
        catch { this.display.report('details popup'); }
      }
      this.setStatus('unavailable');
      this.verified = undefined;
      // Don't start another history scan for a single transport failure.
      if (++this.failures === 1) return {};
      // Let observer probes continue while a large fallback log loads.
      // Its separate cache cannot publish a late result after recovery.
      if (!this.fallback) {
        const controller = new AbortController();
        this.fallback = { controller, cache: new AsyncSnapshotCache<Activity>({},
          createActivityReader(this.id, controller.signal), { ttlMs: 500, staleAfterMs: 6000 }) };
      }
      const { cache, controller } = this.fallback;
      void cache.refresh().catch(() => { if (!controller.signal.aborted) this.display.report('thread history'); });
      return cache.getHealth().status === 'fresh' ? cache.get() : {};
    }
    // Embedded providers and observers without an IPC feed own one cursor.
    this.standalone ??= createActivityReader(this.id, this.lifetime.signal);
    return this.standalone();
  }

  close() {
    this.lifetime.abort();
    this.releaseFallback();
    this.withdraw();
  }

  private withdraw() {
    try { this.popup?.close(); }
    catch { this.display.report('details popup'); }
    this.popup = undefined;
  }

  async render(snapshot: Snapshot, route?: Route) {
    // Respond from the current snapshot immediately. Slow reads never hold
    // the MCP request open or populate another thread's cache.
    const { routes, terminalSize, popup, report } = this.display;
    const now = Date.now();
    if (routes && !route) {
      // Both columns ask the shared server for a frame. A side chat has
      // no independent pane. Its type can change the badge only, never
      // grant access to a parent's activity, preferences or details.
      const settling = this.settling;
      // Give the normal route cache a full refresh before probing SQLite.
      if (settling && now - this.started >= routeTtlMs && validThreadId(this.id)) {
        this.sideChat ??= new AsyncSnapshotCache(false, async () => {
          const { facts } = await queryThreadFactsFromState([this.id], databaseCandidates('state'));
          return facts.get(this.id)?.auxiliary === 'tui_side_chat';
        }, { ttlMs: 3000 });
        void this.sideChat.refresh().catch(() => report('side chat metadata'));
      }
      const state = this.sideChat?.get() ? 'side' : settling ? 'binding' : 'expired';
      return toUiTree(renderUnrouted(snapshot, now, state));
    }
    if (route?.ambiguous) {
      // No per-pane Git, rate or history when the sender is ambiguous.
      return toUiTree(renderStatusline(snapshot, { now, keys: '-', bindingStatus: 'ambiguous' },
        Math.max(1, route.width - 4), route.style, route.height));
    }
    if (route?.observer) this.quota = quotaSnapshot(snapshot.account, now);
    const idle = snapshot.thread.agent.state === 'ready';
    const health = this.activity.getHealth();
    const bindingStatus = this.status;
    const transition = idle !== this.wasIdle;
    this.wasIdle = idle;
    const pending = bindingStatus === 'pending';
    if (!pending) void this.git.refresh().catch(() => { if (!this.lifetime.signal.aborted) report('Git branch'); });
    const current = health.status === 'fresh' ? this.activity.get() : {};
    const data: Reading = {
      ...current, now, keys: routes ? route?.keys : process.env.CODEX_HUD_PANEL_KEYS,
      tps: pending ? undefined : this.rate.update(snapshot.thread, now),
      bindingStatus, statusSince: this.statusSince,
      branch: this.git.getHealth().status === 'fresh' ? this.git.get() : undefined,
    };
    if (popup && !pending) {
      const owner = routes ? route?.tui : process.ppid;
      try {
        // The view lifetime already includes the owner and pane generation.
        if (owner) this.popup ??= popup(owner);
        const visible = route?.hideTitles ? { ...snapshot, thread: { ...snapshot.thread, name: undefined } } : snapshot;
        data.details = this.popup?.publish(visible, data, route?.style, route?.liveDetails, !!route?.observer);
      } catch { report('details popup'); }
    }
    // Stage the latest formatted details before starting IPC. Publication
    // can finish without another frame, even after an idle /resume.
    const claim = this.popup?.needsConfirmation && !bindingStatus;
    if (transition || claim || !idle || bindingStatus || !health.lastSuccessAt || now - health.lastSuccessAt.getTime() > 4000 || current.agents?.length) {
      void this.activity.refresh(transition || claim).catch(() => { if (!this.lifetime.signal.aborted) report('thread history'); });
    }
    // Losing our publication to another provider also invalidates the
    // cached activity for this frame. Keep native usage while reconfirming.
    if (pending || (claim && health.lastSuccessAt)) {
      return toUiTree(renderUnrouted(snapshot, now, pending && !recentDiagnostic(this.statusSince, now) ? 'expired' : 'binding'));
    }
    const size = routes ? route : await terminalSize();
    const columns = size ? Math.max(1, size.width - 4) : routes ? 32 : 56;
    return toUiTree(renderStatusline(snapshot, data, columns, route?.style ?? terminalStyle, size?.height));
  }
}

// Shared stdio can interleave frames from unrelated chats. Keep bounded
// per-thread collectors, never a previous caller's request or pane settings.
const maxViews = 64;
const idleMs = 45_000;
export class FooterViews {
  private readonly views = new Map<string, { thread: ThreadView; expiry: NodeJS.Timeout }>();

  private prefetch?: NodeJS.Timeout;

  constructor(private readonly display: Display) {}

  // A stream of working frames can prepare the next inventory before the
  // resize deadline. At most one trailing read per provider, no idle poll.
  private prepareRoutes(routes: AsyncSnapshotCache<Route[]>) {
    if (this.prefetch) return;
    const at = routes.getHealth().lastSuccessAt?.getTime();
    if (!at) return;
    const age = Date.now() - at;
    if (age < routeTtlMs / 2 || age >= routeTtlMs) return;
    this.prefetch = setTimeout(() => {
      this.prefetch = undefined;
      if (routes.getHealth().lastSuccessAt?.getTime() !== at) return;
      void routes.refresh().catch(() => this.display.report('tmux pane map'));
    }, Math.max(0, routeTtlMs - resizeGraceMs - age)).unref();
  }

  private retire(key: string) {
    const view = this.views.get(key);
    if (!view) return;
    this.views.delete(key);
    clearTimeout(view.expiry);
    view.thread.close();
  }

  close() {
    clearTimeout(this.prefetch);
    this.prefetch = undefined;
    for (const key of this.views.keys()) this.retire(key);
  }

  async render(state: Snapshot) {
    const { id, workspace } = state.thread;
    const { routes, report } = this.display;
    const key = routes ? id : '';
    const settling = this.views.get(key)?.thread.settling ?? true;
    const route = routes && await routeForFrame(routes, id, settling).catch(() => {
      report('tmux pane map');
      return undefined;
    });

    if (routes && route && (state.thread.agent.state === 'working' || state.thread.agent.state === 'thinking')) {
      this.prepareRoutes(routes);
    }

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
      if (route?.observer) {
        // A verified TUI generation can own only one foreground thread.
        // Reclaim its previous cursor and popup without waiting for expiry.
        for (const [other, entry] of this.views) {
          if (entry.thread.owner === owner) this.retire(other);
        }
      }
      if (this.views.size >= maxViews) this.retire(this.views.keys().next().value!);
      const thread = new ThreadView(id, workspace.cwd, this.display, owner, route);
      view = { thread, expiry: setTimeout(() => this.retire(key), idleMs).unref() };
    }
    this.views.set(key, view);
    return view.thread.render(state, route);
  }
}
