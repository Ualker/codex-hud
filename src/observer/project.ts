import { basename } from 'node:path';
import { GIT_CACHE_TTL_MS, emptyGitStatus, sharedGitStatus } from '../collectors/git.js';
import type { SessionFinder } from '../collectors/session-finder.js';
import type { SlowProjectSnapshot } from '../collectors/slow-project.js';
import type { CodexConfig, CollectorHealthMap, ToolActivity } from '../types.js';
import { AsyncSnapshotCache } from '../utils/async-snapshot-cache.js';
import { GIT_SLOW_MS, PANEL_RETENTION_MS, PROJECT_DEEP_IDLE_MS, PROJECT_STALE_MS, type CadencePlan } from '../utils/idle-policy.js';
import { collectorDue } from '../utils/refresh-metrics.js';

// Only the interactive panel consumes full git status, skills, rules and
// hook inventories. Native frames independently ask for a cheap Git HEAD.
export class PanelProject {
  private visible = false;
  private releaseAt?: number;
  private dirty = true;
  private lastGoodConfig: CodexConfig = {};
  private lastCompletion = 0;
  private lastGit = 0;
  private lastProject = 0;
  private readonly slow: AsyncSnapshotCache<SlowProjectSnapshot>;
  private readonly git = new AsyncSnapshotCache(emptyGitStatus(), () => sharedGitStatus(this.cwd, this.real),
    { ttlMs: GIT_CACHE_TTL_MS, staleAfterMs: GIT_SLOW_MS * 1.5 });

  constructor(private cwd: string, private real: string, private finder: SessionFinder) {
    this.slow = new AsyncSnapshotCache(this.initial(), () => this.collect(), { ttlMs: 60_000, staleAfterMs: PROJECT_STALE_MS });
  }

  private initial(): SlowProjectSnapshot {
    return { config: this.lastGoodConfig, project: {
      cwd: this.cwd, projectName: basename(this.cwd), agentsMdCount: 0, rulesCount: 0, mcpCount: 0, configsCount: 0,
      extensionsCount: 0, skillsCount: 0, otherAgentSkillsCount: 0, hooksCount: 0, globalConfigActive: false,
    }, collectedAt: new Date(0) };
  }

  private async collect() {
    const cwd = this.cwd;
    const forceAssetRefresh = this.dirty;
    this.dirty = false;
    try {
      const { collectSlowProjectSnapshot } = await import('../collectors/slow-project.js');
      const snapshot = await collectSlowProjectSnapshot(cwd, {
        runtimeHookOverrides: this.finder.getRuntimeHookOverrides(),
        runtimeHooksEnabled: this.finder.getRuntimeHooksEnabled(), forceAssetRefresh,
      }, this.lastGoodConfig);
      if (cwd === this.cwd && !snapshot.configError) this.lastGoodConfig = snapshot.config;
      return snapshot;
    } catch (error) {
      if (forceAssetRefresh) this.dirty = true;
      throw error;
    }
  }

  private async refreshProject() {
    await this.slow.refresh(this.dirty);
    // A config event during an in-flight scan needs one more pass.
    if (this.dirty && this.visible) await this.slow.refresh(true);
  }

  async open() {
    this.visible = true;
    this.releaseAt = undefined;
    this.lastGit = this.lastProject = Date.now();
    await Promise.allSettled([this.git.refresh(), this.refreshProject()]);
  }

  close() {
    if (this.visible) this.releaseAt = Date.now() + PANEL_RETENTION_MS;
    this.visible = false;
  }

  async move(cwd: string, real: string) {
    this.cwd = cwd;
    this.real = real;
    this.dirty = true;
    this.lastCompletion = 0;
    this.git.reset(emptyGitStatus());
    this.slow.reset(this.initial());
    if (this.visible) await this.open();
  }

  configChanged() {
    this.dirty = true;
    if (this.visible) void this.refreshProject().catch(() => { /* Retain cache health and the last good config. */ });
  }

  toolCompleted(calls: ToolActivity['recentCalls']) {
    if (!this.visible) return;
    const before = this.lastCompletion;
    for (const call of calls ?? []) {
      if (call.status !== 'running') this.lastCompletion = Math.max(this.lastCompletion, call.timestamp.getTime() + (call.duration ?? 0));
    }
    if (this.lastCompletion > before) void this.git.refresh().catch(() => { /* Reported by health(). */ });
  }

  tick(now: number, plan: CadencePlan) {
    if (!this.visible) {
      if (this.releaseAt !== undefined && now >= this.releaseAt) {
        this.releaseAt = undefined;
        this.git.reset(emptyGitStatus());
        this.slow.reset(this.initial());
      }
      return;
    }
    if (collectorDue(now, this.lastGit, plan.gitMs)) {
      this.lastGit = now;
      void this.git.refresh().catch(() => { /* Reported by health(). */ });
    }
    if (collectorDue(now, this.lastProject, plan.deepIdle ? PROJECT_DEEP_IDLE_MS : 15_000)) {
      this.lastProject = now;
      void this.refreshProject().catch(() => { /* Reported by health(). */ });
    }
  }

  get gitStatus() { return this.git.get(); }
  get snapshot() { return this.slow.get(); }

  health(): CollectorHealthMap {
    if (!this.visible) return {};
    const result: CollectorHealthMap = { git: this.git.getHealth() };
    const health = this.slow.getHealth();
    if (health.status !== 'fresh') result.environment = health;
    else if (this.snapshot.configError) result.config = { status: 'error', lastAttemptAt: this.snapshot.collectedAt };
    return result;
  }
}
