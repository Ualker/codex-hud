/**
 * File watcher for monitoring config and rollout file changes
 * Uses chokidar for efficient file system watching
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

/**
 * Chokidar 4+ has no FSEvents backend, so on macOS every watched file and
 * directory holds one kqueue file descriptor. Watching the sessions root
 * unscoped therefore scales with the entire rollout history (measured ~1400
 * fds on a months-old install) and grows by one fd per new rollout forever.
 * New rollouts only ever appear under the current date directory, so date
 * directories that ended before this window are pruned from the watch tree
 * (an ignored directory is never descended into). The window covers today
 * and yesterday including timezone slack. Discovery renews at local midnight
 * so an old month can release its handles even if that directory stays quiet.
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
export class FileWatcher {
  private watcher: FSWatcher | null = null;
  private retiringWatcher: FSWatcher | null = null;
  private rolloverTimer: NodeJS.Timeout | null = null;
  private missingParentTimer: NodeJS.Timeout | null = null;
  private callbacks: FileChangeCallback[] = [];

  constructor(
    private paths: string[],
    private options: {
      usePolling?: boolean;
      /** Only notify callbacks for paths accepted by this predicate. */
      filter?: (filePath: string) => boolean;
      /** Paths (including directories) chokidar must not watch or descend into. */
      ignored?: (filePath: string) => boolean;
      /** Reapply date-based exclusions even when a previous month's parent never changes again. */
      renewAtMidnight?: boolean;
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
  ) {}

  /**
   * Start watching files
   */
  start(): void {
    if (!this.watcher) this.arm();
  }

  private arm(): void {
    const previous = this.watcher;
    let previouslyWatched: Set<string> | undefined;
    if (previous) {
      previouslyWatched = new Set(Object.entries(previous.getWatched()).flatMap(
        ([directory, names]) => names.map(name => path.join(directory, name))
      ));
    }
    if (this.missingParentTimer) {
      clearInterval(this.missingParentTimer);
      this.missingParentTimer = null;
    }
    // Chokidar handles a missing child, but can miss creation when several
    // parent directories were absent at startup. Rearm only those paths once
    // their parent exists; never watch the whole HOME as a workaround.
    const missingParents = new Set(this.paths.filter(file => !fs.existsSync(path.dirname(file))));
    const watcher = watch(this.paths, {
      persistent: true,
      ignoreInitial: !previous && missingParents.size === 0,
      usePolling: this.options.usePolling ?? false,
      interval: 1000,
      ...(this.options.ignored ? { ignored: this.options.ignored } : {}),
      ...(this.options.awaitWriteFinish
        ? {
            awaitWriteFinish: {
              stabilityThreshold: 100,
              pollInterval: 50,
            },
          }
        : {}),
    });

    this.watcher = watcher;
    // Overlap the subscriptions through ready, including if midnight arrived
    // while the filesystem was busy or the machine was asleep.
    if (previous) {
      if (this.retiringWatcher) void this.retiringWatcher.close().catch(error => reportWatcherError('File watcher close', error));
      this.retiringWatcher = previous;
      watcher.once('ready', () => {
        previouslyWatched = undefined;
        if (this.retiringWatcher !== previous) return;
        this.retiringWatcher = null;
        void previous.close().catch(error => reportWatcherError('File watcher close', error));
      });
    }
    if (this.options.renewAtMidnight) {
      const now = Date.now();
      const midnight = new Date(now);
      midnight.setHours(24, 0, 0, 1);
      this.rolloverTimer = setTimeout(() => this.arm(), midnight.getTime() - now);
      this.rolloverTimer.unref();
    }
    watcher.on('error', (error) => {
      reportWatcherError('File watcher error', error);
    });
    watcher.on('add', filePath => {
      // On renewal, also deliver files first discovered while the machine
      // slept, without announcing every unchanged rollout again.
      if (!previouslyWatched?.has(filePath)) this.notifyCallbacks(filePath, 'add');
    });
    watcher.on('change', (filePath) => this.notifyCallbacks(filePath, 'change'));
    watcher.on('unlink', (filePath) => this.notifyCallbacks(filePath, 'unlink'));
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
    if (this.rolloverTimer) {
      clearTimeout(this.rolloverTimer);
      this.rolloverTimer = null;
    }
    if (this.missingParentTimer) {
      clearInterval(this.missingParentTimer);
      this.missingParentTimer = null;
    }
    const closing = [this.watcher, this.retiringWatcher];
    this.watcher = this.retiringWatcher = null;
    await Promise.all(closing.map(watcher => watcher?.close()));
  }

  /**
   * Add a callback for file changes
   */
  onChange(callback: FileChangeCallback): void {
    this.callbacks.push(callback);
  }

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

  private notifyCallbacks(filePath: string, event: 'add' | 'change' | 'unlink'): void {
    if (this.options.filter && !this.options.filter(filePath)) {
      return;
    }
    for (const callback of this.callbacks) {
      try {
        void Promise.resolve(callback(filePath, event)).catch((error) => {
          reportWatcherError('File watcher callback failed', error);
        });
      } catch (error) {
        reportWatcherError('File watcher callback failed', error);
      }
    }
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

/**
 * Create a watcher for session rollout files.
 *
 * chokidar 4+ removed glob support, so globs are treated as literal paths and
 * never match. Watch the sessions root directory and filter rollout files by
 * name instead. Watching the root (not today's dir, which the previous
 * implementation froze at construction time) also keeps the watcher valid
 * across midnight.
 */
export function createSessionWatcher(): FileWatcher {
  const sessionsDir = getSessionsDir();
  return new FileWatcher([sessionsDir], {
    filter: (filePath) => ROLLOUT_FILE_PATTERN.test(path.basename(filePath)),
    ignored: (filePath) => isStaleSessionDatePath(sessionsDir, filePath),
    renewAtMidnight: true,
  });
}

/**
 * Create a watcher for shell snapshots.
 */
export function createShellSnapshotWatcher(): FileWatcher {
  const snapshotsDir = path.join(getCodexHome(), 'shell_snapshots');
  return new FileWatcher([snapshotsDir], {
    filter: (filePath) => filePath.endsWith('.sh'),
  });
}

/**
 * Unified watcher manager for all HUD-related file monitoring
 */
export class HudFileWatcher {
  private configWatcher: FileWatcher;
  private sessionWatcher: FileWatcher | null = null;
  private shellSnapshotWatcher: FileWatcher | null = null;
  private rolloutWatcher = new FileWatcher([]);
  private currentRolloutPath: string | null = null;
  private overviewWatcher = new FileWatcher([]);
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
