import * as fs from 'node:fs';

const samples: { at: number; ms: number }[] = [];

// Sample at the existing diagnostics cadence, even if a burst of UI
// changes forces several publications within one second.
export function sampleCpu(at = performance.now(), usage = process.cpuUsage()) {
  const ms = (usage.user + usage.system) / 1000;
  while (samples.length && at - samples[0].at > 300_000) samples.shift();
  const last = samples.at(-1);
  if (!last || at - last.at >= 10_000) samples.push({ at, ms });
  const first = samples[0];
  const windowMs = Math.round(at - first.at);
  return { totalMs: ms, windowMs, percentOfCore: windowMs >= 1000
    ? Number(((ms - first.ms) * 100 / windowMs).toFixed(2)) : null };
}

/** Linux PSS can require walking the whole process's page table. Only
 * doctor samples it, after verifying the live renderer. */
export function readPss(pid: number): number | undefined {
  if (process.platform !== 'linux' || !Number.isSafeInteger(pid) || pid < 1) return;
  try {
    const text = fs.readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8');
    const kb = /^Pss:\s+(\d+)\s+kB$/m.exec(text);
    if (kb) return Number(kb[1]) * 1024;
  } catch { /* Some kernels hide per-process accounting. */ }
}

interface WatchPane {
  pane: string;
  diagnosticsFresh: boolean;
  runtime: Record<string, unknown> | null;
}

interface WatchSample {
  pid: number;
  at: number;
  started: unknown;
  sql: number;
  slow: number;
  failures: number;
  cpuMs?: number;
}

function counter(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/** Differences are meaningful only within one renderer lifetime. Keep
 * the previous fresh sample per pane, never sum disappearing processes. */
export class RuntimeWatch {
  private previous = new Map<string, WatchSample>();

  update(panes: WatchPane[]) {
    const current = new Map<string, WatchSample>();
    let pairs = 0, statements = 0, failures = 0, slow = 0, cpuMs = 0, cpuPairs = 0;
    for (const { pane, diagnosticsFresh, runtime } of panes) {
      if (!diagnosticsFresh || !runtime) continue;
      const { pid, updatedAt, startedAt } = runtime;
      const sqlite = runtime.sqlite as Partial<{
        statements: number; overBudget: number; failures: number;
      }> | undefined;
      const at = typeof updatedAt === 'string' ? Date.parse(updatedAt) : NaN;
      if (!counter(pid) || !counter(at) || !counter(sqlite?.statements) ||
        !counter(sqlite.overBudget) || !counter(sqlite.failures)) continue;
      const cpu = (runtime.resources as { cpu?: { totalMs?: number } } | undefined)?.cpu?.totalMs;
      current.set(pane, { pid, at, started: startedAt, sql: sqlite.statements,
        failures: sqlite.failures, slow: sqlite.overBudget, cpuMs: cpu });
      const old = this.previous.get(pane);
      if (!old || old.pid !== pid || old.started !== startedAt || at <= old.at ||
        sqlite.statements < old.sql || sqlite.failures < old.failures || sqlite.overBudget < old.slow) continue;
      pairs++;
      statements += sqlite.statements - old.sql;
      failures += sqlite.failures - old.failures;
      slow += sqlite.overBudget - old.slow;
      if (counter(cpu) && counter(old.cpuMs) && cpu >= old.cpuMs) {
        cpuMs += cpu - old.cpuMs;
        cpuPairs++;
      }
    }
    this.previous = current;
    return { pairs, statements, failures, slow, cpuPairs, cpuMs };
  }
}
