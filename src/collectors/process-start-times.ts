import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { setTimeout as pause } from 'node:timers/promises';
import { promisify } from 'node:util';
import { startProbe } from '../utils/probe-latency.js';
import { getCodexDataNamespace } from '../utils/codex-path.js';
import { claimSharedRefresh, readSharedSnapshot, writeSharedSnapshot } from '../utils/shared-snapshot.js';
import { isProcessAlive } from './codex-liveness.js';
import { processTableStarts } from './process-probes.js';

const execFileAsync = promisify(execFile);
const PROBE_TIMEOUT_MS = 8000;
const START_TTL_MS = 750;
const PARTICIPANT_TTL_MS = 60_000;

type StartFact = [pid: string, startedAt: number, checkedAt: number, requestedAt: number];

function reviveStarts(raw: unknown): StartFact[] | null {
  return Array.isArray(raw) && raw.length <= 512 && raw.every(row =>
    Array.isArray(row) && row.length === 4 && typeof row[0] === 'string' && /^\d+$/.test(row[0]) &&
    row.slice(1).every(Number.isFinite)) ? raw : null;
}

/** Older entries are only hints about which live PIDs to re-sample together.
 * A cached birth is usable for at most 750 ms from its original observation. */
function recentParticipants(key: string, now: number): Map<string, StartFact> {
  const rows = readSharedSnapshot(key, PARTICIPANT_TTL_MS, reviveStarts, now) ?? [];
  return new Map(rows.filter(([, , checked, requested]) =>
    checked <= now && requested <= now && now - requested <= PARTICIPANT_TTL_MS).map(row => [row[0], row]));
}

function publish(key: string, births: Map<string, number>, requested: Set<string>, checked: number): void {
  if (!births.size) return;
  const merged = recentParticipants(key, Date.now());
  for (const [pid, started] of births) {
    const previous = merged.get(pid);
    if (previous && previous[2] > checked) continue;
    const requestedAt = requested.has(pid) ? checked : previous?.[3];
    if (requestedAt !== undefined) merged.set(pid, [pid, started, checked, requestedAt]);
  }
  const rows = [...merged.values()].sort((a, b) => a[3] - b[3]).slice(-512);
  writeSharedSnapshot(key, rows);
}

/** Boot time from /proc/stat (Linux); null elsewhere. */
function readBootTimeSeconds(): number | null {
  if (process.platform === 'darwin') return null;
  try {
    const match = /^btime\s+(\d+)$/m.exec(fs.readFileSync('/proc/stat', 'utf8'));
    return match ? Number(match[1]) : null;
  } catch {
    return null;
  }
}

/**
 * Process start times in epoch ms. Linux reads /proc (no spawn; starttime is
 * in USER_HZ=100 ticks); elsewhere one `ps -o lstart=` call (1s resolution).
 * Exited or unreadable processes are simply missing from the result.
 */
export async function getProcessStartTimesMs(pids: readonly string[]): Promise<Map<string, number>> {
  const starts = new Map<string, number>();
  const valid = [...new Set(pids)].filter((pid) => /^\d+$/.test(pid));
  if (valid.length === 0) {
    return starts;
  }

  const bootSeconds = readBootTimeSeconds();
  if (bootSeconds !== null) {
    for (const pid of valid) {
      try {
        const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
        const ticks = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]);
        if (Number.isFinite(ticks)) {
          starts.set(pid, (bootSeconds + ticks / 100) * 1000);
        }
      } catch {
        // exited between the table walk and now
      }
    }
    return starts;
  }

  const batch = await queueStartProbe(`process-starts-${getCodexDataNamespace()}`, valid);
  for (const pid of valid) {
    const birth = batch.get(pid);
    if (birth !== undefined) starts.set(pid, birth);
  }
  return starts;
}

interface Batch {
  requested: Set<string>;
  running: boolean;
  result: Promise<Map<string, number>>;
}
const batches = new Map<string, Batch>();

// Requests arriving on the same tick can have different PID lists. Later
// callers asking for a subset also share the outstanding subprocess.
function queueStartProbe(key: string, pids: string[]): Promise<Map<string, number>> {
  const current = batches.get(key);
  if (current) {
    if (!current.running) for (const pid of pids) current.requested.add(pid);
    if (pids.every(pid => current.requested.has(pid))) return current.result;
  }
  const batch: Batch = {
    requested: new Set(pids),
    running: false,
    result: Promise.resolve().then(() => {
      batch.running = true;
      return collectStarts(key, batch.requested);
    }).finally(() => {
      if (batches.get(key) === batch) batches.delete(key);
    }),
  };
  batches.set(key, batch);
  return batch.result;
}

async function collectStarts(key: string, requested: Set<string>): Promise<Map<string, number>> {
  const table = await processTableStarts();
  const now = Date.now();
  const known = recentParticipants(key, now);
  const starts = new Map<string, number>();
  const fromTable = new Map<string, number>();
  const missing = new Set<string>();
  for (const pid of requested) {
    const fact = known.get(pid);
    const birth = table?.births.get(pid);
    if (table && table.checkedAt <= now && now - table.checkedAt <= START_TTL_MS &&
      (!fact || table.checkedAt >= fact[2])) {
      if (birth !== undefined && isProcessAlive(pid)) {
        starts.set(pid, birth);
        if (!fact || fact[1] !== birth || fact[2] !== table.checkedAt) fromTable.set(pid, birth);
      } else missing.add(pid);
    } else if (birth !== undefined && pid === String(process.pid)) {
      // The first HUD advertisement may follow a slow SQLite lookup. Our
      // own PID cannot be recycled during this local walk's lifetime. Never
      // renew an expired observation in the shared cache on this path.
      starts.set(pid, birth);
    } else if (fact && now - fact[2] <= START_TTL_MS && isProcessAlive(pid)) {
      starts.set(pid, fact[1]);
    } else missing.add(pid);
  }
  if (table) publish(key, fromTable, requested, table.checkedAt);
  if (!missing.size) return starts;

  // Include recently requested peers whose facts have also expired. Do not
  // renew a still-valid fact merely because another PID was requested.
  const targets = new Set(missing);
  for (const [pid, , checked] of known.values()) {
    if (targets.size >= 128) break;
    if (!starts.has(pid) && now - checked > START_TTL_MS && isProcessAlive(pid)) targets.add(pid);
  }
  // Identical concurrent probes share a claim. A newly appearing PID changes
  // the set immediately, so it never waits behind an unrelated process walk.
  const digest = createHash('sha256').update([...targets].sort().join(',')).digest('hex').slice(0, 16);
  const claim = `${key}-${digest}`;
  const deadline = performance.now() + PROBE_TIMEOUT_MS;
  let release = claimSharedRefresh(claim);
  try {
    // On a busy Mac a single ps can take several seconds. Spawning one
    // fallback per waiter while it is still running only compounds the load.
    for (let delay = 10; release === 'busy'; delay = Math.min(delay * 2, 250)) {
      await pause(delay);
      release = claimSharedRefresh(claim);
      const at = Date.now();
      const latest = recentParticipants(key, at);
      for (const pid of missing) {
        const fact = latest.get(pid);
        if (fact && fact[2] >= now && at - fact[2] <= START_TTL_MS && isProcessAlive(pid)) {
          starts.set(pid, fact[1]);
          missing.delete(pid);
        }
      }
      if (!missing.size || performance.now() >= deadline) return starts;
    }
    const timeout = Math.max(1, Math.floor(deadline - performance.now()));
    const births = await probeStarts(targets, timeout);
    publish(key, births, requested, Date.now());
    for (const [pid, birth] of births) starts.set(pid, birth);
    return starts;
  } finally {
    if (typeof release === 'function') release();
  }
}

async function probeStarts(targets: Set<string>, timeout: number): Promise<Map<string, number>> {
  const starts = new Map<string, number>();
  const finishProbe = startProbe('psStart');
  try {
    // lstart is localized ("三  9月/23 20:10:02 2026" under zh_CN); only the C
    // locale's "Wed Sep 23 20:10:02 2026" is something Date.parse reads.
    const { stdout } = await execFileAsync('ps', ['-o', 'pid=,lstart=', '-p', [...targets].join(',')], {
      encoding: 'utf8',
      timeout,
      env: { ...process.env, LC_ALL: 'C', LANG: 'C' },
    });
    for (const line of stdout.split('\n')) {
      const match = /^\s*(\d+)\s+(\S.*\S)\s*$/.exec(line);
      const parsed = match ? Date.parse(match[2]) : Number.NaN;
      if (match && targets.has(match[1]) && Number.isFinite(parsed)) {
        starts.set(match[1], parsed);
      }
    }
  } catch {
    // no start times: the connect-line pairing still works
  } finally {
    finishProbe();
  }
  return starts;
}
