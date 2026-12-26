import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { setTimeout as pause } from 'node:timers/promises';
import { promisify } from 'node:util';
import { startProbe } from '../utils/probe-latency.js';
import { getCodexDataNamespace } from '../utils/codex-path.js';
import { claimSharedRefresh, readSharedSnapshot, writeSharedSnapshot } from '../utils/shared-snapshot.js';
import { isProcessAlive } from './codex-liveness.js';
import { processTableStarts, readProcStartTimes } from './process-probes.js';

const execFileAsync = promisify(execFile);
const PROBE_TIMEOUT_MS = 8000;
const START_TTL_MS = 750;
const PARTICIPANT_TTL_MS = 60_000;
const GATHER_MS = 12;
const CLAIM_WAIT_MS = 500;
const DARWIN_PARALLELISM = 4;
const DARWIN_SINGLE_PID_LIMIT = 24;

interface StartObservation {
  birth: number;
  checked: number;
}

function useSinglePidProbes(count: number): boolean {
  return process.platform === 'darwin' && count >= DARWIN_PARALLELISM && count <= DARWIN_SINGLE_PID_LIMIT;
}

interface Participant {
  pid: string;
  birth?: number;
  checked: number;
  requested: number;
  probe?: string;
  claimedAt?: number;
}

function reviveStarts(raw: unknown): Participant[] | null {
  return Array.isArray(raw) && raw.length <= 512 && raw.every(row =>
    row && typeof row.pid === 'string' && /^\d+$/.test(row.pid) &&
    Number.isFinite(row.checked) && Number.isFinite(row.requested) &&
    (row.birth === undefined || Number.isFinite(row.birth)) &&
    (row.probe === undefined || (typeof row.probe === 'string' && Number.isFinite(row.claimedAt)))) ? raw : null;
}

// Old rows only suggest which live PIDs to include in the next ps call.
// Their birth times are valid for 750 ms, regardless of later writes.
function recentParticipants(key: string, now: number): Map<string, Participant> {
  const rows = readSharedSnapshot(key, PARTICIPANT_TTL_MS, reviveStarts, now) ?? [];
  const known = new Map<string, Participant>();
  for (const row of rows) {
    if (row.checked > now || row.requested > now || now - row.requested > PARTICIPANT_TTL_MS) continue;
    if (row.claimedAt !== undefined && (row.claimedAt > now || now - row.claimedAt >= PROBE_TIMEOUT_MS)) {
      delete row.probe;
      delete row.claimedAt;
    }
    known.set(row.pid, row);
  }
  return known;
}

// Serialize only the synchronous read/modify/write, never the slow ps call.
// A crashed or unwritable claim must not hold up discovery of a new process.
async function updateParticipants(
  key: string, edit: (rows: Map<string, Participant>, now: number) => boolean
): Promise<boolean> {
  // The publisher can be descheduled between claiming and writing. A
  // fixed number of short retries let every reader fall back to its own ps.
  const deadline = performance.now() + CLAIM_WAIT_MS;
  let misses = 0;
  for (let delay = 1; ; delay = Math.min(delay * 2, 16)) {
    const release = claimSharedRefresh(key);
    if (typeof release === 'function') {
      try {
        const now = Date.now();
        const rows = recentParticipants(key, now);
        if (edit(rows, now)) {
          writeSharedSnapshot(key, [...rows.values()].sort((a, b) => a.requested - b.requested).slice(-512));
        }
        return true;
      } finally {
        release();
      }
    }
    // An unlink between exclusive create and stat also returns undefined.
    // Retry that race briefly, but fall back promptly on unwritable storage.
    if (release === 'busy') misses = 0;
    else if (++misses >= 4) return false;
    const remaining = deadline - performance.now();
    if (remaining <= 0) return false;
    await pause(Math.min(delay, remaining));
  }
}

/**
 * Process start times in epoch ms. Linux reads /proc (no spawn; starttime is
 * in USER_HZ=100 ticks); elsewhere use `ps -o lstart=` (1s resolution).
 * Exited or unreadable processes are simply missing from the result.
 */
export async function getProcessStartTimesMs(pids: readonly string[]): Promise<Map<string, number>> {
  const starts = new Map<string, number>();
  const valid = [...new Set(pids)].filter((pid) => /^\d+$/.test(pid));
  if (valid.length === 0) {
    return starts;
  }

  const proc = readProcStartTimes(valid);
  if (proc) return proc;

  // Share individual PID observations, not the completion of a whole
  // request. A caller needing only one PID can finish independently.
  const key = `process-starts-${getCodexDataNamespace()}`;
  await Promise.resolve(); // let a same-turn process-table walk start first
  const table = await processTableStarts();
  const now = Date.now();
  const known = recentParticipants(key, now);
  const missing = new Set<string>();
  const fromTable = new Map<string, number>();
  const freshTable = table && table.checkedAt <= now && now - table.checkedAt <= START_TTL_MS ? table : undefined;
  // A slow walk can finish after a newer, targeted lookup has started.
  const newerThanWalk = (row?: Participant) =>
    freshTable && row && Math.max(row.checked, row.claimedAt ?? 0) > freshTable.startedAt;
  for (const pid of valid) {
    const alive = pid === String(process.pid) || isProcessAlive(pid);
    if (!alive) continue;
    const fact = known.get(pid);
    const birth = table?.births.get(pid);
    if (freshTable && !newerThanWalk(fact)) {
      if (birth !== undefined) {
        starts.set(pid, birth);
        if (!fact || fact.birth !== birth || fact.checked !== freshTable.checkedAt) fromTable.set(pid, birth);
      } else missing.add(pid);
    } else if (birth !== undefined && pid === String(process.pid)) {
      // Our own PID cannot be recycled while this HUD is running. Do not
      // renew an expired observation in the shared cache on this path.
      starts.set(pid, birth);
    } else if (fact?.birth !== undefined && now >= fact.checked && now - fact.checked <= START_TTL_MS) {
      starts.set(pid, fact.birth);
    } else missing.add(pid);
  }
  if (table && fromTable.size) {
    await updateParticipants(key, rows => {
      for (const [pid, birth] of fromTable) {
        if (newerThanWalk(rows.get(pid))) continue;
        rows.set(pid, { pid, birth, checked: table.checkedAt, requested: table.checkedAt });
      }
      return true;
    });
  }
  if (missing.size) await refreshStarts(key, missing, starts, freshTable?.startedAt);
  return starts;
}

async function refreshStarts(
  key: string, missing: Set<string>, starts: Map<string, number>, tableAt?: number
): Promise<void> {
  const deadline = performance.now() + PROBE_TIMEOUT_MS;
  const probe = randomUUID();
  let registered = false;
  function unclaimed(rows: Map<string, Participant>, now: number): Set<string> {
    const targets = new Set<string>();
    for (const pid of missing) {
      const row = rows.get(pid);
      if (row?.birth !== undefined && (tableAt === undefined || row.checked > tableAt) &&
        now - row.checked <= START_TTL_MS && isProcessAlive(pid)) {
        starts.set(pid, row.birth);
        missing.delete(pid);
      } else if (!row?.probe) targets.add(pid);
    }
    return targets;
  }
  for (let delay = GATHER_MS; missing.size && performance.now() < deadline; delay = Math.min(delay * 2, 80)) {
    if (delay > GATHER_MS) {
      // Waiting readers need only a read-only snapshot, even when seven
      // HUDs wake together. Do not contend for a lock just to poll.
      const at = Date.now();
      if (!unclaimed(recentParticipants(key, at), at).size) {
        if (missing.size) await pause(delay);
        continue;
      }
    }
    let targets = new Set<string>();
    const shared = await updateParticipants(key, (rows, now) => {
      // A peer may have published just before we acquired the claim.
      targets = unclaimed(rows, now);
      if (!targets.size) return false;

      // Where each additional PID could cost one BSD ps process, batch
      // requests arriving together instead of prefetching a minute of idle
      // participants. A stale fact becomes a pending request only on demand.
      const demandOnly = process.platform === 'darwin' && rows.size >= DARWIN_PARALLELISM &&
        targets.size <= DARWIN_SINGLE_PID_LIMIT;
      if (!registered && ((demandOnly && targets.size < DARWIN_PARALLELISM) ||
        [...targets].some(pid => rows.get(pid)?.birth === undefined))) {
        registered = true;
        let changed = false;
        for (const pid of targets) {
          if (rows.has(pid) && rows.get(pid)?.birth === undefined) continue;
          rows.set(pid, { pid, checked: 0, requested: now });
          changed = true;
        }
        targets.clear();
        return changed;
      }
      for (const row of rows.values()) {
        if (targets.size >= 128) break;
        if (demandOnly && row.birth !== undefined) continue;
        if (!row.probe && !starts.has(row.pid) &&
          (row.birth === undefined || now - row.checked > START_TTL_MS) && isProcessAlive(row.pid)) targets.add(row.pid);
      }
      for (const pid of targets) {
        const requested = missing.has(pid) ? now : rows.get(pid)!.requested;
        rows.set(pid, { pid, checked: 0, requested, probe, claimedAt: now });
      }
      return true;
    });
    if (!shared) {
      const at = Date.now();
      targets = unclaimed(recentParticipants(key, at), at);
    }
    if (!targets.size) {
      if (missing.size) await pause(delay);
      continue;
    }

    // A new PID gets its own probe without waiting on unrelated owners.
    const observations = await probeStarts(targets, deadline);
    if (shared) await updateParticipants(key, (rows, now) => {
      for (const pid of targets) {
        const row = rows.get(pid);
        if (row?.probe !== probe) {
          // A new full table can supersede this slow lookup.
          if (row?.birth !== undefined && now - row.checked <= START_TTL_MS && isProcessAlive(pid)) {
            observations.set(pid, { birth: row.birth, checked: row.checked });
          } else if (row) observations.delete(pid);
          continue;
        }
        const fact = observations.get(pid);
        if (!fact) rows.delete(pid);
        else rows.set(pid, { pid, ...fact, requested: row.requested });
      }
      return true;
    });
    for (const pid of targets) {
      const fact = observations.get(pid);
      if (missing.delete(pid) && fact) starts.set(pid, fact.birth);
    }
  }
}

async function probeStarts(targets: Set<string>, deadline: number): Promise<Map<string, StartObservation>> {
  const observations = new Map<string, StartObservation>();
  // BSD ps can look up a single PID directly. A comma list walks the
  // process table. Spend extra spawns only for measured, bounded groups.
  if (useSinglePidProbes(targets.size)) {
    const pending = targets.values();
    await Promise.all(Array.from({ length: DARWIN_PARALLELISM }, async () => {
      for (const pid of pending) await readStarts(new Set([pid]), deadline, observations);
    }));
  } else {
    await readStarts(targets, deadline, observations);
  }
  return observations;
}

async function readStarts(
  targets: Set<string>, deadline: number, observations: Map<string, StartObservation>
): Promise<void> {
  const timeout = Math.floor(deadline - performance.now());
  if (timeout <= 0) return;
  const finishProbe = startProbe('psStart');
  try {
    // lstart is localized ("三  9月/23 20:10:02 2026" under zh_CN); only the C
    // locale's "Wed Sep 23 20:10:02 2026" is something Date.parse reads.
    const { stdout } = await execFileAsync('ps', ['-o', 'pid=,lstart=', '-p', [...targets].join(',')], {
      encoding: 'utf8',
      timeout,
      env: { ...process.env, LC_ALL: 'C', LANG: 'C' },
    });
    // A stalled sibling must not extend another PID's 750ms lifetime.
    const checked = Date.now();
    for (const line of stdout.split('\n')) {
      const match = /^\s*(\d+)\s+(\S.*\S)\s*$/.exec(line);
      const parsed = match ? Date.parse(match[2]) : Number.NaN;
      if (match && targets.has(match[1]) && Number.isFinite(parsed)) {
        observations.set(match[1], { birth: parsed, checked });
      }
    }
  } catch {
    // A process can exit between the liveness check and ps. Keep peers.
  } finally {
    finishProbe();
  }
}
