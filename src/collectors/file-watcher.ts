/**
 * Discover new sessions by directory and watch the selected files for content changes.
 */

import { watch, type FSWatcher } from 'chokidar';
import * as path from 'path';
import * as fs from 'fs';
import { getCodexHome, getSessionsDir } from '../utils/codex-path.js';
import { logHudError } from '../utils/hud-log.js';

function reportWatcherError(scope: string, error: unknown): void {
  // Never console.error: stderr lands inside the rendered HUD frame.
  logHudError(scope, error);
}

export type FileChangeCallback = (
  path: string,
  event: 'add' | 'change' | 'unlink'
) => void | Promise<void>;

class FileChanges {
  private callbacks: FileChangeCallback[] = [];

  onChange(callback: FileChangeCallback): void {
    this.callbacks.push(callback);
  }

  protected notify(file: string, event: 'add' | 'change' | 'unlink'): void {
    for (const callback of this.callbacks) {
      try {
        void Promise.resolve(callback(file, event)).catch(error => reportWatcherError('File watcher callback failed', error));
      } catch (error) {
        reportWatcherError('File watcher callback failed', error);
      }
    }
  }
}

/**
 * Watch recent date directories for new names. The window spans two days
 * plus timezone slack. The midnight refresh releases old directory handles
 * even when the filesystem stays quiet.
 */
const SESSION_DATE_ACTIVE_WINDOW_MS = 48 * 60 * 60 * 1000;

/** Latest instant covered by a YYYY[/MM[/DD]] prefix, in local time. */
function latestMsForDatePrefix(parts: readonly number[]): number {
  const [year, month, day] = parts;
  if (parts.length === 1) {
    return new Date(year + 1, 0, 1).getTime();
  }
  if (parts.length === 2) {
    return new Date(year, month, 1).getTime();
  }
  return new Date(year, month - 1, day + 1).getTime();
}

/**
 * True when targetPath is a date directory (relative to rootDir) whose whole
 * range ended before the active window. Files and unrecognized names are
 * never stale: their parent directory already made the decision.
 */
export function isStaleSessionDatePath(
  rootDir: string,
  targetPath: string,
  nowMs: number = Date.now()
): boolean {
  const relative = path.relative(rootDir, targetPath);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    return false;
  }

  const segments = relative.split(path.sep);
  if (segments.length > 3) {
    return false;
  }

  const dateParts: number[] = [];
  for (const segment of segments) {
    if (!/^\d{1,4}$/.test(segment)) {
      return false;
    }
    dateParts.push(Number(segment));
  }

  return (
    latestMsForDatePrefix(dateParts) < nowMs - SESSION_DATE_ACTIVE_WINDOW_MS
  );
}

/**
 * File watcher with cleanup support
 */
export class FileWatcher extends FileChanges {
  private watcher: FSWatcher | null = null;
  private retiring?: Promise<void>;
  private missingParentTimer: NodeJS.Timeout | null = null;

  constructor(
    private paths: string[],
    private options: {
      usePolling?: boolean;
      onWatchLimit?: (paths: readonly string[]) => void;
      depth?: number;
      /** Only notify callbacks for paths accepted by this predicate. */
      filter?: (filePath: string) => boolean;
      /**
       * Debounce events until the file stops growing. Rollout JSONL is
       * appended continuously and every consumer tolerates a partial last
       * line via committed-offset reads, so for those the debounce only
       * delayed events and stat-polled every growing file at 50ms. A
       * half-written config.toml, in contrast, parses as an error frame,
       * so the config watcher opts in.
       */
      awaitWriteFinish?: boolean;
    } = {}
  ) { super(); }

  /**
   * Start watching files
   */
  start(): void {
    if (!this.watcher) this.arm();
  }

  get polling(): boolean { return this.watcher?.options.usePolling ?? false; }

  private arm(fallback = false): void {
    if (this.missingParentTimer) {
      clearInterval(this.missingParentTimer);
      this.missingParentTimer = null;
    }
    // Chokidar handles a missing child, but can miss creation when several
    // parent directories were absent at startup. Rearm only those paths once
    // their parent exists; never watch the whole HOME as a workaround.
    const missingParents = new Set(this.paths.filter(file => !fs.existsSync(path.dirname(file))));
    const initiallyPresent = new Set<string>();
    if (missingParents.size > 0) {
      for (const file of this.paths) {
        if (!missingParents.has(file) && fs.existsSync(file)) initiallyPresent.add(file);
      }
    }
    const subscribe = () => watch(this.paths, {
      persistent: true,
      ignoreInitial: missingParents.size === 0,
      usePolling: fallback || this.options.usePolling === true,
      ...(this.options.depth !== undefined ? { depth: this.options.depth } : {}),
      interval: 1000,
      ...(this.options.awaitWriteFinish
        ? {
            awaitWriteFinish: {
              stabilityThreshold: 100,
              pollInterval: 50,
            },
          }
        : {}),
    });

    // Chokidar reads the environment synchronously during construction.
    // An explicit 0 must not send a failed subscription back to fs.watch.
    // Preserve the user's setting for every other watcher and child.
    const choice = process.env.CHOKIDAR_USEPOLLING;
    let watcher: FSWatcher;
    if (fallback && choice !== undefined && !usePolling()) {
      try {
        delete process.env.CHOKIDAR_USEPOLLING;
        watcher = subscribe();
      } finally { process.env.CHOKIDAR_USEPOLLING = choice; }
    } else watcher = subscribe();
    this.watcher = watcher;
    watcher.on('error', (error) => {
      if (watcher !== this.watcher) return;
      reportWatcherError('File watcher error', error);
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'ENOSPC' || code === 'EMFILE' || code === 'ENFILE' || code === 'ENOSYS' || code === 'ENOTSUP') {
        if (this.options.onWatchLimit) this.options.onWatchLimit(this.paths);
        else if (!fallback && !this.polling) {
          // Keep config write stabilization and shell-snapshot filtering.
          // The old instance cannot notify after the handoff.
          this.watcher = null;
          this.retiring = watcher.close().catch(error => reportWatcherError('File watcher close', error));
          this.arm(true);
        }
      }
    });
    if (fallback && this.options.awaitWriteFinish) watcher.once('ready', () => {
      // A config write during re-subscription is part of the new baseline.
      if (watcher === this.watcher) for (const file of this.paths) this.notify(file, 'change');
    });
    for (const event of ['add', 'change', 'unlink'] as const) {
      watcher.on(event, file => {
        if (watcher !== this.watcher) return;
        // Avoid replaying initial 'add' events for already-existing sibling
        // files when ignoreInitial was relaxed only for a missing parent.
        if (event === 'add' && initiallyPresent.delete(file)) return;
        if (!this.options.filter || this.options.filter(file)) this.notify(file, event);
      });
    }
    if (missingParents.size > 0) {
      this.missingParentTimer = setInterval(() => {
        for (const file of missingParents) {
          if (!this.paths.includes(file)) {
            missingParents.delete(file);
            continue;
          }
          if (!fs.existsSync(path.dirname(file))) continue;
          missingParents.delete(file);
          try {
            watcher.unwatch(file);
            watcher.add(file);
          } catch (error) {
            missingParents.add(file);
            reportWatcherError('File watcher rearm', error);
          }
        }
        if (missingParents.size === 0 && this.missingParentTimer) {
          clearInterval(this.missingParentTimer);
          this.missingParentTimer = null;
        }
      }, 1000);
      this.missingParentTimer.unref();
    }
  }

  /**
   * Stop watching
   */
  async stop(): Promise<void> {
    if (this.missingParentTimer) {
      clearInterval(this.missingParentTimer);
      this.missingParentTimer = null;
    }
    const watcher = this.watcher;
    this.watcher = null;
    await Promise.all([watcher?.close(), this.retiring]);
  }

  get targetCount(): number { return this.paths.length; }

  /** Change an exact subscription set without reopening the paths it retains. */
  setPaths(next: ReadonlySet<string>): void {
    if ((this.watcher || !next.size) && next.size === this.paths.length &&
        this.paths.every(file => next.has(file))) return;
    const previous = new Set(this.paths);
    this.paths = [...next];
    if (!next.size) {
      if (this.watcher) void this.stop().catch(error => reportWatcherError('File watcher close', error));
      return;
    }
    if (!this.watcher) {
      this.start();
      return;
    }
    for (const file of previous) if (!next.has(file)) this.watcher.unwatch(file);
    for (const file of next) if (!previous.has(file)) this.watcher.add(file);
  }
}

/**
 * Create a watcher for the Codex config file
 */
export function createConfigWatcher(): FileWatcher {
  const configPath = path.join(getCodexHome(), 'config.toml');
  return new FileWatcher([configPath], { awaitWriteFinish: true });
}

const ROLLOUT_FILE_PATTERN = /^rollout-.*\.jsonl$/;

/** Discover names in the active date tree. Changes to file contents belong to
 * the exact rollout subscriptions, so discovery only opens directory watches. */
class SessionDirectoryWatcher extends FileChanges {
  private directories = new Map<string, { identity: string; close(): void }>();
  private known: Set<string> | null = null;
  private active = false;
  private rescan = false;
  private scanning?: Promise<void>;
  private midnight?: NodeJS.Timeout;
  private readonly polling = usePolling();
  private readonly interval = Math.max(1, Number.parseInt(process.env.CHOKIDAR_INTERVAL ?? '', 10) || 1000);

  get directoryCount(): number { return this.directories.size; }

  constructor(private readonly root: string) { super(); }

  start(): void {
    if (this.active) return;
    this.active = true;
    // A default Codex home may not exist until the first turn. Its first
    // files arrived after startup and must be delivered as additions.
    this.known = fs.existsSync(this.root) ? null : new Set();
    this.refresh();
    this.scheduleMidnight();
  }

  private scheduleMidnight(): void {
    const now = Date.now();
    const next = new Date(now);
    next.setHours(24, 0, 0, 1);
    this.midnight = setTimeout(() => {
      this.refresh();
      this.scheduleMidnight();
    }, next.getTime() - now);
    this.midnight.unref();
  }

  private subscribe(dir: string, identity: string): void {
    const old = this.directories.get(dir);
    if (old?.identity === identity) return;
    old?.close();
    const update = () => this.refresh();
    const poll = () => {
      fs.watchFile(dir, { interval: this.interval, persistent: false }, update);
      this.directories.set(dir, { identity, close: () => fs.unwatchFile(dir, update) });
    };
    // watchFile can also wait for a missing root without opening its parent.
    if (!this.polling && identity !== 'missing') {
      try {
        const handle = fs.watch(dir, (event, name) => {
          if (event === 'change' && name && this.known?.has(path.join(dir, name))) return;
          update();
        });
        const subscription = { identity, close: () => handle.close() };
        this.directories.set(dir, subscription);
        handle.on('error', error => {
          if (this.directories.get(dir) !== subscription) return;
          reportWatcherError('Session directory watcher', error);
          handle.close();
          poll();
          update();
        });
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') reportWatcherError('Session directory watcher', error);
      }
    }
    poll();
  }

  private refresh(): void {
    if (!this.active) return;
    this.rescan = true;
    if (this.scanning) return;
    this.scanning = (async () => {
      while (this.active && this.rescan) {
        this.rescan = false;
        try {
          await this.scan();
        } catch (error) {
          reportWatcherError('Session discovery', error);
        }
      }
    })().finally(() => {
      this.scanning = undefined;
      if (this.rescan) this.refresh();
    });
  }

  private async scan(): Promise<void> {
    const files = new Set<string>();
    const dirs = new Set<string>();
    const pending = [this.root];
    const now = Date.now();
    while (this.active && pending.length) {
      const dir = pending.pop()!;
      try {
        const stat = await fs.promises.lstat(dir);
        if (!this.active) return;
        if (!stat.isDirectory()) continue;
        const identity = `${stat.dev}:${stat.ino}`;
        // On startup, freeze the list of pre-existing files before arming
        // this directory. Otherwise the first listing can swallow a new
        // rollout even when its creation event queued a second scan.
        if (this.known) this.subscribe(dir, identity);
        const entries = await fs.promises.readdir(dir, { withFileTypes: true });
        if (!this.active) return;
        if (!this.known) this.subscribe(dir, identity);
        dirs.add(dir);
        for (const entry of entries) {
          const file = path.join(dir, entry.name);
          if (entry.isDirectory() && !isStaleSessionDatePath(this.root, file, now)) pending.push(file);
          else if (entry.isFile() && ROLLOUT_FILE_PATTERN.test(entry.name)) files.add(file);
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
      }
    }
    if (!this.active) return;
    if (!dirs.has(this.root)) {
      this.subscribe(this.root, 'missing');
      dirs.add(this.root);
    }
    for (const [dir, subscription] of this.directories) {
      if (dirs.has(dir)) continue;
      subscription.close();
      this.directories.delete(dir);
    }
    if (!this.known) {
      // Close the initial list/subscribe gap just once, including on mounts
      // where the first poll may already include the new file.
      this.rescan = true;
    } else {
      for (const file of files) {
        if (!this.known.has(file)) this.notify(file, 'add');
      }
    }
    this.known = files;
  }

  async stop(): Promise<void> {
    this.active = false;
    clearTimeout(this.midnight);
    for (const subscription of this.directories.values()) subscription.close();
    this.directories.clear();
    await this.scanning;
  }
}

export function createSessionWatcher(): SessionDirectoryWatcher {
  return new SessionDirectoryWatcher(getSessionsDir());
}

/**
 * Create a watcher for shell snapshots.
 */
export function createShellSnapshotWatcher(): FileWatcher {
  const snapshotsDir = path.join(getCodexHome(), 'shell_snapshots');
  return new FileWatcher([snapshotsDir], {
    depth: 0,
    filter: (filePath) => filePath.endsWith('.sh'),
  });
}

function usePolling(): boolean {
  return !['', '0', 'false'].includes((process.env.CHOKIDAR_USEPOLLING ?? '').toLowerCase());
}

interface WatchedFile {
  signature?: string | null;
  busy?: boolean;
  failed?: boolean;
}

/** Exact log paths only. Keep the same observation across cadence changes
 * so an append or atomic rename during an idle transition cannot disappear. */
class RolloutWatcher extends FileChanges {
  private native?: FileWatcher;
  private readonly files = new Map<string, WatchedFile>();
  private timer?: NodeJS.Timeout;
  private readonly configured = Number.parseInt(process.env.CHOKIDAR_INTERVAL ?? '', 10);
  private interval = this.configured > 0 ? this.configured : 500;

  constructor() {
    super();
    if (usePolling()) return;
    const native = new FileWatcher([], {
      onWatchLimit: paths => {
        if (this.native !== native) return;
        this.native = undefined;
        void native.stop().catch(error => reportWatcherError('File watcher close', error));
        // A write can race the failed subscription. Reconcile once on the
        // first stat instead of silently treating that write as our baseline.
        this.setPaths(new Set(paths), true);
      },
    });
    native.onChange((file, event) => {
      if (this.native === native) this.notify(file, event);
    });
    this.native = native;
  }

  get targetCount(): number { return this.native?.targetCount ?? this.files.size; }
  get pollMs(): number | undefined { return this.native ? undefined : this.interval; }

  setPaths(paths: ReadonlySet<string>, reconcile = false): void {
    if (this.native) return this.native.setPaths(paths);
    for (const file of this.files.keys()) if (!paths.has(file)) this.files.delete(file);
    for (const file of paths) {
      if (this.files.has(file)) continue;
      const entry: WatchedFile = {};
      this.files.set(file, entry);
      void this.check(file, entry, reconcile);
    }
    if (Boolean(this.timer) !== Boolean(paths.size)) this.schedule();
  }

  setIntervalMs(ms: number): void {
    if (this.configured > 0 || this.interval === ms) return;
    this.interval = ms;
    if (!this.native) this.schedule();
  }

  private schedule(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    if (this.files.size) {
      this.timer = setInterval(() => {
        for (const [file, entry] of this.files) void this.check(file, entry);
      }, this.interval);
      this.timer.unref();
    }
  }

  private async check(file: string, entry: WatchedFile, reconcile = false): Promise<void> {
    if (entry.busy) return;
    entry.busy = true;
    let signature: string | null;
    try {
      const stat = await fs.promises.stat(file);
      signature = [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join('/');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        if (!entry.failed) reportWatcherError('Rollout polling', error);
        entry.failed = true;
        return;
      }
      signature = null;
    } finally {
      entry.busy = false;
    }
    if (this.files.get(file) !== entry) return;
    const previous = entry.signature;
    entry.signature = signature;
    const recovered = entry.failed;
    entry.failed = false;
    if (reconcile || (previous !== undefined && signature !== previous) || (recovered && signature !== null)) {
      this.notify(file, signature === null ? 'unlink' : previous === null ? 'add' : 'change');
    }
  }

  async stop(): Promise<void> {
    if (this.native) return this.native.stop();
    this.files.clear();
    this.schedule();
  }
}

/**
 * Unified watcher manager for all HUD-related file monitoring
 */
export class HudFileWatcher {
  private configWatcher: FileWatcher;
  private sessionWatcher: SessionDirectoryWatcher | null = null;
  private shellSnapshotWatcher: FileWatcher | null = null;
  private rolloutWatcher = new RolloutWatcher();
  private currentRolloutPath: string | null = null;
  private overviewWatcher = new RolloutWatcher();
  private agentRolloutPaths = new Set<string>();

  private onConfigChangeCallbacks: (() => void | Promise<void>)[] = [];
  private onRolloutChangeCallbacks: FileChangeCallback[] = [];

  constructor() {
    this.rolloutWatcher.onChange((filePath, event) => this.notifyRolloutChange(filePath, event));
    this.configWatcher = createConfigWatcher();
    this.configWatcher.onChange(() => {
      this.notifyConfigChange();
    });
  }

  /**
   * Start all watchers
   */
  start(): void {
    this.configWatcher.start();
    this.startSessionWatcher();
  }

  /**
   * Stop all watchers
   */
  async stop(): Promise<void> {
    await this.configWatcher.stop();
    await this.sessionWatcher?.stop();
    await this.shellSnapshotWatcher?.stop();
    await this.rolloutWatcher.stop();
    await this.overviewWatcher.stop();
  }

  /**
   * Set the specific rollout file to watch
   */
  setRolloutPath(rolloutPath: string | null): void {
    if (this.currentRolloutPath === rolloutPath) {
      return;
    }

    this.currentRolloutPath = rolloutPath;
    this.watchTrackedRollouts();
  }

  /**
   * Register callback for config changes
   */
  onConfigChange(callback: () => void | Promise<void>): void {
    this.onConfigChangeCallbacks.push(callback);
  }

  /**
   * Register callback for rollout file changes
   */
  onRolloutChange(callback: FileChangeCallback): void {
    this.onRolloutChangeCallbacks.push(callback);
  }

  setAgentRolloutPaths(paths: readonly string[]): void {
    this.agentRolloutPaths = new Set(paths);
    this.watchTrackedRollouts();
  }

  private watchTrackedRollouts(): void {
    const paths = new Set(this.agentRolloutPaths);
    if (this.currentRolloutPath) paths.add(this.currentRolloutPath);
    this.rolloutWatcher.setPaths(paths);
  }

  // Exact subscriptions include resumed files outside the date-limited tree.
  onOverviewChange(callback: FileChangeCallback): void {
    this.overviewWatcher.onChange(callback);
  }

  setOverviewRolloutPaths(paths: readonly string[]): void {
    const next = new Set(paths.filter(file => file !== this.currentRolloutPath));
    this.overviewWatcher.setPaths(next);
  }

  setRolloutPollMs(interval: number): void {
    this.rolloutWatcher.setIntervalMs(interval);
    // The overview coalesces all peer activity into at most one scan per second.
    this.overviewWatcher.setIntervalMs(Math.max(1000, interval));
  }

  getDiagnostics() {
    return {
      pollMs: this.rolloutWatcher.pollMs, overviewPollMs: this.overviewWatcher.pollMs,
      configPolling: this.configWatcher.polling, shellPolling: this.shellSnapshotWatcher?.polling,
      directories: this.sessionWatcher?.directoryCount ?? 0,
      trackedRollouts: this.rolloutWatcher.targetCount,
      overviewRollouts: this.overviewWatcher.targetCount,
    };
  }

  private startSessionWatcher(): void {
    this.sessionWatcher = createSessionWatcher();
    this.sessionWatcher.onChange((filePath, event) => {
      // New rollout file added - could be a new session starting
      if (event === 'add' && filePath !== this.currentRolloutPath && !this.agentRolloutPaths.has(filePath)) {
        // Notify so the main app can check if this is a more recent session
        this.notifyRolloutChange(filePath, event);
      }
    });
    this.sessionWatcher.start();

    this.shellSnapshotWatcher = createShellSnapshotWatcher();
    this.shellSnapshotWatcher.onChange((filePath, event) => {
      this.notifyRolloutChange(filePath, event);
    });
    this.shellSnapshotWatcher.start();
  }

  private notifyConfigChange(): void {
    for (const callback of this.onConfigChangeCallbacks) {
      try {
        void Promise.resolve(callback()).catch((error) => {
          reportWatcherError('HUD config watcher callback failed', error);
        });
      } catch (error) {
        reportWatcherError('HUD config watcher callback failed', error);
      }
    }
  }

  private notifyRolloutChange(path: string, event: 'add' | 'change' | 'unlink'): void {
    for (const callback of this.onRolloutChangeCallbacks) {
      try {
        void Promise.resolve(callback(path, event)).catch((error) => {
          reportWatcherError('HUD rollout watcher callback failed', error);
        });
      } catch (error) {
        reportWatcherError('HUD rollout watcher callback failed', error);
      }
    }
  }
}
