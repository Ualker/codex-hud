import { buildState } from '../../scripts/build-identity.mjs';
export { buildState };

interface Pane {
  diagnosticsFresh: boolean;
  pssBytes?: number;
  runtime: Record<string, unknown> | null;
}

function object(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {};
}

function metric(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

/** Only currently owned, recent diagnostics contribute to process counters.
 * Absent measurements on older renderers must not appear to mean zero RSS. */
export function summarizeRuntime(panes: Pane[], root: string, buildId: string | null) {
  const summary = {
    total: panes.length, fresh: 0, bound: 0, ready: 0, bindingErrors: 0, deepIdle: 0,
    pendingBytes: 0, rssBytes: 0, memorySamples: 0, sqliteWorkers: 0,
    pssBytes: 0, pssSamples: 0, longestBacklogMs: 0,
    recentSqlite: { samples: 0, statements: 0, failures: 0, overBudget: 0, slowQueries: {} as Record<string, number> },
    cpu: { samples: 0, percentOfCore: 0, minWindowMs: Infinity, maxWindowMs: 0 },
    builds: { current: 0, outdated: 0, unknown: 0 },
    sqlite: { statements: 0, failures: 0, overBudget: 0, maxMs: 0 },
    probes: {} as Record<string, { count: number; totalMs: number; maxMs: number }>,
  };
  for (const { runtime, diagnosticsFresh, pssBytes } of panes) {
    if (!diagnosticsFresh || !runtime) continue;
    summary.fresh++;
    summary.builds[buildState(runtime, root, buildId)]++;
    const binding = object(runtime.binding);
    if (binding.error) summary.bindingErrors++;
    else if (binding.sessionId) summary.bound++;
    else if (binding.awaitingSessionId) summary.ready++;
    if (object(runtime.cadence).deepIdle) summary.deepIdle++;
    summary.pendingBytes += metric(object(runtime.rollout).pendingBytes);
    summary.longestBacklogMs = Math.max(summary.longestBacklogMs, metric(object(runtime.rollout).backlogMs));
    const resources = object(runtime.resources);
    if (metric(pssBytes)) {
      summary.pssBytes += metric(pssBytes);
      summary.pssSamples++;
    }
    const cpu = object(resources.cpu);
    if (metric(cpu.windowMs) && typeof cpu.percentOfCore === 'number' && Number.isFinite(cpu.percentOfCore)) {
      summary.cpu.samples++;
      summary.cpu.percentOfCore += metric(cpu.percentOfCore);
      summary.cpu.minWindowMs = Math.min(summary.cpu.minWindowMs, metric(cpu.windowMs));
      summary.cpu.maxWindowMs = Math.max(summary.cpu.maxWindowMs, metric(cpu.windowMs));
    }
    const recent = object(resources.recentSqlite);
    if (typeof recent.statements === 'number') {
      const total = summary.recentSqlite;
      total.samples++;
      total.statements += metric(recent.statements);
      total.overBudget += metric(recent.overBudget);
      total.failures += metric(recent.failures);
      for (const [kind, count] of Object.entries(object(recent.slowQueries))) {
        if (/^[a-z][a-zA-Z]{0,31}$/.test(kind) && !(kind in Object.prototype) && metric(count)) {
          total.slowQueries[kind] = (total.slowQueries[kind] ?? 0) + metric(count);
        }
      }
    }
    if (metric(resources.rssBytes)) {
      summary.memorySamples++;
      summary.rssBytes += metric(resources.rssBytes);
    }
    if (object(resources.sqliteWorker).active) summary.sqliteWorkers++;
    const sqlite = object(runtime.sqlite);
    summary.sqlite.statements += metric(sqlite.statements);
    summary.sqlite.overBudget += metric(sqlite.overBudget);
    summary.sqlite.failures += metric(sqlite.failures);
    summary.sqlite.maxMs = Math.max(summary.sqlite.maxMs, metric(sqlite.maxMs));
    for (const name of ['ps', 'psTable', 'psStart', 'tmux', 'git', 'sqlite']) {
      const item = object(object(runtime.probes)[name]);
      if (!metric(item.count)) continue;
      const total = summary.probes[name] ??= { count: 0, totalMs: 0, maxMs: 0 };
      total.count += metric(item.count);
      total.totalMs += metric(item.totalMs);
      total.maxMs = Math.max(total.maxMs, metric(item.maxMs));
    }
  }
  if (!summary.cpu.samples) summary.cpu.minWindowMs = 0;
  summary.cpu.percentOfCore = Number(summary.cpu.percentOfCore.toFixed(2));
  return summary;
}

export function formatRuntime(summary: ReturnType<typeof summarizeRuntime>): string[] {
  const { total, fresh, bound, ready, bindingErrors, deepIdle, builds, memorySamples, probes, sqlite } = summary;
  const lines = [`Live HUD diagnostics: ${fresh}/${total} fresh`];
  if (fresh) {
    lines.push(
      `  Sessions: ${bound} bound, ${ready} ready, ${bindingErrors} binding errors, ${deepIdle} deep idle`,
      `  Builds: ${builds.current} current, ${builds.outdated} outdated, ${builds.unknown} unknown`,
      `  Rollout backlog: ${summary.pendingBytes} bytes` +
        (summary.longestBacklogMs ? `, oldest ${Math.round(summary.longestBacklogMs / 1000)}s` : ''),
    );
    if (memorySamples) lines.push(`  RSS sum: ${(summary.rssBytes / 1048576).toFixed(1)} MiB (${memorySamples}/${fresh} sampled, includes shared pages), SQLite workers: ${summary.sqliteWorkers}`);
    if (summary.pssSamples) lines.push(`  PSS sum: ${(summary.pssBytes / 1048576).toFixed(1)} MiB (${summary.pssSamples}/${fresh} sampled)`);
    const { recentSqlite, cpu } = summary;
    if (cpu.samples) lines.push(`  CPU sum: ${cpu.percentOfCore}% of one core (${cpu.samples}/${fresh} sampled, ${Math.round(cpu.minWindowMs / 1000)}–${Math.round(cpu.maxWindowMs / 1000)}s)`);
    if (recentSqlite.samples) {
      const kinds = Object.entries(recentSqlite.slowQueries).map(([name, n]) => `${name} ${n}`);
      lines.push(`  Native SQLite last 60s: ${recentSqlite.statements} statements, ${recentSqlite.failures} failures, ${recentSqlite.overBudget} >=50ms` +
        (kinds.length ? ` (${kinds.join(', ')})` : ''));
    }
    if (sqlite.statements) lines.push(`  Native SQLite since startup: ${sqlite.statements} statements, ${sqlite.failures} failures, ${sqlite.overBudget} >=50ms, max ${Math.round(sqlite.maxMs)}ms`);
    const timings = Object.entries(probes).map(([name, p]) =>
      `${name} ${p.count}x ${Math.round(p.totalMs / p.count)}/${Math.round(p.maxMs)}`);
    if (timings.length) lines.push(`  Probes since startup (count, mean/max ms): ${timings.join(', ')}`);
  }
  if (fresh < total || bindingErrors) lines.push('  Inspect stale panes and binding errors with --doctor --json.');
  if (builds.outdated) lines.push('  Preview outdated HUDs with --reload --all-dirs --outdated --dry-run.');
  return lines;
}
