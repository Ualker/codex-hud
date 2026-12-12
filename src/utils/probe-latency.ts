/**
 * Wall time of the subprocess probes the HUD depends on (tmux, ps, git).
 *
 * On a loaded machine a single tmux round trip measured 0.3-5.4s and a full
 * `ps` table 0.5-0.8s (2026-09-05, load average 96). Past their 8s budgets the
 * probes time out and every consumer degrades silently — the overview loses
 * bindings, liveness stays unknown — while the pane looks healthy. The recent
 * durations are kept here so the note row can say `probes slow · tmux 5.4s`
 * instead of leaving the user to wonder why the dashboard is stale.
 */

export type ProbeName = 'tmux' | 'ps' | 'git' | 'sqlite';
type DiagnosticProbeName = ProbeName | 'psTable' | 'psStart';

export interface SlowProbe {
  name: ProbeName;
  ms: number;
}

/** A probe slower than this is worth a note. */
export const SLOW_PROBE_THRESHOLD_MS = 2000;
/** How long a slow sample stays on the row after it was taken. */
export const SLOW_PROBE_TTL_MS = 60_000;

interface Sample {
  ms: number;
  atMs: number;
}
interface ProbeTotals {
  count: number;
  totalMs: number;
  maxMs: number;
  lastMs: number;
}

const latest = new Map<ProbeName, Sample>();
const totals = new Map<DiagnosticProbeName, ProbeTotals>();

function recordDuration(name: DiagnosticProbeName, ms: number): void {
  const previous = totals.get(name);
  totals.set(name, { count: (previous?.count ?? 0) + 1, totalMs: (previous?.totalMs ?? 0) + ms,
    maxMs: Math.max(previous?.maxMs ?? 0, ms), lastMs: ms });
}

/**
 * Start timing one probe; call the returned function when it finishes
 * (success or failure — a timeout is the slowest sample of all).
 */
export function startProbe(
  name: DiagnosticProbeName,
  now: () => number = Date.now
): () => void {
  const startedAt = now();
  let done = false;
  return () => {
    if (done) {
      return;
    }
    done = true;
    const finishedAt = now();
    const ms = Math.max(0, finishedAt - startedAt);
    const group = name === 'psTable' || name === 'psStart' ? 'ps' : name;
    latest.set(group, { ms, atMs: finishedAt });
    recordDuration(group, ms);
    if (group !== name) recordDuration(name, ms);
  };
}

/** Probes whose most recent sample is both slow and recent, slowest first. */
export function slowProbes(
  nowMs: number = Date.now(),
  thresholdMs: number = SLOW_PROBE_THRESHOLD_MS,
  ttlMs: number = SLOW_PROBE_TTL_MS
): SlowProbe[] {
  const result: SlowProbe[] = [];
  for (const [name, sample] of latest) {
    if (sample.ms >= thresholdMs && nowMs - sample.atMs <= ttlMs) {
      result.push({ name, ms: sample.ms });
    }
  }
  return result.sort((left, right) => right.ms - left.ms);
}

/** Test hook. */
export function resetProbeLatency(): void {
  latest.clear();
  totals.clear();
}

export function getProbeDiagnostics(): Partial<Record<DiagnosticProbeName, ProbeTotals>> {
  return Object.fromEntries([...totals].map(([name, sample]) => [name, { ...sample }]));
}
