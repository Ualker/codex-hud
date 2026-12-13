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
export const DIAGNOSTIC_PROBES = ['ps', 'psTable', 'psStart', 'tmux', 'git', 'sqlite', 'rolloutPaint'] as const;
type DiagnosticProbeName = (typeof DIAGNOSTIC_PROBES)[number];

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
  bucketsV1: number[];
}

// Additive across HUDs and over time. The last cell is overflow. Changing
// these inclusive upper bounds requires a new key so mixed builds cannot
// silently combine different ranges.
export const PROBE_BOUNDS_MS = [1, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 8000] as const;

const latest = new Map<ProbeName, Sample>();
const totals = new Map<DiagnosticProbeName, ProbeTotals>();

function recordDuration(name: DiagnosticProbeName, ms: number): void {
  let total = totals.get(name);
  if (!total) {
    total = { count: 0, totalMs: 0, maxMs: 0, lastMs: 0, bucketsV1: Array(PROBE_BOUNDS_MS.length + 1).fill(0) };
    totals.set(name, total);
  }
  total.count++;
  total.totalMs += ms;
  total.maxMs = Math.max(total.maxMs, ms);
  total.lastMs = ms;
  let bucket = 0;
  while (bucket < PROBE_BOUNDS_MS.length && ms > PROBE_BOUNDS_MS[bucket]) bucket++;
  total.bucketsV1[bucket]++;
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
    recordDuration(name, ms);
    // Watcher-to-paint measures an end-to-end path, not a slow subprocess.
    if (name === 'rolloutPaint') return;
    const group = name === 'psTable' || name === 'psStart' ? 'ps' : name;
    latest.set(group, { ms, atMs: finishedAt });
    if (group !== name) recordDuration(group, ms);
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
  return Object.fromEntries([...totals].map(([name, sample]) => [name, { ...sample, bucketsV1: [...sample.bucketsV1] }]));
}
