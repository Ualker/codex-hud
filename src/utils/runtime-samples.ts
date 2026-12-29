import * as fs from 'node:fs';
import { measured, probeP95, summarizeActivity, type BusyPane } from './runtime-summary.js';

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

export function parseRollup(text: string) {
  const bytes = (match: RegExpExecArray | null) => {
    const n = Number(match?.[1]) * 1024;
    return Number.isSafeInteger(n) && n > 0 ? n : undefined;
  };
  return { rssBytes: bytes(/^Rss:[ \t]+(\d+)[ \t]+kB$/m.exec(text)),
    pssBytes: bytes(/^Pss:[ \t]+(\d+)[ \t]+kB$/m.exec(text)) };
}

/** Read both numbers from the same kernel snapshot. Walking page tables
 * belongs on the diagnostic path, never on a frame or heartbeat. */
function readRollup(pid: number) {
  if (process.platform !== 'linux' || !Number.isSafeInteger(pid) || pid < 1) return;
  try {
    return parseRollup(fs.readFileSync('/proc/' + pid + '/smaps_rollup', 'utf8'));
  } catch { /* Some kernels hide per-process accounting. */ }
}

export function memorySample(pid: number, nodeRss?: unknown) {
  const sample = readRollup(pid);
  const rssBytes = sample?.rssBytes ?? (measured(nodeRss) && nodeRss > 0 ? nodeRss : undefined);
  return { rssBytes, pssBytes: sample?.pssBytes,
    rssSource: sample?.rssBytes ? 'smaps_rollup' : rssBytes ? 'node' : undefined };
}

interface WatchPane {
  pane: string;
  rssBytes?: number;
  rssSource?: string;
  childCpuMs?: number;
  diagnosticsFresh: boolean;
  runtime: Record<string, unknown> | null;
}

interface WatchSample {
  baseline?: { rss: number; at: number };
  rssBytes?: number;
  rssSource?: string;
  pid: number;
  at: number;
  started: number;
  runtime: Record<string, unknown>;
  sql?: { statements: number; overBudget: number; failures: number };
  cpuMs?: number;
  childCpuMs?: number;
}

/** Differences are meaningful only within one renderer lifetime. Keep
 * the previous fresh sample and the first comparable RSS per pane. Never
 * sum disappearing processes or compare measurements across sources. */
export class RuntimeWatch {
  private previous = new Map<string, WatchSample>();

  describe(panes: WatchPane[]): string[] {
    const change = this.update(panes);
    const { pairs, sqlPairs, busiest, sqliteAccess, sqliteWorker, processHistory, ledgerTail } = change;
    const parts: string[] = [];
    if (change.memory) parts.push('RSS ' + (change.memory.delta >= 0 ? '+' : '') +
      (change.memory.delta / 1048576).toFixed(1) + ' MiB (' + change.memory.samples + ')');
    if (change.growth) {
      const { pane, bytes, windowMs } = change.growth;
      parts.push('largest RSS increase ' + pane + ' +' + (bytes / 1048576).toFixed(1) +
        ' MiB over ' + Math.round(windowMs / 1000) + 's');
    }
    if (sqlPairs) parts.push(`${change.statements} native SQL, ${change.slow} slow, ${change.failures} failed` +
      (sqlPairs < pairs ? ` (${sqlPairs}/${pairs} sampled)` : ''));
    if (change.cpuPairs) parts.push(`${change.cpuMs.toFixed(1)} ms CPU (${change.cpuPairs})` +
      (busiest ? `, busiest ${busiest.pane} ${busiest.percentOfCore}%` : ''));
    if (change.children) parts.push(`${change.children.ms.toFixed(1)} ms reaped child CPU (${change.children.samples})`);
    if (change.refresh) parts.push(`${change.refresh.skippedFrames} unchanged frames, ${change.refresh.paintedRows} painted rows, ` +
      `${change.refresh.syncOpens} sync opens, ${change.refresh.syncReadBytes} B`);
    if (sqliteWorker?.starts || sqliteWorker?.retirements) parts.push(`workers ${sqliteWorker.starts} started` +
      (sqliteWorker.retirementSamples ? `, ${sqliteWorker.retirements} retired` : ''));
    if (sqliteAccess?.failures) {
      for (const [stage, n] of Object.entries(sqliteAccess.byStage).slice(0, 6)) parts.push(`${stage} ${n}`);
    }
    if (processHistory?.scans || processHistory?.sharedHits || processHistory?.pruneRecoveries) {
      const reasons = Object.entries(processHistory.reasons).slice(0, 4).map(([key, n]) => `${key} ${n}`);
      parts.push(`history scans ${processHistory.scans}, shared ${processHistory.sharedHits}` +
        (processHistory.pruneRecoveries ? `, prune recoveries ${processHistory.pruneRecoveries}` : '') +
        (reasons.length ? ` (${reasons.join(', ')})` : ''));
    }
    if (ledgerTail?.scans || ledgerTail?.sharedHits) parts.push(`ledger scans ${ledgerTail.scans}, shared ${ledgerTail.sharedHits}`);
    // One interval bottleneck is enough on a single watch line.
    const slowest = Object.entries(change.probes).sort(([, a], [, b]) => b.totalMs / b.count - a.totalMs / a.count)[0];
    if (slowest) {
      const [name, p] = slowest;
      parts.push(`${name} ${p.count}x ${Math.round(p.totalMs / p.count)}ms mean` +
        (p.distribution ? ` ${probeP95(p)}` : ''));
    }
    return parts.length ? [`Δ ${pairs} HUD${pairs === 1 ? '' : 's'}`, ...parts] : [];
  }

  update(panes: WatchPane[]) {
    const current = new Map<string, WatchSample>();
    const rows = [];
    let sqlPairs = 0, statements = 0, failures = 0, slow = 0, cpuMs = 0, cpuPairs = 0;
    let busiest: BusyPane | undefined;
    let growth: { pane: string; bytes: number; windowMs: number } | undefined;
    const children = { samples: 0, ms: 0 };
    const memory = { samples: 0, delta: 0 };
    for (const { pane, diagnosticsFresh, runtime, childCpuMs, rssBytes, rssSource } of panes) {
      if (!diagnosticsFresh || !runtime) continue;
      const { pid, updatedAt, startedAt } = runtime;
      const at = typeof updatedAt === 'string' ? Date.parse(updatedAt) : NaN;
      const started = typeof startedAt === 'string' ? Date.parse(startedAt) : startedAt;
      if (!measured(pid) || !Number.isSafeInteger(pid) || !pid || !measured(started) || !measured(at) || started > at) continue;
      const sqlite = runtime.sqlite as WatchSample['sql'];
      const sql = measured(sqlite?.statements) && measured(sqlite.overBudget) && measured(sqlite.failures) ? sqlite : undefined;
      const cpu = (runtime.resources as { cpu?: { totalMs?: number } } | undefined)?.cpu?.totalMs;
      const old = this.previous.get(pane);
      if (old && old.pid === pid && old.started === started && at <= old.at) {
        // A replayed publication must not roll the baseline backwards.
        current.set(pane, old);
        continue;
      }
      const sample: WatchSample = { pid, at, started, runtime, sql, cpuMs: cpu, childCpuMs, rssBytes, rssSource };
      current.set(pane, sample);
      if (!old || old.pid !== pid || old.started !== started) continue;
      if (measured(cpu) && measured(old.cpuMs) && cpu < old.cpuMs) continue;
      if (sql && old.sql) {
        if (sql.statements < old.sql.statements || sql.failures < old.sql.failures || sql.overBudget < old.sql.overBudget) continue;
        sqlPairs++;
        statements += sql.statements - old.sql.statements;
        failures += sql.failures - old.sql.failures;
        slow += sql.overBudget - old.sql.overBudget;
      }
      rows.push({ runtime, previous: old.runtime });
      if (rssSource && old.rssSource === rssSource && measured(rssBytes) && measured(old.rssBytes)) {
        memory.delta += rssBytes - old.rssBytes;
        memory.samples++;
        const baseline = sample.baseline = old.baseline ?? { rss: old.rssBytes, at: old.at };
        const bytes = rssBytes - baseline.rss;
        const windowMs = at - baseline.at;
        if (windowMs >= 60_000 && bytes >= 1048576 && bytes > (growth?.bytes ?? 0) && /^%\d+$/.test(pane)) {
          growth = { pane, bytes, windowMs };
        }
      }
      if (measured(childCpuMs) && measured(old.childCpuMs) && childCpuMs >= old.childCpuMs) {
        children.ms += childCpuMs - old.childCpuMs;
        children.samples++;
      }
      if (measured(cpu) && measured(old.cpuMs)) {
        const diff = cpu - old.cpuMs;
        const windowMs = at - old.at;
        const percentOfCore = Number((diff * 100 / windowMs).toFixed(2));
        if (/^%\d+$/.test(pane) && percentOfCore > (busiest?.percentOfCore ?? 0)) {
          busiest = { pane, percentOfCore, windowMs };
        }
        cpuMs += diff;
        cpuPairs++;
      }
    }
    this.previous = current;
    return { pairs: rows.length, sqlPairs, statements, failures, slow, cpuPairs, cpuMs, ...(memory.samples && { memory }), ...(growth && { growth }),
      ...summarizeActivity(rows), ...(children.samples && { children }), ...(busiest && { busiest }) };
  }
}
