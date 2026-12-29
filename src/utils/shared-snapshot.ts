/**
 * Small per-user snapshot files that let several HUD processes share one
 * collector's answer.
 *
 * Two or three HUDs open in the same directory each scanned the account
 * quota (255ms of tail reads a minute) and ran `git status` on the same
 * repository, one spawn per HUD per cadence. The answer is the same for all
 * of them, so whichever refreshes first writes it here and the others read
 * it while it is fresh. Same directory and atomic write as quota-trend.json;
 * every failure degrades to collecting locally.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { readPrivateState, resolveHudStateFile, writePrivateState } from './state-dir.js';
import { claimFile } from './publication.js';

interface SharedEnvelope {
  writtenAt: number;
  sampledAt?: number;
  value: unknown;
}

function sharedPath(name: string): string | null {
  return resolveHudStateFile(`shared-${name}.json`);
}

/** A short-lived hint for expensive refreshes. An unavailable cache skips
 * coordination and collects locally. */
export function claimSharedRefresh(name: string): (() => void) | 'busy' | undefined {
  const file = sharedPath(name);
  if (file) return claimFile(file + '.collecting');
}

// Only disposable, short-lived snapshots. Connection ledgers, notification
// claims and trend histories have their own retention semantics.
const disposable = [
  /^shared-footer-[a-f0-9]{16}\.json(?:\.(?:collecting|publishing))?$/,
  /^shared-sqlite-[a-f0-9]{20}\.json$/,
  /^shared-(?:process-history|ledger-tail)-v1-[a-f0-9]{20}\.json(?:\.collecting)?$/,
  /^shared-git-[a-f0-9]{12}(?:-head)?\.json(?:\.(?:collecting|publishing))?$/,
  /^shared-(?:process-starts|overview-history)-[a-f0-9]{16}\.json$/,
  /^shared-process-starts-[a-f0-9]{16}(?:-[a-f0-9]{16})?\.json\.collecting$/,
  /^shared-overview-v\d+-[a-f0-9]{16}-[a-f0-9]{12}(?:-private)?\.json(?:\.collecting)?$/,
  /^shared-account-limits-[a-f0-9]{16}-(?:[a-f0-9]{24}|unscoped)\.json(?:\.(?:collecting|publishing))?$/,
];
const SWEEP_LIMIT = 64;
let nextSweep = 0;
let sweepCursor = '';

function pruneOldSnapshots(directory: string): void {
  const now = Date.now();
  if (now < nextSweep) return;
  nextSweep = now + 15 * 60_000;
  const files = fs.readdirSync(directory)
    .filter(name => name > sweepCursor && disposable.some(pattern => pattern.test(name))).sort();
  for (const name of files.slice(0, SWEEP_LIMIT)) {
    const file = path.join(directory, name);
    try {
      const stat = fs.lstatSync(file);
      if (stat.isFile() && (!process.getuid || stat.uid === process.getuid()) && now - stat.mtimeMs > 86_400_000) {
        fs.unlinkSync(file);
      }
    } catch { /* Another HUD can remove or replace a cache during a sweep. */ }
  }
  sweepCursor = files.length > SWEEP_LIMIT ? files[SWEEP_LIMIT - 1] : '';
}

function readEnvelope(file: string, nowMs: number): SharedEnvelope | null {
  try {
    const parsed = JSON.parse(readPrivateState(file)) as SharedEnvelope;
    if (!parsed || !Number.isFinite(parsed.writtenAt) || parsed.writtenAt > nowMs + 60_000) return null;
    if (parsed.sampledAt !== undefined && (!Number.isFinite(parsed.sampledAt) || parsed.sampledAt > parsed.writtenAt)) return null;
    return parsed;
  } catch { return null; }
}

/**
 * The shared value when one was written within `maxAgeMs`, else null. The
 * envelope carries its own timestamp so a stale file from a dead HUD is never
 * served: mtime would do the same, but a copied or restored file would not.
 */
export function readSharedSnapshot<T>(
  name: string,
  maxAgeMs: number,
  revive: (raw: unknown) => T | null,
  nowMs: number = Date.now()
): T | null {
  const filePath = sharedPath(name);
  if (!filePath) {
    return null;
  }
  try {
    const parsed = readEnvelope(filePath, nowMs);
    if (!parsed || nowMs - parsed.writtenAt > maxAgeMs) return null;
    return revive(parsed.value);
  } catch {
    return null;
  }
}

/** Write atomically (tmp + rename); a failure leaves no partial file behind. */
export function writeSharedSnapshot(
  name: string,
  value: unknown,
  nowMs: number = Date.now()
): void {
  const filePath = sharedPath(name);
  if (filePath) publish(filePath, { writtenAt: nowMs, value });
}

function publish(filePath: string, envelope: SharedEnvelope) {
  try {
    writePrivateState(filePath, JSON.stringify(envelope));
    pruneOldSnapshots(path.dirname(filePath));
  } catch {
    // An unavailable cache never prevents collecting locally.
  }
}

/** A follower can time out and finish first. Only serialize the final
 * compare-and-publish, never the potentially expensive collection itself. */
export function publishSharedSample(key: string, value: unknown, sampledAt: number,
  ageFrom: 'publication' | 'sample' = 'publication'): 'newer' | 'busy' | undefined {
  const file = sharedPath(key);
  if (!file) return;
  const unlock = claimFile(file + '.publishing');
  if (typeof unlock !== 'function') return 'busy';
  try {
    const now = Date.now();
    const peer = readEnvelope(file, now);
    if (peer && (peer.sampledAt ?? peer.writtenAt) >= sampledAt) return 'newer';
    if (now >= sampledAt) publish(file, { sampledAt, writtenAt: ageFrom === 'sample' ? sampledAt : now, value });
  } finally { unlock(); }
}

/** Multiple clients may miss the cache on the same frame. Wait for the
 * elected reader, with a finite fallback if it crashed or cannot publish. */
export async function collectSharedSnapshot<T>(key: string, ttlMs: number,
  revive: (raw: unknown) => T | null, collect: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  const read = () => readSharedSnapshot(key, ttlMs, revive);
  const cached = read();
  if (cached !== null) return cached;
  const release = claimSharedRefresh(key);
  if (!release) return collect();
  try {
    // A previous owner can publish and release between our read and claim.
    if (release === 'busy') {
      // A 320 or 640 ms sleep could skip an entire 225 ms route snapshot.
      // Leave scheduling headroom without extending freshness or the wait budget.
      const maxDelay = Math.max(20, Math.floor(ttlMs / 2));
      let remaining = 1260;
      for (let backoff = 20; remaining > 0; backoff *= 2) {
        const delay = Math.min(backoff, maxDelay, remaining);
        remaining -= delay;
        await pause(delay, undefined, { signal });
        const fresh = read();
        if (fresh !== null) return fresh;
      }
    } else {
      const raced = read();
      if (raced !== null) return raced;
    }
    const sampledAt = Date.now();
    const result = await collect();
    signal?.throwIfAborted();
    const conflict = publishSharedSample(key, result, sampledAt);
    // A slow owner must not renew an expired value or install its older
    // result locally. A busy cache alone does not justify another scan.
    if (conflict === 'newer') return read() ?? collect();
    return conflict ? read() ?? result : result;
  } finally {
    if (typeof release === 'function') release();
  }
}
